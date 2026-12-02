'use strict';

// Records which provider people were on each synced list at the last complete
// read, so list removal can warn how many people it would leave on no list.

const Database = require('../../config/database');
const { randomUUID } = require('node:crypto');
const { assertConnectionGenerationWithConnection } = require('./connectionStore');

// Reserve this read before the first provider request. An older run completing
// later cannot replace a newer observation with stale (possibly empty) membership.
async function beginBatchRead(churchId, provider, batch) {
  const token = randomUUID();
  const result = await Database.queryForChurch(churchId, `UPDATE people_sync_batches
    SET membership_read_token = ?, membership_source_revision = NULL
    WHERE church_id = ? AND provider = ? AND id = ? AND source_revision = ? AND source_external_id = ?`,
  [token, churchId, provider, batch.id, batch.sourceRevision, batch.source.externalId]);
  return result.affectedRows === 1 ? token : null;
}

async function recordBatchMembers(churchId, provider, batchId, externalIds, expected = {}) {
  const ids = [...new Set((externalIds || [])
    .map((id) => (id === null || id === undefined ? '' : String(id).trim()))
    .filter(Boolean))];
  const recordedAt = new Date().toISOString();
  return Database.transactionForChurch(churchId, async (conn) => {
    if (expected.connectionGeneration != null) {
      await assertConnectionGenerationWithConnection(conn, { churchId, provider, expectedGeneration: expected.connectionGeneration });
    }
    const updated = await conn.query(
      `UPDATE people_sync_batches SET membership_source_revision = source_revision
       WHERE church_id = ? AND provider = ? AND id = ?
       AND (? IS NULL OR (source_revision = ? AND source_external_id = ?))
       AND (? = 0 OR membership_read_token = ?)`,
      [churchId, provider, batchId, expected.sourceRevision ?? null, expected.sourceRevision ?? null, expected.sourceExternalId ?? null,
        Object.hasOwn(expected, 'readToken') ? 1 : 0, expected.readToken ?? null]);
    if (!updated.affectedRows) return { count: 0 };
    await conn.query(
      'DELETE FROM people_sync_source_members WHERE church_id = ? AND provider = ? AND batch_id = ?',
      [churchId, provider, batchId]);
    for (const id of ids) {
      await conn.query(
        `INSERT INTO people_sync_source_members (church_id, provider, batch_id, external_person_id, recorded_at)
         VALUES (?, ?, ?, ?, ?)`, [churchId, provider, batchId, id, recordedAt]);
    }
    return { count: ids.length };
  });
}

// Active linked regulars on this list and on no other enabled list.
async function countOnlyInBatch(churchId, provider, batchId) {
  const rows = await Database.queryForChurch(churchId,
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM people_sync_batches b WHERE b.church_id = ? AND b.provider = ? AND b.enabled = 1
       AND b.legacy_provider_batch_id IS NULL AND (b.membership_source_revision IS NOT b.source_revision
         OR b.source_status IN ('missing','error') OR b.draft_source_external_id IS NOT NULL)
       ) THEN NULL ELSE COUNT(DISTINCT m.external_person_id) END AS n
       FROM people_sync_source_members m
       JOIN external_person_links l
         ON l.church_id = m.church_id AND l.provider = m.provider AND l.external_person_id = m.external_person_id
       JOIN individuals i ON i.id = l.individual_id AND i.church_id = m.church_id
      WHERE m.church_id = ? AND m.provider = ? AND m.batch_id = ?
        AND i.is_active = 1 AND (i.people_type = 'regular' OR (m.provider = 'planning_center' AND i.people_type IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM people_sync_source_members o
            JOIN people_sync_batches b ON b.id = o.batch_id AND b.church_id = o.church_id AND b.provider = o.provider
           WHERE o.church_id = m.church_id AND o.provider = m.provider
             AND o.external_person_id = m.external_person_id
             AND o.batch_id <> m.batch_id AND b.enabled = 1 AND b.legacy_provider_batch_id IS NULL)`,
    [churchId, provider, churchId, provider, batchId]);
  return rows[0]?.n ?? null;
}

module.exports = { beginBatchRead, recordBatchMembers, countOnlyInBatch };
