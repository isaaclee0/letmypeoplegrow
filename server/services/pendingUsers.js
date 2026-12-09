// These operations run inside the caller's church transaction. Creating an
// account also needs the attached login registry so a failed write rolls back both.
function accountError(status, message) {
  return Object.assign(new Error(message), { status });
}

function clearLoginCodes(conn, churchId, email, mobileNumber) {
  conn.query(`DELETE FROM otc_codes WHERE church_id = ? AND used = 0 AND
    ((contact_type = 'email' AND LOWER(contact_identifier) = LOWER(?)) OR
     (contact_type = 'sms' AND contact_identifier = ?))`, [churchId, email, mobileNumber]);
}

function revokePendingAccess(conn, churchId, user) {
  conn.query('DELETE FROM user_invitations WHERE church_id = ? AND accepted = 0 AND user_id = ?', [churchId, user.id]);
  clearLoginCodes(conn, churchId, user.email, user.mobile_number);
}

function releasePendingContacts(conn, churchId, old, email, mobileNumber) {
  // Keep the old account and its history deactivated. A new invitation must
  // never inherit earlier privileges, assignments, sessions or linked churches.
  revokePendingAccess(conn, churchId, old);
  const remainingEmail = old.email?.toLowerCase() === email ? null : old.email;
  const remainingMobile = old.mobile_number === mobileNumber ? null : old.mobile_number;
  conn.query('UPDATE users SET is_active = 0, email = ?, mobile_number = ?, primary_contact_method = ? WHERE church_id = ? AND id = ?',
    [remainingEmail, remainingMobile, remainingMobile ? 'sms' : 'email', churchId, old.id]);
  if (remainingEmail || remainingMobile) {
    conn.query('UPDATE login_registry.user_lookup SET email = ?, mobile_number = ? WHERE church_id = ? AND user_id = ?',
      [remainingEmail, remainingMobile, churchId, old.id]);
  } else {
    conn.query('DELETE FROM login_registry.user_lookup WHERE church_id = ? AND user_id = ?', [churchId, old.id]);
  }
}

function createPendingUser(conn, actor, { email, mobileNumber, primaryContactMethod, firstName, lastName, role }) {
  const churchId = actor.church_id;
  const matches = conn.query(`SELECT id, email, mobile_number, role, is_active, is_invited, last_login_at, first_login_completed
    FROM users WHERE church_id = ? AND (LOWER(email) = LOWER(?) OR mobile_number = ?)`, [churchId, email, mobileNumber]);
  if (matches.length) {
    const [old] = matches;
    if (matches.length !== 1 || old.is_active) {
      throw accountError(409, 'A user with this email address or mobile number already exists.');
    }
    if (actor.role !== 'admin' || !old.is_invited || old.last_login_at || old.first_login_completed || old.role === 'admin') {
      throw accountError(409, 'This contact belongs to a deactivated account. Contact your administrator about reactivation.');
    }
    releasePendingContacts(conn, churchId, old, email, mobileNumber);
  }

  clearLoginCodes(conn, churchId, email, mobileNumber);
  const { insertId } = conn.query(`
    INSERT INTO users (church_id, email, mobile_number, primary_contact_method, first_name, last_name, role, is_invited)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `, [churchId, email, mobileNumber, primaryContactMethod, firstName, lastName, role]);
  // Pre-existing failed invitations could write a lookup before the user ID rolled back.
  conn.query('DELETE FROM login_registry.user_lookup WHERE church_id = ? AND user_id = ?', [churchId, insertId]);
  conn.query('INSERT INTO login_registry.user_lookup (church_id, user_id, email, mobile_number) VALUES (?, ?, ?, ?)',
    [churchId, insertId, email, mobileNumber]);
  return insertId;
}

module.exports = { accountError, createPendingUser, revokePendingAccess, releasePendingContacts };
