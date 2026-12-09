const express = require('express');
const { body } = require('express-validator');
const { randomUUID } = require('crypto');
const Database = require('../config/database');
const { verifyToken, requireRole, auditLog } = require('../middleware/auth');
const { accountError, createPendingUser, releasePendingContacts } = require('../services/pendingUsers');
const { pendingUserFields, readPendingUser } = require('./pendingUserInput');
const { sendInvitationNotice } = require('../services/invitationDelivery');

const router = express.Router();
router.use(verifyToken);
const manageInvitations = requireRole(['admin', 'coordinator']);

router.post('/send', manageInvitations, auditLog('SEND_INVITATION'),
  pendingUserFields,
  body('gatheringIds').optional().isArray().withMessage('Gathering IDs must be an array'),
  body('gatheringIds.*').isInt({ min: 1 }).withMessage('Invalid gathering ID'),
  readPendingUser,
  async (req, res) => {
    const churchId = req.user.church_id;
    const { email, mobileNumber, primaryContactMethod, firstName, lastName, role } = req.pendingUser;
    const gatheringIds = [...new Set((req.body.gatheringIds || []).map(Number))];
    try {
      await Database.transactionForChurch(churchId, conn => {
        for (const id of gatheringIds) {
          if (!conn.query('SELECT id FROM gathering_types WHERE church_id = ? AND id = ? AND is_active = 1', [churchId, id]).length) {
            throw accountError(400, 'One of the selected gatherings is no longer available.');
          }
          if (req.user.role === 'coordinator' && !conn.query(
            'SELECT id FROM user_gathering_assignments WHERE church_id = ? AND user_id = ? AND gathering_type_id = ?',
            [churchId, req.user.id, id]).length) {
            throw accountError(403, 'Cannot assign gatherings you do not have access to');
          }
        }
        const userId = createPendingUser(conn, req.user, req.pendingUser);
        conn.query(`
          INSERT INTO user_invitations (church_id, user_id, email, mobile_number, primary_contact_method, role,
            first_name, last_name, invited_by, invitation_token, expires_at, gathering_assignments)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 days'), ?)
        `, [churchId, userId, email, mobileNumber, primaryContactMethod, role, firstName, lastName, req.user.id,
          randomUUID(), JSON.stringify(gatheringIds)]);
        for (const id of gatheringIds) {
          conn.query('INSERT INTO user_gathering_assignments (church_id, user_id, gathering_type_id, assigned_by) VALUES (?, ?, ?, ?)',
            [churchId, userId, id, req.user.id]);
        }
        if (gatheringIds.length === 1) {
          conn.query('UPDATE users SET default_gathering_id = ? WHERE church_id = ? AND id = ?', [gatheringIds[0], churchId, userId]);
        }
      }, { immediate: true, withRegistry: true });
      const deliveryWarning = await sendInvitationNotice(req, req.pendingUser);
      res.json({ message: deliveryWarning || 'Invitation sent successfully.', deliveryWarning, email, mobileNumber });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      console.error('Send invitation error:', error);
      res.status(500).json({ error: 'Failed to send invitation' });
    }
  }
);

// Use the linked account for current contact details and login status, including
// accounts that signed in before invitations tracked acceptance.
const pendingAccounts = `
  FROM user_invitations i
  JOIN users u ON u.id = i.user_id AND u.church_id = i.church_id
  LEFT JOIN users inviter ON inviter.id = i.invited_by AND inviter.church_id = i.church_id
  WHERE i.church_id = ? AND i.accepted = 0 AND u.is_active = 1 AND u.is_invited = 1
    AND u.first_login_completed = 0 AND u.last_login_at IS NULL AND u.role != 'admin'`;

router.get('/pending', manageInvitations, async (req, res) => {
  try {
    const params = [req.user.church_id];
    let filter = '';
    if (req.user.role === 'coordinator') {
      filter = ' AND i.invited_by = ?';
      params.push(req.user.id);
    }
    const invitations = await Database.query(`
      SELECT i.id, u.email, u.mobile_number AS mobileNumber, u.role, u.first_name AS firstName, u.last_name AS lastName,
        i.expires_at AS expiresAt, i.created_at AS createdAt,
        inviter.first_name AS invitedByFirstName, inviter.last_name AS invitedByLastName
      ${pendingAccounts} AND i.expires_at > datetime('now') ${filter} ORDER BY i.created_at DESC
    `, params);
    res.json({ invitations });
  } catch (error) {
    console.error('Get pending invitations error:', error);
    res.status(500).json({ error: 'Failed to retrieve invitations' });
  }
});

function getPendingInvitation(conn, req) {
  const [invitation] = conn.query(`
    SELECT i.id, i.invited_by, u.id AS user_id, u.email, u.mobile_number, u.role, u.first_name, u.last_name
    ${pendingAccounts} AND i.id = ?
  `, [req.user.church_id, req.params.id]);
  if (!invitation) throw accountError(404, 'Invitation not found or no longer pending');
  if (req.user.role === 'coordinator' && invitation.invited_by !== req.user.id) {
    throw accountError(403, 'You can only manage invitations you sent');
  }
  return invitation;
}

router.post('/resend/:id', manageInvitations, auditLog('RESEND_INVITATION'), async (req, res) => {
  try {
    const churchId = req.user.church_id;
    const invitation = await Database.transactionForChurch(churchId, conn => {
      const invite = getPendingInvitation(conn, req);
      conn.query("UPDATE user_invitations SET expires_at = datetime('now', '+7 days') WHERE church_id = ? AND id = ?", [churchId, invite.id]);
      return invite;
    }, { immediate: true });
    const deliveryWarning = await sendInvitationNotice(req, { firstName: invitation.first_name, lastName: invitation.last_name,
      email: invitation.email, mobileNumber: invitation.mobile_number, role: invitation.role });
    res.json({ message: deliveryWarning || 'Invitation resent successfully', deliveryWarning });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Resend invitation error:', error);
    res.status(500).json({ error: 'Failed to resend invitation' });
  }
});

router.delete('/:id', manageInvitations, auditLog('CANCEL_INVITATION'), async (req, res) => {
  try {
    const churchId = req.user.church_id;
    await Database.transactionForChurch(churchId, conn => {
      const invite = getPendingInvitation(conn, req);
      const user = { id: invite.user_id, email: invite.email, mobile_number: invite.mobile_number };
      releasePendingContacts(conn, churchId, user, user.email?.toLowerCase(), user.mobile_number);
    }, { immediate: true, withRegistry: true });
    res.json({ message: 'Invitation cancelled successfully' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Cancel invitation error:', error);
    res.status(500).json({ error: 'Failed to cancel invitation' });
  }
});

// Accept invitation retired
router.get('/accept/:token', async (req, res) => {
  return res.status(410).json({
    error: 'This invitation flow is retired. Please log in using your email or mobile number to receive a one-time code.',
    login: '/login'
  });
});

// Complete invitation retired
router.post('/complete/:token', async (req, res) => {
  return res.status(410).json({
    error: 'This invitation flow is retired. Please log in using your email or mobile number to receive a one-time code.',
    login: '/login'
  });
});

module.exports = router;
