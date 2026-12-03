'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const { createPlanningCenterPeopleSyncRouter } = require('../../routes/integrations/planningCenterPeopleSync');
const { replaceDirectory } = require('../planningCenter/directoryStore');
const { upsertConnection } = require('./connectionStore');
const orchestrator = require('./orchestrator');
const { linkPerson } = require('./manualLink');

process.env.SYNC_REVIEW_SECRET ||= 'manual-link-review-test';
process.env.INTEGRATION_CREDENTIALS_KEY ||= Buffer.alloc(32, 5).toString('base64');
const provider = 'planning_center';
const fetchedAt = '2026-12-03T03:00:00Z';
const external = { id: 'p1', firstName: 'Pat', lastName: 'One', state: 'active', child: false, householdIds: [] };

async function seed(churchId) {
  const query = (sql, ...params) => Database.queryForChurch(churchId, sql, params);
  await query('UPDATE people_sync_settings SET authority_provider = ? WHERE church_id = ?', provider, churchId);
  await query(`INSERT INTO users (church_id, id, email, role) VALUES
    (?, 8, 'a@example.test', 'admin'), (?, 9, 'b@example.test', 'admin')`, churchId, churchId);
  await query(`INSERT INTO individuals (church_id, id, first_name, last_name, people_type) VALUES
    (?, 1, 'Pat', 'One', NULL), (?, 2, 'Pat', 'Two', 'local_visitor')`, churchId, churchId);
  await replaceDirectory(churchId, [external, { ...external, id: 'p2' }], fetchedAt);
  return query;
}

async function syncFixture(churchId) {
  await upsertConnection({ churchId, provider, authType: 'oauth', credentials: { accessToken: 'offline' } });
  await Database.queryForChurch(churchId, `INSERT INTO people_sync_batches
    (church_id,id,provider,name,source_kind,source_external_id,source_name)
    VALUES (?,1,'planning_center','Morning','planning_center_list','am','Morning')`, [churchId]);
  const adapter = {
    fetchSourceSnapshot: async () => ({ provider, complete: true, fetchedAt,
      source: { kind: 'planning_center_list', externalId: 'am', name: 'Morning' },
      memberExternalIds: ['p1'], people: [external], contextPeople: [], families: [] }),
    fetchLinkedSnapshot: async () => ({ provider, complete: true, fetchedAt, people: [], contextPeople: [], families: [] }),
    isLifecycleEligible: person => person.state === 'active',
  };
  return { getProvider: () => adapter, getUnattendedProviderEnabled: async () => true,
    refreshBackgroundCheckStatuses: async () => ({}), refreshMedicalNoteStatuses: async () => ({}) };
}

test('concurrent admin requests claim one identity once, audit the winner, and stale an open review', async () => {
  await withTestChurchDb(async () => {
    // Use a valid route-level church id inside the same disposable data directory.
    const churchId = 'linkch1';
    await Database.queryForChurch(churchId, "INSERT INTO church_settings (church_id,church_name) VALUES (?, 'Link test')", [churchId]);
    const query = await seed(churchId);
    const deps = await syncFixture(churchId);
    const input = { churchId, provider, batchId: 1, trigger: 'manual' };
    const review = await orchestrator.buildReview(input, deps);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: Number(req.get('x-test-user')), role: req.get('x-test-role'), church_id: churchId };
      Database.setChurchContext(churchId, next);
    });
    app.use('/planning-center', createPlanningCenterPeopleSyncRouter());
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const post = (individualId, userId, role = 'admin') => fetch(`http://127.0.0.1:${server.address().port}/planning-center/links`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId), 'x-test-role': role },
      body: JSON.stringify({ individualId, externalPersonId: 'p1', churchId: 'different', actorUserId: 123 }),
    });
    try {
      assert.equal((await post(1, 8, 'coordinator')).status, 403);
      const responses = await Promise.all([post(1, 8), post(2, 9)]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
      const winner = responses.findIndex(r => r.ok);
      assert.deepEqual(await responses[winner].json(), { linked: true });
      const conflict = await responses[1 - winner].json();
      assert.equal(conflict.code, 'PCO_ALREADY_LINKED');
      assert.equal(conflict.error, `That Planning Center person is already linked to Pat ${['One','Two'][winner]}.`);
      assert.deepEqual(await query('SELECT individual_id, link_source FROM external_person_links WHERE church_id = ?', churchId),
        [{ individual_id: winner + 1, link_source: 'manual' }]);
      assert.deepEqual(await query("SELECT id FROM individuals WHERE church_id = ? AND planning_center_id = 'p1'", churchId),
        [{ id: winner + 1 }]);
      const [audit] = await query("SELECT user_id, entity_id, table_name, record_id, new_values FROM audit_log WHERE church_id = ? AND action = 'LINK_PLANNING_CENTER_PERSON'", churchId);
      assert.equal(audit.user_id, 8 + winner);
      assert.equal(audit.entity_id, winner + 1);
      // Per-person history reads sync audit rows by table_name/record_id.
      assert.equal(audit.table_name, 'individuals');
      assert.equal(audit.record_id, winner + 1);
      assert.deepEqual(JSON.parse(audit.new_values), { externalPersonId: 'p1' });
      await assert.rejects(() => orchestrator.applyReviewed({ ...input, reviewToken: review.reviewToken,
        selections: { decisionContractVersion: 2, identityDecisions: {} } }, deps), { code: 'SYNC_PLAN_STALE', status: 409 });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

test('manual linking checks authority, eligibility and both ends including legacy ids, all in church scope', async () => {
  await withTestChurchDb(async churchId => {
    const query = await seed(churchId);
    const link = (individualId, externalPersonId) => linkPerson(churchId, { individualId, externalPersonId, actorUserId: 8 });
    await query("UPDATE people_sync_settings SET authority_provider = 'elvanto' WHERE church_id = ?", churchId);
    await assert.rejects(() => link(1,'p1'), { code: 'SYNC_AUTHORITY_MISMATCH', status: 409 });
    await query('UPDATE people_sync_settings SET authority_provider = ? WHERE church_id = ?', provider, churchId);
    await query("UPDATE individuals SET planning_center_id = 'p1' WHERE church_id = ? AND id = 1", churchId);
    await assert.rejects(() => link(2,'p1'), { code: 'PCO_ALREADY_LINKED', message: 'That Planning Center person is already linked to Pat One.' });
    await assert.rejects(() => link(1,'p2'), { code: 'PCO_ALREADY_LINKED' });
    await query("INSERT INTO external_person_links (church_id,provider,external_person_id,individual_id,link_source) VALUES (?,?, 'former', 2, 'manual')", churchId, provider);
    await assert.rejects(() => link(2,'p2'), { code: 'PCO_ALREADY_LINKED' });
    await query('UPDATE individuals SET is_active = 0 WHERE church_id = ? AND id = 2', churchId);
    await assert.rejects(() => link(2,'p2'), { status: 404 });
    await query("INSERT INTO individuals (church_id,id,first_name,last_name,planning_center_id) VALUES ('other',3,'Foreign','Owner','p2')");
    await assert.rejects(() => link(3,'p2'), { status: 404 });
    await query("INSERT INTO planning_center_directory (church_id,external_person_id,fetched_at) VALUES ('other','foreign',?)", fetchedAt);
    await query('UPDATE individuals SET planning_center_id = NULL WHERE church_id = ? AND id = 1', churchId);
    await assert.rejects(() => link(1,'foreign'), { status: 404 });
    assert.deepEqual(await link(1,'p2'), { linked: true });
    assert.deepEqual(await query("SELECT entity_id FROM audit_log WHERE church_id = ? AND action = 'LINK_PLANNING_CENTER_PERSON'", churchId), [{ entity_id: 1 }]);
  });
});

test('a manually linked visitor keeps their attendance and becomes regular on the next on-list sync', async () => {
  await withTestChurchDb(async churchId => {
    const query = await seed(churchId);
    const deps = await syncFixture(churchId);
    await query('UPDATE people_sync_settings SET elvanto_align_people_type = 0 WHERE church_id = ?', churchId);
    await query("INSERT INTO gathering_types (church_id,id,name) VALUES (?,1,'Service')", churchId);
    await query("INSERT INTO attendance_sessions (church_id,id,gathering_type_id,session_date,created_by) VALUES (?,1,1,'2026-11-29',8)", churchId);
    await query('INSERT INTO attendance_records (church_id,session_id,individual_id,present) VALUES (?,1,2,1)', churchId);
    await linkPerson(churchId, { individualId: 2, externalPersonId: 'p1', actorUserId: 9 });
    const person = async () => (await query('SELECT people_type FROM individuals WHERE church_id = ? AND id = 2', churchId))[0].people_type;
    assert.equal(await person(), 'local_visitor');
    const result = await orchestrator.runUnattended({ churchId, provider, batchId: 1 }, deps);
    assert.equal(result.counts.promoteToRegular, 1);
    assert.equal(await person(), 'regular');
    assert.deepEqual(await query('SELECT session_id, individual_id, present FROM attendance_records WHERE church_id = ?', churchId),
      [{ session_id: 1, individual_id: 2, present: 1 }]);
  });
});
