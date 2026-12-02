const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const {
  PEOPLE_SOURCE_LOCKED,
  beginAuthoritySwitch,
  commitAuthoritySwitch,
  updatePeopleSyncPolicy,
} = require('./authority');
const regularGuard = require('./regularGuard');

// The route handlers delegate to check()/describePeople()/checkPeopleTypeChange()
// before any write, so these tests exercise that wiring end-to-end against a real
// per-church database with PCO active and people editing unlocked.

async function activatePco(churchId) {
  await beginAuthoritySwitch(churchId, 'planning_center');
  await commitAuthoritySwitch(churchId, 'planning_center');
  await updatePeopleSyncPolicy(churchId, { peopleEditingLocked: false });
}

async function seedPerson(churchId, { peopleType = 'regular', linked = false, active = 0 } = {}) {
  const result = await Database.query(
    `INSERT INTO individuals (church_id, first_name, last_name, people_type, is_active)
     VALUES (?, 'Ada', 'Lovelace', ?, ?)`,
    [churchId, peopleType, active]
  );
  const id = Number(result.insertId);
  if (linked) {
    await Database.query(
      `INSERT INTO external_person_links
         (church_id, provider, external_person_id, individual_id, link_source)
       VALUES (?, 'planning_center', ?, ?, 'matched')`,
      [churchId, `pco-${id}`, id]
    );
  }
  return id;
}

test('adding regulars from the attendance page is blocked under PCO even when editing is unlocked', async () => {
  await withTestChurchDb(async (churchId) => {
    await activatePco(churchId);
    const blocked = await regularGuard.check(churchId, 'create-regular');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, PEOPLE_SOURCE_LOCKED);
  });
});

test('regulars are not blocked when no authority is active', async () => {
  await withTestChurchDb(async (churchId) => {
    assert.equal(await regularGuard.check(churchId, 'create-regular'), null);
  });
});

test('mass change to a visitor type is never blocked', async () => {
  await withTestChurchDb(async (churchId) => {
    await activatePco(churchId);
    const id = await seedPerson(churchId, { peopleType: 'regular', active: 1 });
    assert.equal(await regularGuard.checkPeopleTypeChange(churchId, [id], 'local_visitor'), null);
  });
});

test('restoring a linked archived person is blocked with list guidance', async () => {
  await withTestChurchDb(async (churchId) => {
    await activatePco(churchId);
    const id = await seedPerson(churchId, { linked: true });
    const [person] = await regularGuard.describePeople(churchId, [id]);
    assert.equal(person.isLinked, true);
    const blocked = await regularGuard.check(churchId, 'restore', person, {});
    assert.equal(blocked.status, 403);
    assert.ok(blocked.body.error.includes('add them to a list in Planning Center'));
  });
});

test('restoring an unlinked archived regular is blocked unless restored as a visitor', async () => {
  await withTestChurchDb(async (churchId) => {
    await activatePco(churchId);
    const id = await seedPerson(churchId, { linked: false });
    const [person] = await regularGuard.describePeople(churchId, [id]);
    assert.equal((await regularGuard.check(churchId, 'restore', person, {})).status, 403);
    assert.equal(await regularGuard.check(churchId, 'restore', person, { restoreAs: 'local_visitor' }), null);
  });
});

test('mass promotion rejects the whole request when any unlinked visitor is included', async () => {
  await withTestChurchDb(async (churchId) => {
    await activatePco(churchId);
    const linkedVisitor = await seedPerson(churchId, { peopleType: 'local_visitor', linked: true, active: 1 });
    const unlinkedVisitor = await seedPerson(churchId, { peopleType: 'traveller_visitor', active: 1 });
    assert.equal(await regularGuard.checkPeopleTypeChange(churchId, [linkedVisitor], 'regular'), null);
    const blocked = await regularGuard.checkPeopleTypeChange(churchId, [linkedVisitor, unlinkedVisitor], 'regular');
    assert.equal(blocked.status, 403);
  });
});
