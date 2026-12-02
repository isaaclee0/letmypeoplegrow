const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const { createBatch, updateBatch, deleteBatch } = require('./batchRepository');
const { recordBatchMembers, countOnlyInBatch } = require('./sourceMembers');

const P = 'planning_center';

async function seedBatch(churchId, externalId, name) {
  return (await createBatch({
    churchId, provider: P, name, initialDraftSource: { kind: 'planning_center_list', externalId, name },
  })).id;
}

async function seedLinked(churchId, extId, { type = 'regular', active = 1 } = {}) {
  const r = await Database.queryForChurch(churchId,
    "INSERT INTO individuals (church_id, first_name, last_name, people_type, is_active) VALUES (?, 'A', ?, ?, ?)",
    [churchId, `P${extId}`, type, active]);
  await Database.queryForChurch(churchId,
    `INSERT INTO external_person_links (church_id, provider, external_person_id, individual_id, link_source)
     VALUES (?, ?, ?, ?, 'matched')`, [churchId, P, extId, Number(r.insertId)]);
}

test('countOnlyInBatch excludes people on another enabled list', async () => {
  await withTestChurchDb(async (churchId) => {
    const a = await seedBatch(churchId, '1', 'A');
    const b = await seedBatch(churchId, '2', 'B');
    await seedLinked(churchId, 'x');
    await seedLinked(churchId, 'y');
    await recordBatchMembers(churchId, P, a, ['x', 'y']);
    await recordBatchMembers(churchId, P, b, ['y']);
    assert.strictEqual(await countOnlyInBatch(churchId, P, a), 1);
  });
});

test('counts people whose other list is disabled', async () => {
  await withTestChurchDb(async (churchId) => {
    const a = await seedBatch(churchId, '1', 'A');
    const b = await seedBatch(churchId, '2', 'B');
    await seedLinked(churchId, 'y');
    await recordBatchMembers(churchId, P, a, ['y']);
    await recordBatchMembers(churchId, P, b, ['y']);
    await Database.queryForChurch(churchId, 'UPDATE people_sync_batches SET enabled = 0 WHERE id = ?', [b]);
    assert.strictEqual(await countOnlyInBatch(churchId, P, a), 1);
  });
});

test('ignores visitors, inactive and unlinked people', async () => {
  await withTestChurchDb(async (churchId) => {
    const a = await seedBatch(churchId, '1', 'A');
    await seedLinked(churchId, 'v', { type: 'local_visitor' });
    await seedLinked(churchId, 'i', { active: 0 });
    await seedLinked(churchId, 'r');
    await recordBatchMembers(churchId, P, a, ['v', 'i', 'r', 'unlinked']);
    assert.strictEqual(await countOnlyInBatch(churchId, P, a), 1);
  });
});

test('recordBatchMembers replaces rows and deleteBatch removes them', async () => {
  await withTestChurchDb(async (churchId) => {
    const a = await seedBatch(churchId, '1', 'A');
    await recordBatchMembers(churchId, P, a, ['x', 'y']);
    await recordBatchMembers(churchId, P, a, ['z']);
    const rows = await Database.queryForChurch(churchId, 'SELECT external_person_id FROM people_sync_source_members WHERE batch_id = ?', [a]);
    assert.deepStrictEqual(rows.map(r => r.external_person_id), ['z']);
    await deleteBatch(churchId, P, a);
    const after = await Database.queryForChurch(churchId, 'SELECT * FROM people_sync_source_members WHERE batch_id = ?', [a]);
    assert.strictEqual(after.length, 0);
  });
});
