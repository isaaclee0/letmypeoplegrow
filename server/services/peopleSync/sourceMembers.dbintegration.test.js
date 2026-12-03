const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const { createBatch, updateBatch, deleteBatch } = require('./batchRepository');
const { beginBatchRead, readPreviousMembership, recordBatchMembers, countOnlyInBatch } = require('./sourceMembers');

const P = 'planning_center';

async function seedBatch(churchId, externalId, name) {
  const batch = await createBatch({
    churchId, provider: P, name, initialDraftSource: { kind: 'planning_center_list', externalId, name },
  });
  await Database.queryForChurch(churchId, `UPDATE people_sync_batches SET source_external_id = draft_source_external_id,
    source_kind = draft_source_kind, draft_source_external_id = NULL WHERE id = ? AND church_id = ?`, [batch.id, churchId]);
  return batch.id;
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

test('distinguishes unknown membership coverage from a confirmed empty list and ignores a superseded read', async () => {
  await withTestChurchDb(async churchId => {
    const a = await seedBatch(churchId, '1', 'A');
    const b = await seedBatch(churchId, '2', 'B');
    await recordBatchMembers(churchId, P, a, []);
    assert.equal(await countOnlyInBatch(churchId, P, a), null);
    await recordBatchMembers(churchId, P, b, []);
    assert.equal(await countOnlyInBatch(churchId, P, a), 0);
    await Database.queryForChurch(churchId, 'UPDATE people_sync_batches SET source_revision = 2 WHERE church_id = ? AND id = ?', [churchId, a]);
    await recordBatchMembers(churchId, P, a, ['old'], { sourceRevision: 1, sourceExternalId: '1' });
    assert.equal(await countOnlyInBatch(churchId, P, a), null);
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

test('an older empty read completing after a newer populated read cannot overwrite its membership', async () => {
  await withTestChurchDb(async churchId => {
    const id = await seedBatch(churchId, '1', 'A');
    const batch = { id, sourceRevision: 1, source: { externalId: '1' } };
    const old = await beginBatchRead(churchId, P, batch);
    const fresh = await beginBatchRead(churchId, P, batch);
    await seedLinked(churchId, 'still-here');
    await recordBatchMembers(churchId, P, id, ['still-here'], { readToken: fresh });
    await recordBatchMembers(churchId, P, id, [], { readToken: old });
    assert.equal(await countOnlyInBatch(churchId, P, id), 1);
    await beginBatchRead(churchId, P, batch);
    assert.equal(await countOnlyInBatch(churchId, P, id), null);
  });
});

test('ignores visitors, inactive and unlinked people', async () => {
  await withTestChurchDb(async (churchId) => {
    const a = await seedBatch(churchId, '1', 'A');
    await seedLinked(churchId, 'v', { type: 'local_visitor' });
    await seedLinked(churchId, 'i', { active: 0 });
    await seedLinked(churchId, 'r', { type: null });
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

test('the previous read and empty-read flag distinguish never read, populated, suspect empty and another source', async () => {
  await withTestChurchDb(async churchId => {
    const id = await seedBatch(churchId, '1', 'A');
    const batch = { id, sourceRevision: 1, source: { externalId: '1' } };
    const pendingSince = async () => (await Database.queryForChurch(churchId,
      'SELECT empty_read_pending_since AS v FROM people_sync_batches WHERE id = ?', [id]))[0].v;
    assert.deepStrictEqual(await readPreviousMembership(churchId, P, batch), { hadMembers: false, emptyReadPending: false });
    await recordBatchMembers(churchId, P, id, ['x'], { emptyReadPending: false });
    assert.deepStrictEqual(await readPreviousMembership(churchId, P, batch), { hadMembers: true, emptyReadPending: false });
    await recordBatchMembers(churchId, P, id, [], { emptyReadPending: true });
    const since = await pendingSince();
    assert.ok(since);
    assert.deepStrictEqual(await readPreviousMembership(churchId, P, batch), { hadMembers: false, emptyReadPending: true });
    // A repeated suspect read keeps the original time; a populated read clears it.
    await recordBatchMembers(churchId, P, id, [], { emptyReadPending: true });
    assert.strictEqual(await pendingSince(), since);
    await recordBatchMembers(churchId, P, id, ['y'], { emptyReadPending: true });
    assert.strictEqual(await pendingSince(), null);
    // Rows recorded for an earlier source revision are a different list.
    await recordBatchMembers(churchId, P, id, [], { emptyReadPending: true });
    await Database.queryForChurch(churchId, 'UPDATE people_sync_batches SET source_revision = 2 WHERE id = ?', [id]);
    await recordBatchMembers(churchId, P, id, ['z'], { sourceRevision: 1, sourceExternalId: '1' });
    assert.deepStrictEqual(await readPreviousMembership(churchId, P, { ...batch, sourceRevision: 2 }), { hadMembers: false, emptyReadPending: false });
  });
});
