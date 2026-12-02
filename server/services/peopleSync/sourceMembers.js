'use strict';

// Records which provider people were on each synced list at the last complete
// read, so list removal can warn how many people it would leave on no list.

const Database = require('../../config/database');

async function recordBatchMembers(churchId, provider, batchId, externalIds) {
  const ids = [...new Set((externalIds || [])
    .map((id) => (id === null || id === undefined ? '' : String(id).trim()))
    .filter(Boolean))];
  const recordedAt = new Date().toISOString();
  await Database.transactionForChurch(churchId, async (conn) => {
    await conn.query(
      'DELETE FROM people_sync_source_members WHERE church_id = ? AND provider = ? AND batch_id = ?',
      [churchId, provider, batchId]);
    for (const id of ids) {
      await conn.query(
        `INSERT INTO people_sync_source_members (church_id, provider, batch_id, external_person_id, recorded_at)
         VALUES (?, ?, ?, ?, ?)`, [churchId, provider, batchId, id, recordedAt]);
    }
  });
  return { count: ids.length };
}

// Active linked regulars on this list and on no other enabled list.
async function countOnlyInBatch(churchId, provider, batchId) {
  const rows = await Database.queryForChurch(churchId,
    `SELECT COUNT(DISTINCT m.external_person_id) AS n
       FROM people_sync_source_members m
       JOIN external_person_links l
         ON l.church_id = m.church_id AND l.provider = m.provider AND l.external_person_id = m.external_person_id
       JOIN individuals i ON i.id = l.individual_id AND i.church_id = m.church_id
      WHERE m.church_id = ? AND m.provider = ? AND m.batch_id = ?
        AND i.is_active = 1 AND i.people_type = 'regular'
        AND NOT EXISTS (
          SELECT 1 FROM people_sync_source_members o
            JOIN people_sync_batches b ON b.id = o.batch_id AND b.church_id = o.church_id AND b.provider = o.provider
           WHERE o.church_id = m.church_id AND o.provider = m.provider
             AND o.external_person_id = m.external_person_id
             AND o.batch_id <> m.batch_id AND b.enabled = 1)`,
    [churchId, provider, batchId]);
  return Number(rows[0]?.n || 0);
}

module.exports = { recordBatchMembers, countOnlyInBatch };
