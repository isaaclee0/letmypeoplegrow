const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const logger = require('../config/logger');
logger.exceptions?.unhandle();
logger.rejections?.unhandle();
const Database = require('../config/database');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const { consolidateGatheringAssignments } = require('./families');
const individualsRouter = require('./individuals');
const familiesRouter = require('./families');
const settingsRouter = require('./settings');
const { beginAuthoritySwitch, commitAuthoritySwitch, updatePeopleSyncPolicy } = require('../services/peopleSync/authority');

async function seedUser(churchId, role = 'admin') {
  const res = await Database.query(
    `INSERT INTO users (email, role, first_name, last_name, is_active, church_id)
     VALUES (?, ?, 'Test', 'User', 1, ?)`,
    [`user-${Math.random().toString(36).slice(2)}@example.com`, role, churchId]
  );
  return res.insertId;
}

async function seedIndividual(churchId) {
  const res = await Database.query(
    `INSERT INTO individuals (first_name, last_name, church_id, is_active)
     VALUES ('Test', 'Person', ?, 1)`,
    [churchId]
  );
  return res.insertId;
}

async function seedForeignTierReferences(individualId, foreignChurchId) {
  await Database.query(
    `INSERT INTO engagement_tier_state
       (church_id, individual_id, axis, rules_version, established_tier,
        last_evaluated_week_end)
     VALUES (?, ?, 'primary', 1, 'casual', '2026-08-16')`,
    [foreignChurchId, individualId],
  );
  const transition = await Database.query(
    `INSERT INTO engagement_tier_transitions
       (church_id, individual_id, axis, from_tier, to_tier,
        candidate_started_week_end, confirmed_week_end, rules_version,
        long_term_attended, long_term_opportunities, long_term_rate,
        confirmation_attended, confirmation_opportunities, confirmation_rate)
     VALUES (?, ?, 'community', 'irregular', 'casual', '2026-05-10', '2026-08-09', 1,
             5, 13, ?, 4, 8, 0.5)`,
    [foreignChurchId, individualId, 5 / 13],
  );
  return transition.insertId;
}

async function seedGatheringType(churchId, name) {
  const res = await Database.query(
    `INSERT INTO gathering_types (name, church_id) VALUES (?, ?)`,
    [name, churchId]
  );
  return res.insertId;
}

async function assignToGathering(churchId, gatheringTypeId, individualId, addedBy) {
  await Database.query(
    `INSERT INTO gathering_lists (gathering_type_id, individual_id, added_by, church_id)
     VALUES (?, ?, ?, ?)`,
    [gatheringTypeId, individualId, addedBy, churchId]
  );
}

async function getAssignments(churchId) {
  return Database.query(
    `SELECT gathering_type_id, individual_id, added_by
     FROM gathering_lists WHERE church_id = ?
     ORDER BY gathering_type_id, individual_id`,
    [churchId]
  );
}

async function startPeopleRouteApp(churchId, role = 'admin') {
  const userId = await seedUser(churchId, role);
  Database.getRegistryDb().prepare(
    `INSERT INTO churches (church_id, church_name, is_approved) VALUES (?, 'Test Church', 1)`
  ).run(churchId);
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'authority-route-test-secret';
  const token = jwt.sign({ userId, churchId }, process.env.JWT_SECRET);
  const app = express();
  app.use(express.json());
  app.use('/api/individuals', individualsRouter);
  app.use('/api/families', familiesRouter);
  app.use('/api/settings', settingsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    request: async (path, options = {}) => {
      const response = await fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });
      return { status: response.status, body: await response.json() };
    },
    close: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => server.close(resolve));
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    },
  };
}

async function withRouteChurchDb(fn) {
  return withTestChurchDb(async () => {
    const churchId = `tst${Math.random().toString(36).slice(2, 12)}`;
    Database.getChurchDb(churchId);
    await Database.queryForChurch(
      churchId,
      `INSERT INTO church_settings (church_id, church_name) VALUES (?, 'Route Test Church')`,
      [churchId]
    );
    return Database.setChurchContext(churchId, () => fn(churchId));
  });
}

async function activateAuthority(churchId, provider) {
  await beginAuthoritySwitch(churchId, provider);
  await commitAuthoritySwitch(churchId, provider);
}

test('coordinators receive only their church roster policy and retain existing write restrictions', async () => {
  await withRouteChurchDb(async (churchId) => {
    const familyId = await seedFamily(churchId, 'Coordinator Family');
    const individualId = await seedIndividual(churchId);
    await Database.query('UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?', [familyId, individualId, churchId]);
    await linkPerson(churchId, individualId, 'elvanto', 'elv-person');
    await activateAuthority(churchId, 'elvanto');
    await updatePeopleSyncPolicy(churchId, { syncEnabled: false, peopleEditingLocked: true });

    const otherChurchId = 'otherchurch1';
    Database.getChurchDb(otherChurchId);
    await activateAuthority(otherChurchId, 'planning_center');
    await updatePeopleSyncPolicy(otherChurchId, { syncEnabled: true, peopleEditingLocked: false });

    const app = await startPeopleRouteApp(churchId, 'coordinator');
    try {
      const response = await app.request('/api/families');
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(response.body.peopleSyncPolicy, {
        authorityProvider: 'elvanto', syncEnabled: false, peopleEditingLocked: true,
      });
      assert.strictEqual(response.body.families.length, 1);
      assert.strictEqual(response.body.families[0].id, familyId);
      assert.strictEqual(response.body.families[0].managedBy, 'elvanto');

      const edit = await app.request(`/api/individuals/${individualId}`, {
        method: 'PUT', body: JSON.stringify({ firstName: 'Changed' }),
      });
      assert.strictEqual(edit.status, 403);
      const deletion = await app.request(`/api/individuals/${individualId}/permanent`, { method: 'DELETE' });
      assert.strictEqual(deletion.status, 403);
      assert.strictEqual(deletion.body.error, 'Insufficient permissions.');
    } finally {
      await app.close();
    }
  });
});

test('People exposes medical booleans only for people assigned to a relevant gathering', async () => {
  await withRouteChurchDb(async (churchId) => {
    const gatheringId = await seedGatheringType(churchId, 'Sunday');
    const eligible = await Database.query(
      `INSERT INTO individuals (first_name, last_name, church_id, planning_center_id, pco_has_medical_notes)
       VALUES ('Eligible', 'Person', ?, 'p1', 1)`, [churchId]);
    const outside = await Database.query(
      `INSERT INTO individuals (first_name, last_name, church_id, planning_center_id, pco_has_medical_notes)
       VALUES ('Outside', 'Person', ?, 'p2', 1)`, [churchId]);
    await Database.query('INSERT INTO gathering_lists (gathering_type_id, individual_id, church_id) VALUES (?, ?, ?)', [gatheringId, eligible.insertId, churchId]);
    await Database.query('INSERT INTO planning_center_medical_note_gatherings (church_id, gathering_type_id) VALUES (?, ?)', [churchId, gatheringId]);
    await Database.query(
      `UPDATE church_settings SET planning_center_medical_notes_enabled = 1,
       planning_center_medical_notes_minimum_role = 'admin',
       planning_center_medical_notes_badge_icon = 'heart',
       planning_center_medical_notes_badge_color = '#facc15' WHERE church_id = ?`, [churchId]);
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/individuals');
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.medicalNotesIndicator, { icon: 'heart', color: '#facc15' });
      const eligibleRow = response.body.people.find((person) => person.firstName === 'Eligible');
      const outsideRow = response.body.people.find((person) => person.firstName === 'Outside');
      assert.equal(eligibleRow.hasMedicalNotes, true);
      assert.equal(Object.hasOwn(outsideRow, 'hasMedicalNotes'), false);
      assert.equal(JSON.stringify(response.body).includes('medical_notes'), false);
    } finally {
      await app.close();
    }
  });
});

async function seedFamily(churchId, name = 'Example') {
  const result = await Database.query(
    `INSERT INTO families (church_id, family_name) VALUES (?, ?)`,
    [churchId, name]
  );
  return Number(result.insertId);
}

async function linkPerson(churchId, individualId, provider, externalId) {
  await Database.query(
    `INSERT INTO external_person_links
       (church_id, provider, external_person_id, individual_id, link_source)
     VALUES (?, ?, ?, ?, 'matched')`,
    [churchId, provider, externalId, individualId]
  );
}

async function linkFamily(churchId, familyId, provider, externalId) {
  await Database.query(
    `INSERT INTO external_family_links
       (church_id, provider, external_family_id, family_id, link_source)
     VALUES (?, ?, ?, ?, 'matched')`,
    [churchId, provider, externalId, familyId]
  );
}

test('consolidateGatheringAssignments assigns every individual to the union of gathering types held by any of them', async () => {
  await withTestChurchDb(async (churchId) => {
    const admin = await seedUser(churchId);
    const gatheringA = await seedGatheringType(churchId, 'Sunday AM');
    const gatheringB = await seedGatheringType(churchId, 'Youth Group');

    const alice = await seedIndividual(churchId);
    const bob = await seedIndividual(churchId);
    const carol = await seedIndividual(churchId);

    // Alice was only in gathering A, Bob only in gathering B, Carol in neither.
    await assignToGathering(churchId, gatheringA, alice, admin);
    await assignToGathering(churchId, gatheringB, bob, admin);

    await Database.transaction((conn) =>
      consolidateGatheringAssignments(conn, {
        individualIds: [alice, bob, carol],
        churchId,
        addedBy: admin,
      })
    );

    const assignments = await getAssignments(churchId);
    const pairs = assignments.map((a) => `${a.gathering_type_id}:${a.individual_id}`).sort();

    const expected = [
      `${gatheringA}:${alice}`,
      `${gatheringA}:${bob}`,
      `${gatheringA}:${carol}`,
      `${gatheringB}:${alice}`,
      `${gatheringB}:${bob}`,
      `${gatheringB}:${carol}`,
    ].sort();

    assert.deepStrictEqual(pairs, expected);

    // Regression guard: individual_id must always reference one of the merged
    // individuals, never a families-table id (the original bug).
    for (const a of assignments) {
      assert.ok([alice, bob, carol].includes(a.individual_id));
    }
  });
});

test('consolidateGatheringAssignments does not duplicate an existing row, and refreshes added_by via ON CONFLICT', async () => {
  await withTestChurchDb(async (churchId) => {
    const firstAdmin = await seedUser(churchId);
    const secondAdmin = await seedUser(churchId);
    const gatheringA = await seedGatheringType(churchId, 'Sunday AM');

    const alice = await seedIndividual(churchId);
    const bob = await seedIndividual(churchId);

    await assignToGathering(churchId, gatheringA, alice, firstAdmin);

    await Database.transaction((conn) =>
      consolidateGatheringAssignments(conn, {
        individualIds: [alice, bob],
        churchId,
        addedBy: secondAdmin,
      })
    );

    const assignments = await getAssignments(churchId);
    assert.strictEqual(assignments.length, 2);

    const aliceRow = assignments.find((a) => a.individual_id === alice);
    assert.strictEqual(aliceRow.added_by, secondAdmin);
  });
});

for (const peopleEditingLocked of [true, false]) {
  test(`PCO individual and family routes enforce regular and visitor rules with editing locked=${peopleEditingLocked}`, async () => {
    await withRouteChurchDb(async churchId => {
      await activateAuthority(churchId, 'planning_center');
      await updatePeopleSyncPolicy(churchId, { peopleEditingLocked });
      const familyId = await seedFamily(churchId, 'Legacy Family');
      const regularId = await seedIndividual(churchId);
      const linkedId = await seedIndividual(churchId);
      await Database.query('UPDATE individuals SET people_type = NULL, family_id = ? WHERE church_id = ? AND id = ?', [familyId, churchId, regularId]);
      await Database.query('UPDATE individuals SET people_type = NULL, is_active = 0 WHERE church_id = ? AND id = ?', [churchId, linkedId]);
      await linkPerson(churchId, linkedId, 'planning_center', 'off-list');
      const app = await startPeopleRouteApp(churchId);
      const request = (method, path, body) => app.request(path, { method, body: JSON.stringify(body) });
      try {
        const people = await app.request('/api/individuals');
        assert.equal(people.body.people.find(row => row.id === regularId).peopleType, 'regular');
        const archived = await app.request('/api/individuals/archived');
        assert.equal(archived.body.people.find(row => row.id === linkedId).peopleType, 'regular');
        for (const peopleType of ['regular', undefined, 'unknown']) {
          const denied = await request('POST', '/api/individuals', { firstName: 'New', lastName: 'Regular', peopleType });
          assert.equal(denied.status, 403);
          assert.match(denied.body.error, /list in Planning Center/);
        }
        for (const restoreAs of [undefined, 'local_visitor']) {
          const denied = await request('POST', `/api/individuals/${linkedId}/restore`, { restoreAs });
          assert.equal(denied.status, 403);
          assert.match(denied.body.error, /add them to a list in Planning Center/);
        }
        const managedFamily = await seedFamily(churchId, 'Managed');
        await linkFamily(churchId, managedFamily, 'planning_center', 'pco-household');
        const visitorInManagedFamily = await request('POST', '/api/individuals', {
          firstName: 'New', lastName: 'Member', familyId: managedFamily, peopleType: 'local_visitor',
        });
        assert.equal(visitorInManagedFamily.status, peopleEditingLocked ? 403 : 201);
        const editRegular = await request('PUT', `/api/families/${familyId}`, { familyType: 'regular', familyName: 'Renamed' });
        assert.equal(editRegular.status, 200);
        for (const peopleType of ['local_visitor', 'traveller_visitor']) {
          const created = await request('POST', '/api/individuals', { firstName: 'New', lastName: 'Visitor', peopleType, familyId });
          assert.equal(created.status, 201);
        }
        const blocked = await request('PUT', `/api/families/${familyId}`, { familyType: 'regular', familyName: 'Blocked' });
        assert.equal(blocked.status, 403);
        assert.match(blocked.body.error, /list in Planning Center/);
        const [family] = await Database.query('SELECT family_name FROM families WHERE church_id = ? AND id = ?', [churchId, familyId]);
        assert.equal(family.family_name, 'Renamed');
        const members = await Database.query('SELECT people_type FROM individuals WHERE church_id = ? AND family_id = ? ORDER BY id', [churchId, familyId]);
        assert.deepEqual(members.map(person => person.people_type), ['regular', 'local_visitor', 'traveller_visitor']);
      } finally {
        await app.close();
      }
    });
  });
}

test('Elvanto authority blocks regular creation but leaves visitor creation available', async () => {
  await withRouteChurchDb(async (churchId) => {
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const regular = await app.request('/api/individuals', {
        method: 'POST',
        body: JSON.stringify({ firstName: 'New', lastName: 'Member' }),
      });
      assert.strictEqual(regular.status, 403);
      assert.strictEqual(regular.body.code, 'PEOPLE_SOURCE_LOCKED');
      assert.strictEqual(regular.body.provider, 'elvanto');

      const visitor = await app.request('/api/families/visitor', {
        method: 'POST',
        body: JSON.stringify({
          familyName: 'Visitor Family', peopleType: 'local_visitor',
          people: [{ firstName: 'Local', lastName: 'Visitor' }],
        }),
      });
      assert.strictEqual(visitor.status, 201);

      const disguisedRegular = await app.request('/api/families/visitor', {
        method: 'POST',
        body: JSON.stringify({
          familyName: 'Regular Family', peopleType: 'regular',
          people: [{ firstName: 'Not', lastName: 'Visitor' }],
        }),
      });
      assert.strictEqual(disguisedRegular.status, 403);
      assert.strictEqual(disguisedRegular.body.code, 'PEOPLE_SOURCE_LOCKED');
    } finally {
      await app.close();
    }
  });
});

test('unlocked People-page editing permits local changes while an authority is active', async () => {
  await withRouteChurchDb(async (churchId) => {
    const individualId = await seedIndividual(churchId);
    await linkPerson(churchId, individualId, 'elvanto', 'elvanto-person');
    await activateAuthority(churchId, 'elvanto');
    await updatePeopleSyncPolicy(churchId, { peopleEditingLocked: false });
    const app = await startPeopleRouteApp(churchId);
    try {
      const created = await app.request('/api/individuals', {
        method: 'POST', body: JSON.stringify({ firstName: 'New', lastName: 'Member' }),
      });
      assert.strictEqual(created.status, 201);

      const edited = await app.request(`/api/individuals/${individualId}`, {
        method: 'PUT', body: JSON.stringify({ firstName: 'Changed', lastName: 'Person' }),
      });
      assert.strictEqual(edited.status, 200);
    } finally {
      await app.close();
    }
  });
});

test('only active-authority person links lock managed fields while local badges remain editable', async () => {
  await withRouteChurchDb(async (churchId) => {
    const elvantoManaged = await seedIndividual(churchId);
    const pcoOnly = await seedIndividual(churchId);
    const managedFamily = await seedFamily(churchId, 'Managed Badge Family');
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [managedFamily, elvantoManaged, churchId]
    );
    await linkPerson(churchId, elvantoManaged, 'elvanto', 'elvanto-managed');
    await linkPerson(churchId, elvantoManaged, 'planning_center', 'pco-also-linked');
    await linkPerson(churchId, pcoOnly, 'planning_center', 'pco-only');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const locked = await app.request(`/api/individuals/${elvantoManaged}`, {
        method: 'PUT',
        body: JSON.stringify({ firstName: 'Changed', lastName: 'Name' }),
      });
      assert.strictEqual(locked.status, 403);
      assert.strictEqual(locked.body.provider, 'elvanto');

      const badge = await app.request(`/api/individuals/${elvantoManaged}`, {
        method: 'PUT',
        body: JSON.stringify({ badgeText: 'Local badge' }),
      });
      assert.strictEqual(badge.status, 200);

      const productionShapeBadge = await app.request(`/api/individuals/${elvantoManaged}`, {
        method: 'PUT',
        body: JSON.stringify({
          firstName: 'Test', lastName: 'Person', familyId: managedFamily,
          peopleType: 'regular', isChild: false, badgeText: 'Production payload badge',
        }),
      });
      assert.strictEqual(productionShapeBadge.status, 200);

      const inactiveProvider = await app.request(`/api/individuals/${pcoOnly}`, {
        method: 'PUT',
        body: JSON.stringify({ firstName: 'Locally', lastName: 'Changed' }),
      });
      assert.strictEqual(inactiveProvider.status, 200);

      const rows = await Database.query(
        `SELECT id, first_name, badge_text FROM individuals WHERE id IN (?, ?) AND church_id = ? ORDER BY id`,
        [elvantoManaged, pcoOnly, churchId]
      );
      assert.strictEqual(rows.find((row) => row.id === elvantoManaged).first_name, 'Test');
      assert.strictEqual(rows.find((row) => row.id === elvantoManaged).badge_text, 'Production payload badge');
      assert.strictEqual(rows.find((row) => row.id === pcoOnly).first_name, 'Locally');
    } finally {
      await app.close();
    }
  });
});

test('family managed fields lock for an authority family link or authority-linked member but notes stay local', async () => {
  await withRouteChurchDb(async (churchId) => {
    const linkedFamily = await seedFamily(churchId, 'Externally Linked');
    const memberLinkedFamily = await seedFamily(churchId, 'Member Linked');
    const memberId = await seedIndividual(churchId);
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [memberLinkedFamily, memberId, churchId]
    );
    await linkFamily(churchId, linkedFamily, 'elvanto', 'elvanto-family');
    await linkPerson(churchId, memberId, 'elvanto', 'elvanto-member');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      for (const familyId of [linkedFamily, memberLinkedFamily]) {
        const renamed = await app.request(`/api/families/${familyId}`, {
          method: 'PUT',
          body: JSON.stringify({ familyName: 'Changed' }),
        });
        assert.strictEqual(renamed.status, 403);
        assert.strictEqual(renamed.body.provider, 'elvanto');
      }

      const notes = await app.request(`/api/families/${memberLinkedFamily}`, {
        method: 'PUT',
        body: JSON.stringify({ familyNotes: 'Local pastoral note' }),
      });
      assert.strictEqual(notes.status, 200);
      assert.strictEqual((await Database.query(
        `SELECT family_notes FROM families WHERE id = ? AND church_id = ?`,
        [memberLinkedFamily, churchId]
      ))[0].family_notes, 'Local pastoral note');
    } finally {
      await app.close();
    }
  });
});

test('family member moves and lifecycle actions lock for the active authority', async () => {
  await withRouteChurchDb(async (churchId) => {
    const originalFamily = await seedFamily(churchId, 'Original');
    const targetFamily = await seedFamily(churchId, 'Target');
    const individualId = await seedIndividual(churchId);
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [originalFamily, individualId, churchId]
    );
    await linkPerson(churchId, individualId, 'elvanto', 'elvanto-person');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const move = await app.request(`/api/individuals/${individualId}`, {
        method: 'PUT',
        body: JSON.stringify({ familyId: targetFamily }),
      });
      assert.strictEqual(move.status, 403);

      const archive = await app.request(`/api/individuals/${individualId}`, { method: 'DELETE' });
      assert.strictEqual(archive.status, 403);
      assert.strictEqual(archive.body.action, 'archive');
    } finally {
      await app.close();
    }
  });
});

test('member moves also lock when the source or destination family is authority-managed', async () => {
  await withRouteChurchDb(async (churchId) => {
    const memberManagedFamily = await seedFamily(churchId, 'Managed by Member');
    const directlyManagedFamily = await seedFamily(churchId, 'Directly Managed');
    const localFamily = await seedFamily(churchId, 'Local');
    const managedMember = await seedIndividual(churchId);
    const unlinkedMover = await seedIndividual(churchId);
    const unlinkedOutsider = await seedIndividual(churchId);
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id IN (?, ?) AND church_id = ?`,
      [memberManagedFamily, managedMember, unlinkedMover, churchId]
    );
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [localFamily, unlinkedOutsider, churchId]
    );
    await linkPerson(churchId, managedMember, 'elvanto', 'elvanto-managed-member');
    await linkFamily(churchId, directlyManagedFamily, 'elvanto', 'elvanto-managed-family');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const leaveManagedFamily = await app.request(`/api/individuals/${unlinkedMover}`, {
        method: 'PUT', body: JSON.stringify({ familyId: localFamily }),
      });
      assert.strictEqual(leaveManagedFamily.status, 403);

      const enterManagedFamily = await app.request(`/api/individuals/${unlinkedOutsider}`, {
        method: 'PUT', body: JSON.stringify({ familyId: directlyManagedFamily }),
      });
      assert.strictEqual(enterManagedFamily.status, 403);
    } finally {
      await app.close();
    }
  });
});

test('merge-individuals locks an unlinked selection inherited from its source family', async () => {
  await withRouteChurchDb(async (churchId) => {
    const directlyManagedFamily = await seedFamily(churchId, 'Direct Family');
    const siblingManagedFamily = await seedFamily(churchId, 'Sibling Family');
    const directUnlinked = await seedIndividual(churchId);
    const siblingUnlinked = await seedIndividual(churchId);
    const linkedSibling = await seedIndividual(churchId);
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [directlyManagedFamily, directUnlinked, churchId]
    );
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id IN (?, ?) AND church_id = ?`,
      [siblingManagedFamily, siblingUnlinked, linkedSibling, churchId]
    );
    await linkFamily(churchId, directlyManagedFamily, 'elvanto', 'elvanto-direct-family');
    await linkPerson(churchId, linkedSibling, 'elvanto', 'elvanto-linked-sibling');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const directFamily = await app.request('/api/families/merge-individuals', {
        method: 'POST',
        body: JSON.stringify({ individualIds: [directUnlinked], familyName: 'New Direct Family' }),
      });
      assert.strictEqual(directFamily.status, 403);
      assert.strictEqual(directFamily.body.action, 'move-family-member');

      const linkedSiblingFamily = await app.request('/api/families/merge-individuals', {
        method: 'POST',
        body: JSON.stringify({ individualIds: [siblingUnlinked], familyName: 'New Sibling Family' }),
      });
      assert.strictEqual(linkedSiblingFamily.status, 403);
      assert.strictEqual(linkedSiblingFamily.body.action, 'move-family-member');
    } finally {
      await app.close();
    }
  });
});

test('legacy planning_center_id records remain locked while Planning Center is authoritative', async () => {
  await withRouteChurchDb(async (churchId) => {
    const individualId = await Database.query(
      `INSERT INTO individuals (first_name, last_name, planning_center_id, church_id)
       VALUES ('Legacy', 'Linked', 'legacy-pco', ?)`,
      [churchId]
    );
    await activateAuthority(churchId, 'planning_center');
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request(`/api/individuals/${individualId.insertId}`, {
        method: 'PUT', body: JSON.stringify({ peopleType: 'local_visitor' }),
      });
      assert.strictEqual(response.status, 403);
      assert.strictEqual(response.body.provider, 'planning_center');
    } finally {
      await app.close();
    }
  });
});

test('people and family reads expose external links and the active manager', async () => {
  await withRouteChurchDb(async (churchId) => {
    const familyId = await seedFamily(churchId, 'Linked Family');
    const individualId = await seedIndividual(churchId);
    await Database.query(`UPDATE individuals SET family_id = ? WHERE id = ?`, [familyId, individualId]);
    await linkPerson(churchId, individualId, 'planning_center', 'pco-person');
    await linkPerson(churchId, individualId, 'elvanto', 'elvanto-person');
    await linkFamily(churchId, familyId, 'planning_center', 'pco-family');
    await linkFamily(churchId, familyId, 'elvanto', 'elvanto-family');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const people = await app.request('/api/individuals');
      const person = people.body.people.find((candidate) => candidate.id === individualId);
      assert.deepStrictEqual(person.externalLinks, {
        planning_center: 'pco-person', elvanto: 'elvanto-person',
      });
      assert.strictEqual(person.managedBy, 'elvanto');

      const families = await app.request('/api/families');
      const family = families.body.families.find((candidate) => candidate.id === familyId);
      assert.deepStrictEqual(family.externalLinks, {
        planning_center: 'pco-family', elvanto: 'elvanto-family',
      });
      assert.strictEqual(family.managedBy, 'elvanto');
    } finally {
      await app.close();
    }
  });
});

test('family DTO inherits managedBy from a managed member without fabricating family external links', async () => {
  await withRouteChurchDb(async (churchId) => {
    const familyId = await seedFamily(churchId, 'Inherited Manager');
    const individualId = await seedIndividual(churchId);
    await Database.query(
      `UPDATE individuals SET family_id = ? WHERE id = ? AND church_id = ?`,
      [familyId, individualId, churchId]
    );
    await linkPerson(churchId, individualId, 'elvanto', 'elvanto-family-member');
    await activateAuthority(churchId, 'elvanto');
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/families');
      const family = response.body.families.find((candidate) => candidate.id === familyId);
      assert.strictEqual(family.managedBy, 'elvanto');
      assert.deepStrictEqual(family.externalLinks, {});
    } finally {
      await app.close();
    }
  });
});

test('integration settings expose authority and provider-neutral Elvanto options alongside legacy PCO fields', async () => {
  await withRouteChurchDb(async (churchId) => {
    await Database.query(
      `UPDATE people_sync_settings
          SET authority_provider = 'elvanto', pending_authority_provider = 'planning_center',
              elvanto_include_contacts = 0, elvanto_align_people_type = 1
        WHERE church_id = ?`,
      [churchId]
    );
    await Database.query(
      `UPDATE church_settings
          SET planning_center_sync_enabled = 1, planning_center_track_background_checks = 1
        WHERE church_id = ?`,
      [churchId]
    );
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/settings/integrations');
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(response.body, {
        authorityProvider: 'elvanto',
        pendingAuthorityProvider: 'planning_center',
        elvantoIncludeContacts: false,
        elvantoAlignPeopleType: true,
        planningCenterSyncIndicator: false,
        planningCenterSyncEnabled: true,
        planningCenterTrackBackgroundChecks: true,
        planningCenterMedicalNotes: {
          enabled: false,
          minimumRole: 'admin',
          gatheringTypeIds: [],
          badgeIcon: null,
          badgeColor: null,
          lastRefreshedAt: null,
          lastRefreshResult: null,
        },
      });
    } finally {
      await app.close();
    }
  });
});

test('legacy PCO settings toggle rejects activation and may disable existing PCO authority', async () => {
  await withRouteChurchDb(async (churchId) => {
    const app = await startPeopleRouteApp(churchId);
    try {
      const enabled = await app.request('/api/settings/integrations', {
        method: 'PUT', body: JSON.stringify({ planningCenterSyncIndicator: true }),
      });
      assert.strictEqual(enabled.status, 409);
      assert.strictEqual(enabled.body.code, 'AUTHORITY_REVIEW_REQUIRED');
      assert.deepStrictEqual((await Database.query(
        `SELECT pss.authority_provider, pss.pending_authority_provider, cs.planning_center_sync_indicator
           FROM people_sync_settings pss
           JOIN church_settings cs ON cs.church_id = pss.church_id
          WHERE pss.church_id = ?`,
        [churchId]
      ))[0], {
        authority_provider: 'none',
        pending_authority_provider: null,
        planning_center_sync_indicator: 0,
      });

      await activateAuthority(churchId, 'planning_center');
      await Database.query(
        `UPDATE church_settings SET planning_center_sync_indicator = 1 WHERE church_id = ?`,
        [churchId]
      );

      const disabled = await app.request('/api/settings/integrations', {
        method: 'PUT', body: JSON.stringify({ planningCenterSyncIndicator: false }),
      });
      assert.strictEqual(disabled.status, 200);
      assert.deepStrictEqual((await Database.query(
        `SELECT pss.authority_provider, pss.pending_authority_provider, cs.planning_center_sync_indicator
           FROM people_sync_settings pss
           JOIN church_settings cs ON cs.church_id = pss.church_id
          WHERE pss.church_id = ?`,
        [churchId]
      ))[0], {
        authority_provider: 'none',
        pending_authority_provider: null,
        planning_center_sync_indicator: 0,
      });
    } finally {
      await app.close();
    }
  });
});

test('individual deduplication re-homes engagement history and canonicalises event collisions', async () => {
  await withRouteChurchDb(async (churchId) => {
    const keepId = await seedIndividual(churchId);
    const deleteId = await seedIndividual(churchId);
    const secondDeleteId = await seedIndividual(churchId);
    const recipientId = await seedUser(churchId);
    const detectedFamilyId = await seedFamily(churchId, 'Historical family');
    const keepEvent = await Database.query(
      `INSERT INTO engagement_decline_events
         (church_id, individual_id, from_tier, to_tier,
          effective_week_end, rules_version, detected_at)
       VALUES (?, ?, 'core', 'casual', '2026-08-09', 1, '2026-08-10 09:00:00')`,
      [churchId, keepId],
    );
    const duplicateEvent = await Database.query(
      `INSERT INTO engagement_decline_events
         (church_id, individual_id, family_at_detection_id, from_tier, to_tier,
          effective_week_end, rules_version, detected_at, recovered_at,
          primary_attended_at_detection, primary_opportunities_at_detection,
          primary_rate_at_detection, confirmation_attended_at_detection,
          confirmation_opportunities_at_detection, confirmation_rate_at_detection)
       VALUES (?, ?, ?, 'core', 'casual', '2026-08-09', 1,
               '2026-08-10 08:00:00', '2026-08-18 07:00:00', 3, 8, 0.375,
               2, 8, 0.25)`,
      [churchId, deleteId, detectedFamilyId],
    );
    const uniqueEvent = await Database.query(
      `INSERT INTO engagement_decline_events
         (church_id, individual_id, from_tier, to_tier,
          effective_week_end, rules_version, detected_at)
       VALUES (?, ?, 'casual', 'irregular', '2026-08-16', 1, '2026-08-17 08:00:00')`,
      [churchId, deleteId],
    );
    for (const eventId of [keepEvent.insertId, duplicateEvent.insertId]) {
      await Database.query(
        `INSERT INTO engagement_decline_deliveries
           (church_id, event_id, recipient_type, recipient_id, state, attempts)
         VALUES (?, ?, 'user', ?, 'pending', 1)`,
        [churchId, eventId, recipientId],
      );
    }
    for (const [subjectId, eventId, state] of [
      [keepId, keepEvent.insertId, 'open'],
      [deleteId, duplicateEvent.insertId, 'dismissed'],
      [deleteId, uniqueEvent.insertId, 'open'],
    ]) {
      await Database.query(
        `INSERT INTO pastoral_insight_states
           (church_id, insight_type, subject_id, episode_key,
            decline_event_id, workflow_state)
         VALUES (?, 'primary_decline', ?, ?, ?, ?)`,
        [churchId, subjectId, `primary_decline:event:${eventId}`, eventId, state],
      );
    }
    await Database.query(
      `INSERT INTO pastoral_insight_states
         (church_id, insight_type, subject_id, episode_key, workflow_state)
       VALUES (?, 'visitor_next_step', ?, 'visitor_next_step:first_primary:2026-08-02', 'resolved')`,
      [churchId, deleteId],
    );
    for (const individualId of [keepId, deleteId, secondDeleteId]) {
      await Database.query(
        `INSERT INTO engagement_evaluation_state
           (church_id, individual_id, rules_version, last_evaluated_week_end,
            current_tier, baseline_suppressed)
         VALUES (?, ?, 1, '2026-08-16', 'casual', 0)`,
        [churchId, individualId],
      );
    }
    await Database.query(
      `INSERT INTO engagement_tier_state
         (church_id, individual_id, axis, rules_version, established_tier,
          last_evaluated_week_end)
       VALUES (?, ?, 'primary', 2, 'core', '2026-08-16')`,
      [churchId, keepId],
    );
    await Database.query(
      `INSERT INTO engagement_tier_state
         (church_id, individual_id, axis, rules_version, established_tier,
          candidate_tier, candidate_direction, candidate_started_week_end,
          candidate_final_week_end, last_evaluated_week_end)
       VALUES (?, ?, 'primary', 2, 'casual', 'core', 'higher',
               '2026-08-09', '2026-11-01', '2026-08-16')`,
      [churchId, deleteId],
    );
    await Database.query(
      `INSERT INTO engagement_tier_state
         (church_id, individual_id, axis, rules_version, established_tier,
          last_evaluated_week_end)
       VALUES (?, ?, 'primary', 2, 'irregular', '2026-08-16')`,
      [churchId, secondDeleteId],
    );
    const keepTransition = await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate,
          created_at)
       VALUES (?, ?, 'primary', 'core', 'casual', '2026-05-10', '2026-08-09', 1,
               7, 13, ?, 3, 8, 0.375, '2026-08-20 09:00:00')`,
      [churchId, keepId, 7 / 13],
    );
    await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate,
          pastoral_processed_at, decline_event_id, created_at)
       VALUES (?, ?, 'primary', 'core', 'casual', '2026-05-17', '2026-08-09', 1,
               6, 13, ?, 2, 8, 0.25, '2026-08-18 09:00:00', ?,
               '2026-08-10 09:00:00')`,
      [churchId, deleteId, 6 / 13, duplicateEvent.insertId],
    );
    const uniqueTransition = await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate,
          decline_event_id, created_at)
       VALUES (?, ?, 'primary', 'casual', 'irregular', '2026-05-24', '2026-08-16', 1,
               4, 13, ?, 1, 8, 0.125, ?, '2026-08-21 09:00:00')`,
      [churchId, deleteId, 4 / 13, uniqueEvent.insertId],
    );
    const communityTransition = await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate,
          created_at)
       VALUES (?, ?, 'community', 'casual', 'core', '2026-05-24', '2026-08-16', 1,
               9, 13, ?, 6, 8, 0.75, '2026-08-22 09:00:00')`,
      [churchId, deleteId, 9 / 13],
    );
    await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate,
          created_at)
       VALUES (?, ?, 'primary', 'core', 'casual', '2026-05-31', '2026-08-09', 1,
               12, 13, ?, 7, 8, 0.875, '2026-08-25 09:00:00')`,
      [churchId, secondDeleteId, 12 / 13],
    );
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/individuals/deduplicate', {
        method: 'POST',
        body: JSON.stringify({
          keepId,
          deleteIds: [deleteId, secondDeleteId],
          mergeAssignments: false,
        }),
      });

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, individual_id AS individualId, to_tier AS toTier,
                family_at_detection_id AS familyAtDetectionId,
                detected_at AS detectedAt, recovered_at AS recoveredAt,
                primary_attended_at_detection AS attended,
                primary_opportunities_at_detection AS opportunities,
                primary_rate_at_detection AS rate,
                confirmation_attended_at_detection AS confirmationAttended,
                confirmation_opportunities_at_detection AS confirmationOpportunities,
                confirmation_rate_at_detection AS confirmationRate
         FROM engagement_decline_events WHERE church_id = ? ORDER BY id`,
        [churchId],
      ), [
        {
          id: keepEvent.insertId,
          individualId: keepId,
          toTier: 'casual',
          familyAtDetectionId: detectedFamilyId,
          detectedAt: '2026-08-10 08:00:00',
          recoveredAt: '2026-08-18 07:00:00',
          attended: 3,
          opportunities: 8,
          rate: 0.375,
          confirmationAttended: 2,
          confirmationOpportunities: 8,
          confirmationRate: 0.25,
        },
        {
          id: uniqueEvent.insertId,
          individualId: keepId,
          toTier: 'irregular',
          familyAtDetectionId: null,
          detectedAt: '2026-08-17 08:00:00',
          recoveredAt: null,
          attended: null,
          opportunities: null,
          rate: null,
          confirmationAttended: null,
          confirmationOpportunities: null,
          confirmationRate: null,
        },
      ]);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, individual_id AS individualId, axis,
                from_tier AS fromTier, to_tier AS toTier,
                candidate_started_week_end AS candidateStartedWeekEnd,
                confirmed_week_end AS confirmedWeekEnd, rules_version AS rulesVersion,
                long_term_attended AS longTermAttended,
                long_term_opportunities AS longTermOpportunities,
                long_term_rate AS longTermRate,
                confirmation_attended AS confirmationAttended,
                confirmation_opportunities AS confirmationOpportunities,
                confirmation_rate AS confirmationRate,
                pastoral_processed_at AS pastoralProcessedAt,
                decline_event_id AS declineEventId, created_at AS createdAt
         FROM engagement_tier_transitions WHERE church_id = ? ORDER BY id`,
        [churchId],
      ), [
        {
          id: keepTransition.insertId,
          individualId: keepId,
          axis: 'primary',
          fromTier: 'core',
          toTier: 'casual',
          candidateStartedWeekEnd: '2026-05-17',
          confirmedWeekEnd: '2026-08-09',
          rulesVersion: 1,
          longTermAttended: 6,
          longTermOpportunities: 13,
          longTermRate: 6 / 13,
          confirmationAttended: 2,
          confirmationOpportunities: 8,
          confirmationRate: 0.25,
          pastoralProcessedAt: '2026-08-18 09:00:00',
          declineEventId: keepEvent.insertId,
          createdAt: '2026-08-10 09:00:00',
        },
        {
          id: uniqueTransition.insertId,
          individualId: keepId,
          axis: 'primary',
          fromTier: 'casual',
          toTier: 'irregular',
          candidateStartedWeekEnd: '2026-05-24',
          confirmedWeekEnd: '2026-08-16',
          rulesVersion: 1,
          longTermAttended: 4,
          longTermOpportunities: 13,
          longTermRate: 4 / 13,
          confirmationAttended: 1,
          confirmationOpportunities: 8,
          confirmationRate: 0.125,
          pastoralProcessedAt: null,
          declineEventId: uniqueEvent.insertId,
          createdAt: '2026-08-21 09:00:00',
        },
        {
          id: communityTransition.insertId,
          individualId: keepId,
          axis: 'community',
          fromTier: 'casual',
          toTier: 'core',
          candidateStartedWeekEnd: '2026-05-24',
          confirmedWeekEnd: '2026-08-16',
          rulesVersion: 1,
          longTermAttended: 9,
          longTermOpportunities: 13,
          longTermRate: 9 / 13,
          confirmationAttended: 6,
          confirmationOpportunities: 8,
          confirmationRate: 0.75,
          pastoralProcessedAt: null,
          declineEventId: null,
          createdAt: '2026-08-22 09:00:00',
        },
      ]);
      assert.deepStrictEqual(await Database.query(
        `SELECT individual_id AS individualId, axis, rules_version AS rulesVersion,
                established_tier AS establishedTier, candidate_tier AS candidateTier
         FROM engagement_tier_state WHERE church_id = ? ORDER BY individual_id, axis`,
        [churchId],
      ), [{
        individualId: keepId,
        axis: 'primary',
        rulesVersion: 2,
        establishedTier: 'core',
        candidateTier: null,
      }]);
      assert.deepStrictEqual(await Database.query(
        `SELECT event_id AS eventId, recipient_id AS recipientId, attempts
         FROM engagement_decline_deliveries WHERE church_id = ? ORDER BY id`,
        [churchId],
      ), [{ eventId: keepEvent.insertId, recipientId, attempts: 2 }]);
      const pastoral = await Database.query(
        `SELECT subject_id AS subjectId, episode_key AS episodeKey,
                decline_event_id AS declineEventId
         FROM pastoral_insight_states WHERE church_id = ? ORDER BY id`,
        [churchId],
      );
      assert.equal(pastoral.every((row) => row.subjectId === keepId), true);
      assert.equal(pastoral.some((row) => row.declineEventId === duplicateEvent.insertId), false);
      assert.equal(pastoral.filter((row) =>
        row.episodeKey === `primary_decline:event:${keepEvent.insertId}`).length, 1);
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM engagement_evaluation_state
         WHERE church_id = ? AND individual_id IN (?, ?, ?)`,
        [churchId, keepId, deleteId, secondDeleteId],
      ))[0].count, 0);
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals
         WHERE church_id = ? AND id IN (?, ?)`,
        [churchId, deleteId, secondDeleteId],
      ))[0].count, 0);
      assert.deepStrictEqual(Database.getChurchDb(churchId).prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      await app.close();
    }
  });
});

test('permanent deletion with engagement history returns an archive-only conflict', async () => {
  await withRouteChurchDb(async (churchId) => {
    const individualId = await seedIndividual(churchId);
    const event = await Database.query(
      `INSERT INTO engagement_decline_events
         (church_id, individual_id, from_tier, to_tier,
          effective_week_end, rules_version, detected_at)
       VALUES (?, ?, 'core', 'casual', '2026-08-09', 1, '2026-08-10 08:00:00')`,
      [churchId, individualId],
    );
    await Database.query(
      `INSERT INTO pastoral_insight_states
         (church_id, insight_type, subject_id, episode_key,
          decline_event_id, workflow_state)
       VALUES (?, 'primary_decline', ?, ?, ?, 'resolved')`,
      [churchId, individualId, `primary_decline:event:${event.insertId}`, event.insertId],
    );
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request(`/api/individuals/${individualId}/permanent`, {
        method: 'DELETE',
      });

      assert.strictEqual(response.status, 409);
      assert.strictEqual(response.body.code, 'ENGAGEMENT_HISTORY_REQUIRES_ARCHIVE');
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals WHERE church_id = ? AND id = ?`,
        [churchId, individualId],
      ))[0].count, 1);
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM engagement_decline_events
         WHERE church_id = ? AND individual_id = ?`,
        [churchId, individualId],
      ))[0].count, 1);
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM pastoral_insight_states
         WHERE church_id = ? AND subject_id = ?`,
        [churchId, individualId],
      ))[0].count, 1);
    } finally {
      await app.close();
    }
  });
});

test('permanent deletion preserves tier-transition history that has no decline event', async () => {
  await withRouteChurchDb(async (churchId) => {
    const individualId = await seedIndividual(churchId);
    const transition = await Database.query(
      `INSERT INTO engagement_tier_transitions
         (church_id, individual_id, axis, from_tier, to_tier,
          candidate_started_week_end, confirmed_week_end, rules_version,
          long_term_attended, long_term_opportunities, long_term_rate,
          confirmation_attended, confirmation_opportunities, confirmation_rate)
       VALUES (?, ?, 'community', 'casual', 'core', '2026-05-10', '2026-08-09', 1,
               9, 13, ?, 6, 8, 0.75)`,
      [churchId, individualId, 9 / 13],
    );
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request(`/api/individuals/${individualId}/permanent`, {
        method: 'DELETE',
      });

      assert.strictEqual(response.status, 409);
      assert.strictEqual(response.body.code, 'ENGAGEMENT_HISTORY_REQUIRES_ARCHIVE');
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals WHERE church_id = ? AND id = ?`,
        [churchId, individualId],
      ))[0].count, 1);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, individual_id AS individualId
         FROM engagement_tier_transitions WHERE church_id = ?`,
        [churchId],
      ), [{ id: transition.insertId, individualId }]);
    } finally {
      await app.close();
    }
  });
});

test('individual deduplication rejects invalid or incomplete participant sets without mutation', async (t) => {
  const cases = [
    {
      name: 'empty sources',
      expectedStatus: 400,
      payload: ({ keepId }) => ({ keepId, deleteIds: [] }),
    },
    {
      name: 'duplicate sources',
      expectedStatus: 400,
      payload: ({ keepId, deleteId }) => ({ keepId, deleteIds: [deleteId, deleteId] }),
    },
    {
      name: 'survivor also listed as a source',
      expectedStatus: 400,
      payload: ({ keepId }) => ({ keepId, deleteIds: [keepId] }),
    },
    {
      name: 'non-positive survivor',
      expectedStatus: 400,
      payload: ({ deleteId }) => ({ keepId: 0, deleteIds: [deleteId] }),
    },
    {
      name: 'fractional source',
      expectedStatus: 400,
      payload: ({ keepId }) => ({ keepId, deleteIds: [1.5] }),
    },
    {
      name: 'missing survivor',
      expectedStatus: 404,
      payload: ({ deleteId }) => ({ keepId: 999999, deleteIds: [deleteId] }),
    },
    {
      name: 'foreign survivor',
      expectedStatus: 404,
      payload: ({ deleteId, foreignId }) => ({ keepId: foreignId, deleteIds: [deleteId] }),
    },
    {
      name: 'missing source',
      expectedStatus: 404,
      payload: ({ keepId, deleteId }) => ({ keepId, deleteIds: [deleteId, 999999] }),
    },
    {
      name: 'foreign source',
      expectedStatus: 404,
      payload: ({ keepId, foreignId }) => ({ keepId, deleteIds: [foreignId] }),
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      await withRouteChurchDb(async (churchId) => {
        const keepId = await seedIndividual(churchId);
        const deleteId = await seedIndividual(churchId);
        const foreignChurchId = `${churchId}_foreign`;
        const foreignId = await seedIndividual(foreignChurchId);
        await Database.query(
          `INSERT INTO engagement_tier_state
             (church_id, individual_id, axis, rules_version, established_tier,
              last_evaluated_week_end)
           VALUES (?, ?, 'primary', 1, 'casual', '2026-08-16')`,
          [churchId, deleteId],
        );
        const beforePeople = await Database.query(
          `SELECT id, church_id AS churchId FROM individuals
           WHERE id IN (?, ?, ?) ORDER BY id`,
          [keepId, deleteId, foreignId],
        );
        const beforeState = await Database.query(
          `SELECT church_id AS churchId, individual_id AS individualId,
                  axis, established_tier AS establishedTier
           FROM engagement_tier_state WHERE individual_id = ?`,
          [deleteId],
        );
        const app = await startPeopleRouteApp(churchId);
        try {
          const response = await app.request('/api/individuals/deduplicate', {
            method: 'POST',
            body: JSON.stringify({
              ...scenario.payload({ keepId, deleteId, foreignId }),
              mergeAssignments: false,
            }),
          });

          assert.strictEqual(response.status, scenario.expectedStatus);
          assert.deepStrictEqual(await Database.query(
            `SELECT id, church_id AS churchId FROM individuals
             WHERE id IN (?, ?, ?) ORDER BY id`,
            [keepId, deleteId, foreignId],
          ), beforePeople);
          assert.deepStrictEqual(await Database.query(
            `SELECT church_id AS churchId, individual_id AS individualId,
                    axis, established_tier AS establishedTier
             FROM engagement_tier_state WHERE individual_id = ?`,
            [deleteId],
          ), beforeState);
        } finally {
          await app.close();
        }
      });
    });
  }
});

test('individual deduplication rolls back when source tier rows carry another church ID', async () => {
  await withRouteChurchDb(async (churchId) => {
    const keepId = await seedIndividual(churchId);
    const deleteId = await seedIndividual(churchId);
    const foreignChurchId = `${churchId}_foreign`;
    const transitionId = await seedForeignTierReferences(deleteId, foreignChurchId);
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/individuals/deduplicate', {
        method: 'POST',
        body: JSON.stringify({ keepId, deleteIds: [deleteId], mergeAssignments: false }),
      });

      assert.strictEqual(response.status, 409);
      assert.strictEqual(response.body.code, 'CROSS_CHURCH_TIER_REFERENCE');
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals
         WHERE church_id = ? AND id IN (?, ?)`,
        [churchId, keepId, deleteId],
      ))[0].count, 2);
      assert.deepStrictEqual(await Database.query(
        `SELECT church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_state WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, deleteId],
      ), [{ churchId: foreignChurchId, individualId: deleteId }]);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_transitions WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, deleteId],
      ), [{ id: transitionId, churchId: foreignChurchId, individualId: deleteId }]);
    } finally {
      await app.close();
    }
  });
});

test('individual deduplication rolls back when the survivor tier rows carry another church ID', async () => {
  await withRouteChurchDb(async (churchId) => {
    const keepId = await seedIndividual(churchId);
    const deleteId = await seedIndividual(churchId);
    const foreignChurchId = `${churchId}_foreign`;
    const transitionId = await seedForeignTierReferences(keepId, foreignChurchId);
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request('/api/individuals/deduplicate', {
        method: 'POST',
        body: JSON.stringify({ keepId, deleteIds: [deleteId], mergeAssignments: false }),
      });

      assert.strictEqual(response.status, 409);
      assert.strictEqual(response.body.code, 'CROSS_CHURCH_TIER_REFERENCE');
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals
         WHERE church_id = ? AND id IN (?, ?)`,
        [churchId, keepId, deleteId],
      ))[0].count, 2);
      assert.deepStrictEqual(await Database.query(
        `SELECT church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_state WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, keepId],
      ), [{ churchId: foreignChurchId, individualId: keepId }]);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_transitions WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, keepId],
      ), [{ id: transitionId, churchId: foreignChurchId, individualId: keepId }]);
    } finally {
      await app.close();
    }
  });
});

test('permanent deletion rolls back when tier rows carry another church ID', async () => {
  await withRouteChurchDb(async (churchId) => {
    const individualId = await seedIndividual(churchId);
    const foreignChurchId = `${churchId}_foreign`;
    const transitionId = await seedForeignTierReferences(individualId, foreignChurchId);
    const app = await startPeopleRouteApp(churchId);
    try {
      const response = await app.request(`/api/individuals/${individualId}/permanent`, {
        method: 'DELETE',
      });

      assert.strictEqual(response.status, 409);
      assert.strictEqual(response.body.code, 'CROSS_CHURCH_TIER_REFERENCE');
      assert.equal((await Database.query(
        `SELECT COUNT(*) AS count FROM individuals WHERE church_id = ? AND id = ?`,
        [churchId, individualId],
      ))[0].count, 1);
      assert.deepStrictEqual(await Database.query(
        `SELECT church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_state WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, individualId],
      ), [{ churchId: foreignChurchId, individualId }]);
      assert.deepStrictEqual(await Database.query(
        `SELECT id, church_id AS churchId, individual_id AS individualId
         FROM engagement_tier_transitions WHERE church_id = ? AND individual_id = ?`,
        [foreignChurchId, individualId],
      ), [{ id: transitionId, churchId: foreignChurchId, individualId }]);
    } finally {
      await app.close();
    }
  });
});
