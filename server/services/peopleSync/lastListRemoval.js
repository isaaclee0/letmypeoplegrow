'use strict';

const { randomUUID } = require('node:crypto');
const Database = require('../../config/database');
const PCO = 'planning_center';

async function activeRegularLinks(conn, churchId) {
  return conn.query(
    `SELECT i.id AS individualId, l.external_person_id AS externalPersonId,
            trim(i.first_name || ' ' || i.last_name) AS name
       FROM individuals i JOIN external_person_links l ON l.church_id = i.church_id AND l.individual_id = i.id
      WHERE i.church_id = ? AND l.provider = ? AND COALESCE(i.people_type, 'regular') = 'regular' AND i.is_active = 1
        AND (NULLIF(TRIM(i.planning_center_id), '') IS NULL OR i.planning_center_id = l.external_person_id)
        AND NOT EXISTS (SELECT 1 FROM individuals owner WHERE owner.church_id = i.church_id
              AND owner.planning_center_id = l.external_person_id AND owner.id <> i.id)
      ORDER BY i.id`, [churchId, PCO]);
}

async function enabledLists(conn, churchId) {
  return conn.query(`SELECT id FROM people_sync_batches WHERE church_id = ? AND provider = ?
    AND enabled = 1 AND legacy_provider_batch_id IS NULL`, [churchId, PCO]);
}

async function settings(conn, churchId) {
  const [row] = await conn.query(`SELECT pending_list_removal_review FROM people_sync_settings
    WHERE church_id = ? AND authority_provider = ? AND authoritative_rules_confirmed_at IS NOT NULL`, [churchId, PCO]);
  return row;
}

// Capture the established links before deleting the last enabled list. No scheduled job
// will run with zero lists, so this reviewed set must survive leaving the settings page.
async function captureWithConnection(conn, churchId, batch) {
  if (!batch.enabled || !batch.source_external_id || batch.legacy_provider_batch_id != null) return;
  const lists = await enabledLists(conn, churchId);
  if (lists.length !== 1 || lists[0].id !== batch.id || !await settings(conn, churchId)) return;
  const people = await activeRegularLinks(conn, churchId);
  const pending = people.length ? {
    id: randomUUID(), batchId: batch.id, sourceRevision: batch.source_revision, listName: batch.name,
    people: people.map(({ individualId, externalPersonId }) => ({ individualId, externalPersonId })),
  } : null;
  if (pending) {
    await conn.query(`INSERT INTO people_sync_runs (church_id, provider, batch_id, trigger, fetch_mode, status, counts, completed_at)
      VALUES (?, ?, ?, 'manual', 'full', 'review_required', ?, datetime('now'))`,
    [churchId, PCO, batch.id, JSON.stringify({ archive: 0, pendingArchives: people.length })]);
    await conn.query(`INSERT INTO notifications (user_id, title, message, notification_type, church_id)
      SELECT id, 'Planning Center list removal', ?, 'system', church_id FROM users
      WHERE church_id = ? AND role = 'admin' AND is_active = 1`,
    [`Review ${people.length} linked regulars after removing the final list in Settings → Integrations.`, churchId]);
  }
  await conn.query('UPDATE people_sync_settings SET pending_list_removal_review = ? WHERE church_id = ?',
    [pending && JSON.stringify(pending), churchId]);
}

async function currentReview(conn, churchId) {
  const policy = await settings(conn, churchId);
  if (!policy?.pending_list_removal_review || (await enabledLists(conn, churchId)).length) return null;
  const pending = JSON.parse(policy.pending_list_removal_review);
  const identities = new Map(pending.people.map(person => [person.individualId, person.externalPersonId]));
  const people = (await activeRegularLinks(conn, churchId)).filter(person => identities.get(person.individualId) === person.externalPersonId);
  return people.length ? { id: pending.id, listName: pending.listName, batchId: pending.batchId, sourceRevision: pending.sourceRevision, people } : null;
}

function getReview(churchId) {
  return Database.transactionForChurch(churchId, conn => currentReview(conn, churchId));
}

async function apply(churchId, { reviewId, individualIds, userId }) {
  if (typeof reviewId !== 'string' || !Array.isArray(individualIds) || !individualIds.length ||
      individualIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(individualIds).size !== individualIds.length) {
    throw Object.assign(new Error('Select the regulars to archive.'), { status: 400 });
  }
  return Database.transactionForChurch(churchId, async conn => {
    const review = await currentReview(conn, churchId);
    const people = new Map((review?.people || []).map(person => [person.individualId, person]));
    if (review?.id !== reviewId || individualIds.some(id => !people.has(id))) {
      throw Object.assign(new Error('The list or a selected person changed. Refresh before reviewing the removal again.'), { status: 409 });
    }
    const run = await conn.query(`INSERT INTO people_sync_runs
      (church_id, provider, trigger, fetch_mode, status, counts, completed_at)
      VALUES (?, ?, 'manual', 'full', 'applied', ?, datetime('now'))`, [churchId, PCO, JSON.stringify({ archive: individualIds.length })]);
    for (const id of individualIds) {
      const change = { isActive: false, provider: PCO, externalPersonId: people.get(id).externalPersonId,
        reason: 'outside_all_sync_sources', runId: run.insertId, automatic: false, removedBatchId: review.batchId, sourceRevision: review.sourceRevision };
      await conn.query(`UPDATE individuals SET is_active = 0, updated_at = datetime('now') WHERE church_id = ? AND id = ?`, [churchId, id]);
      await conn.query(`INSERT INTO audit_log (church_id,user_id,action,table_name,record_id,old_values,new_values)
        VALUES (?,?,'PEOPLE_SYNC_ARCHIVE','individuals',?,?,?)`, [churchId, userId, id, JSON.stringify({ isActive: true }), JSON.stringify(change)]);
      people.delete(id);
    }
    // A second submission must reopen the remaining set after another admin acted.
    const pending = people.size ? { ...review, id: randomUUID(),
      people: [...people.values()].map(({ individualId, externalPersonId }) => ({ individualId, externalPersonId })) } : null;
    await conn.query('UPDATE people_sync_settings SET pending_list_removal_review = ? WHERE church_id = ?',
      [pending && JSON.stringify(pending), churchId]);
    return { archived: individualIds.length, runId: run.insertId };
  });
}

module.exports = { captureWithConnection, getReview, apply };
