'use strict';

const Database = require('../../config/database');
const { getAuthorityWithConnection } = require('./authority');
const { upsertPersonLinkWithConnection } = require('./linkRepository');
const { deleteHoldWithConnection, deleteExclusionWithConnection } = require('./matchReviewRepository');

const provider = 'planning_center';

class ManualLinkError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function linkPerson(churchId, { individualId, externalPersonId, actorUserId }) {
  if (!Number.isSafeInteger(individualId) || individualId < 1 ||
      typeof externalPersonId !== 'string' || !externalPersonId.trim()) {
    throw new ManualLinkError(400, 'PCO_LINK_INVALID', 'Choose a local person and a Planning Center person to link.');
  }
  externalPersonId = externalPersonId.trim();
  // Reserve the SQLite write lock before checking either identity. A concurrent
  // admin on another server process then reads the committed owner's name.
  return Database.transactionForChurch(churchId, async conn => {
    const { active } = await getAuthorityWithConnection(conn, churchId);
    if (active !== provider) {
      throw new ManualLinkError(409, 'SYNC_AUTHORITY_MISMATCH', 'Planning Center is not the active people source for this church.');
    }
    const [local] = await conn.query(
      `SELECT i.first_name, i.last_name, i.planning_center_id, l.external_person_id
         FROM individuals i LEFT JOIN external_person_links l
           ON l.church_id = i.church_id AND l.individual_id = i.id AND l.provider = ?
        WHERE i.church_id = ? AND i.id = ? AND i.is_active = 1
          AND COALESCE(i.people_type, 'regular') IN ('regular','local_visitor','traveller_visitor')`, [provider, churchId, individualId]);
    if (!local) throw new ManualLinkError(404, 'PCO_LINK_LOCAL_UNAVAILABLE', 'That active person could not be found in this church.');
    const [directory] = await conn.query(
      'SELECT 1 FROM planning_center_directory WHERE church_id = ? AND external_person_id = ?', [churchId, externalPersonId]);
    if (!directory) throw new ManualLinkError(404, 'PCO_DIRECTORY_PERSON_UNAVAILABLE', 'That Planning Center person is no longer in the stored directory. Refresh and search again.');
    const [owner] = await conn.query(
      `SELECT i.first_name, i.last_name FROM individuals i
        WHERE i.church_id = ? AND (i.planning_center_id = ? OR i.id IN (
          SELECT l.individual_id FROM external_person_links l
           WHERE l.church_id = ? AND l.provider = ? AND l.external_person_id = ?))
        ORDER BY i.id LIMIT 1`, [churchId, externalPersonId, churchId, provider, externalPersonId]);
    if (owner) {
      throw new ManualLinkError(409, 'PCO_ALREADY_LINKED', `That Planning Center person is already linked to ${owner.first_name} ${owner.last_name}.`);
    }
    if (local.planning_center_id?.trim() || local.external_person_id) {
      throw new ManualLinkError(409, 'PCO_ALREADY_LINKED', `${local.first_name} ${local.last_name} is already linked to another Planning Center person.`);
    }
    const pair = { churchId, provider, individualId, externalPersonId };
    await upsertPersonLinkWithConnection(conn, { ...pair, linkSource: 'manual', markSeen: false });
    await conn.query(
      "UPDATE individuals SET planning_center_id = ?, updated_at = datetime('now') WHERE church_id = ? AND id = ?",
      [externalPersonId, churchId, individualId]);
    await deleteHoldWithConnection(conn, pair);
    await deleteExclusionWithConnection(conn, pair);
    await conn.query(
      'DELETE FROM people_sync_batch_identity_projection_items WHERE church_id = ? AND provider = ? AND external_person_id = ?',
      [churchId, provider, externalPersonId]);
    const audit = await conn.query(
      // table_name/record_id match the sync's own audit rows so per-person
      // history finds manual links; entity_* is kept for existing readers.
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, table_name, record_id, new_values, church_id)
       SELECT id, 'LINK_PLANNING_CENTER_PERSON', 'individuals', ?, 'individuals', ?, ?, church_id
         FROM users WHERE church_id = ? AND id = ? AND role = 'admin'`,
      [individualId, individualId, JSON.stringify({ externalPersonId }), churchId, actorUserId]);
    if (audit.affectedRows !== 1) throw new ManualLinkError(403, 'PCO_LINK_ADMIN_REQUIRED', 'A church administrator must make this link.');
    return { linked: true };
  }, { immediate: true });
}

module.exports = { linkPerson, ManualLinkError };
