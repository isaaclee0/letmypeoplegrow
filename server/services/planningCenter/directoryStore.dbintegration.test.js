const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const { replaceDirectory, searchDirectory, getDirectoryFetchedAt } = require('./directoryStore');

const T1 = '2026-12-03T00:00:00.000Z';

test('replaceDirectory stores only allowed columns', async () => {
  await withTestChurchDb(async (churchId) => {
    const { count } = await replaceDirectory(churchId, [
      { id: '1', firstName: 'John', lastName: 'Smith', state: 'active', child: false, householdIds: ['h1'], email: 'j@x.com' },
    ], T1, new Map([['h1', 'Smith Family']]));
    assert.strictEqual(count, 1);
    const cols = (await Database.queryForChurch(churchId, 'PRAGMA table_info(planning_center_directory)')).map(c => c.name);
    assert.ok(!cols.includes('email'));
    assert.deepStrictEqual(cols.sort(), ['church_id', 'external_person_id', 'fetched_at', 'first_name', 'household_ids',
      'household_names', 'is_child', 'last_name', 'status'].sort());
    const [row] = await Database.queryForChurch(churchId, 'SELECT * FROM planning_center_directory WHERE church_id = ?', [churchId]);
    assert.strictEqual(row.first_name, 'John');
    assert.strictEqual(row.status, 'active');
    assert.strictEqual(row.household_names, '["Smith Family"]');
    assert.strictEqual(await getDirectoryFetchedAt(churchId), T1);
  });
});

test('replaceDirectory replaces previous rows', async () => {
  await withTestChurchDb(async (churchId) => {
    await replaceDirectory(churchId, [{ id: '1', firstName: 'A', lastName: 'B', state: 'active' }], T1);
    await replaceDirectory(churchId, [{ id: '2', firstName: 'C', lastName: 'D', state: 'archived' }], '2026-12-04T00:00:00.000Z');
    const rows = await Database.queryForChurch(churchId, 'SELECT external_person_id, status FROM planning_center_directory');
    assert.deepStrictEqual(rows.map(r => [r.external_person_id, r.status]), [['2', 'inactive']]);
    assert.strictEqual(await getDirectoryFetchedAt(churchId), '2026-12-04T00:00:00.000Z');
  });
});

test('searchDirectory matches "jo sm" against "John Smith" and marks linked people', async () => {
  await withTestChurchDb(async (churchId) => {
    await replaceDirectory(churchId, [
      { id: '1', firstName: 'John', lastName: 'Smith', state: 'active', child: false, householdIds: ['h1'] },
      { id: '2', firstName: 'Joan', lastName: 'Jones', state: 'active' },
    ], T1, new Map([['h1', 'Smith Family']]));
    const ind = await Database.queryForChurch(churchId,
      "INSERT INTO individuals (first_name, last_name, church_id, is_active) VALUES ('John','Smith',?,1)", [churchId]);
    await Database.queryForChurch(churchId,
      `INSERT INTO external_person_links (church_id, provider, external_person_id, individual_id, link_source)
       VALUES (?, 'planning_center', '1', ?, 'manual')`, [churchId, ind.insertId]);
    const res = await searchDirectory(churchId, 'jo sm');
    assert.strictEqual(res.length, 1);
    assert.deepStrictEqual(res[0], { externalPersonId: '1', firstName: 'John', lastName: 'Smith', status: 'active',
      isChild: false, householdNames: ['Smith Family'], linkedIndividualId: ind.insertId });
    const byLast = await searchDirectory(churchId, 'JON');
    assert.deepStrictEqual(byLast.map(r => [r.externalPersonId, r.linkedIndividualId]), [['2', null]]);
    assert.deepStrictEqual(await searchDirectory(churchId, '%'), []);
  });
});

test('rows are isolated per church', async () => {
  await withTestChurchDb(async (churchId) => {
    await replaceDirectory(churchId, [{ id: '1', firstName: 'John', lastName: 'Smith', state: 'active' }], T1);
    await Database.queryForChurch(churchId,
      `INSERT INTO planning_center_directory (church_id, external_person_id, first_name, last_name, fetched_at)
       VALUES ('other_church', '9', 'John', 'Other', ?)`, [T1]);
    assert.deepStrictEqual((await searchDirectory(churchId, 'john')).map(r => r.externalPersonId), ['1']);
    await replaceDirectory(churchId, [], T1);
    const left = await Database.queryForChurch(churchId, "SELECT COUNT(*) AS n FROM planning_center_directory WHERE church_id = 'other_church'");
    assert.strictEqual(left[0].n, 1);
  });
});
