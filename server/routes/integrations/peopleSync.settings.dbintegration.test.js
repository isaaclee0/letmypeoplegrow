'use strict';

// GET /people-sync/settings's data against a real throwaway church database, so the
// fields the Planning Center setup banner reads (authoritativeRulesConfirmed
// and unlinkedActiveRegulars) come from the production queries.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const { defaultDeps } = require('./peopleSync');
const { confirmAuthoritativeRules } = require('../../services/peopleSync/authority');

// The route returns deps.getSettings(church_id) unchanged (peopleSync.test.js
// covers the route wiring with injected deps). The throwaway church ids the
// DB harness generates don't pass ensureChurchIsolation's id format check,
// so this calls the production getSettings directly.
async function getSettings(churchId) {
  return defaultDeps.getSettings(churchId);
}

async function seedPeople(churchId) {
  await Database.query("INSERT INTO families(id,church_id,family_name) VALUES(10,?,'Household')", [churchId]);
  const people = [
    [1, 'Una', 'Unlinked', 'regular', 1],
    [2, 'Lia', 'Linked', 'regular', 1],
    [3, 'Pat', 'Legacy', 'regular', 1],
    [4, 'Vic', 'Visitor', 'local_visitor', 1],
    [5, 'Ari', 'Archived', 'regular', 0],
    [6, 'Ned', 'Unlinked', null, 1],
  ];
  for (const [id, first, last, type, active] of people) {
    await Database.query(
      'INSERT INTO individuals(id,church_id,first_name,last_name,family_id,people_type,is_active) VALUES(?,?,?,?,10,?,?)',
      [id, churchId, first, last, type, active],
    );
  }
  await Database.query(
    "INSERT INTO external_person_links(church_id,provider,external_person_id,individual_id,link_source) VALUES(?,'planning_center','pco-2',2,'manual')",
    [churchId],
  );
  // A legacy planning_center_id with no link row still counts as linked.
  await Database.query("UPDATE individuals SET planning_center_id = 'pco-3' WHERE church_id = ? AND id = 3", [churchId]);
}

test('GET /settings reports authoritativeRulesConfirmed from the people sync policy', async () => {
  await withTestChurchDb(async (churchId) => {
    assert.equal((await getSettings(churchId)).authoritativeRulesConfirmed, false);

    await confirmAuthoritativeRules(churchId);
    assert.equal((await getSettings(churchId)).authoritativeRulesConfirmed, true);
  });
});

test('GET /settings counts active regulars not linked to the active people source', async () => {
  await withTestChurchDb(async (churchId) => {
    await seedPeople(churchId);
    assert.equal((await getSettings(churchId)).unlinkedActiveRegulars, null);

    await Database.query("UPDATE people_sync_settings SET authority_provider = 'planning_center' WHERE church_id = ?", [churchId]);
    const planningCenter = await getSettings(churchId);
    assert.equal(planningCenter.authorityProvider, 'planning_center');
    // Una and Ned: Lia has a link row, Pat a legacy id, Vic is a visitor, Ari is archived.
    assert.equal(planningCenter.unlinkedActiveRegulars, 2);

    await Database.query("UPDATE people_sync_settings SET authority_provider = 'elvanto' WHERE church_id = ?", [churchId]);
    assert.equal((await getSettings(churchId)).unlinkedActiveRegulars, 3);
  });
});
