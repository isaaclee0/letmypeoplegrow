'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../../config/database');
const { withTestChurchDb } = require('../../test-helpers/testChurchDb');
const connectionStore = require('./connectionStore');
const batchRepository = require('./batchRepository');
const runRepository = require('./runRepository');
const authority = require('./authority');
const { digestSourceIdentity } = require('./sourceModel');
const orchestrator = require('./orchestrator');
process.env.SYNC_REVIEW_SECRET ||= 'not-found-regulars-test-secret';
process.env.INTEGRATION_CREDENTIALS_KEY ||= Buffer.alloc(32, 5).toString('base64');

const pcoPerson = (id, firstName, lastName) => ({
  id, firstName, lastName, state: 'active', familyId: `${id}-home`, householdIds: [`${id}-home`], child: false,
});

// Local people:
//   1 Nora  regular, in the PCO directory, on no list       -> in_pco_off_list
//   2 Gus   regular, not in PCO at all                      -> not_in_pco
//   3 Vera  local visitor named like an off-list PCO person -> ignored
//   4 Mia   regular, unlinked, named like a list member     -> pending suggestion, ignored
//   5 Lee   regular, already linked, on no list             -> linked, ignored
async function fixture(churchId, { authorityProvider = 'planning_center', draftOnly = false, withMia = true } = {}) {
  await connectionStore.upsertConnection({ churchId, provider: 'planning_center', authType: 'oauth', credentials: { accessToken: 'offline' }, connectedBy: null, metadata: {} });
  await Database.query('UPDATE people_sync_settings SET authority_provider = ? WHERE church_id = ?', [authorityProvider, churchId]);
  await Database.query("INSERT INTO families(id,church_id,family_name) VALUES(10,?,'Local Household')", [churchId]);
  const locals = [[1, 'Nora', 'Example', 'regular'], [2, 'Gus', 'Gone', 'regular'], [3, 'Vera', 'Visitor', 'local_visitor'], [5, 'Lee', 'Linked', 'regular']];
  if (withMia) locals.push([4, 'Mia', 'Member', 'regular']);
  for (const [id, first, last, type] of locals) {
    await Database.query('INSERT INTO individuals(id,church_id,first_name,last_name,family_id,people_type) VALUES(?,?,?,?,10,?)', [id, churchId, first, last, type]);
  }
  await Database.query("INSERT INTO external_person_links(church_id,provider,external_person_id,individual_id,link_source) VALUES(?,'planning_center','lee',5,'manual')", [churchId]);
  await Database.query("UPDATE individuals SET planning_center_id='lee' WHERE church_id = ? AND id=5", [churchId]);

  const sources = ['morning', 'evening'].map((id) => ({ kind: 'planning_center_list', externalId: id, name: id }));
  for (const source of sources) {
    const draft = await batchRepository.createBatch({ churchId, provider: 'planning_center', name: source.name, initialDraftSource: source });
    if (!draftOnly) {
      await batchRepository.promoteSourceDraftWithConnection(Database.getChurchDb(churchId), {
        churchId, provider: 'planning_center', batchId: draft.id,
        expectedBaseRevision: draft.draftSourceBaseRevision, expectedDraftDigest: digestSourceIdentity(draft.draftSource),
      });
    }
  }
  const people = [pcoPerson('nora', 'Nora', 'Example'), pcoPerson('vera', 'Vera', 'Visitor'), pcoPerson('lee', 'Lee', 'Linked'), pcoPerson('mia', 'Mia', 'Member')];
  const families = people.map((person) => ({ id: person.familyId, name: `${person.lastName} Household`, memberExternalIds: [person.id] }));
  const directory = {
    provider: 'planning_center', source: { kind: 'all', externalId: 'all', name: 'Everyone' }, complete: true, fetchedAt: '2026-12-01T01:00:00Z',
    people, memberExternalIds: people.map((person) => person.id), contextPeople: [], families,
  };
  const mia = people.find((person) => person.id === 'mia');
  const snapshots = sources.map((source) => ({
    provider: 'planning_center', source, complete: true, fetchedAt: '2026-12-01T01:00:00Z',
    people: source.externalId === 'morning' ? [mia] : [], memberExternalIds: source.externalId === 'morning' ? ['mia'] : [],
    contextPeople: [], families: source.externalId === 'morning' ? families.filter((family) => family.id === 'mia-home') : [],
  }));
  const deps = {
    getProvider: () => ({
      fetchSourceSnapshot: async ({ sourceExternalId }) => structuredClone(snapshots.find((s) => s.source.externalId === sourceExternalId)),
      fetchReconciliationSnapshot: async () => structuredClone(directory),
      isLifecycleEligible: (p) => p.state === 'active',
    }),
    refreshBackgroundCheckStatuses: async () => ({}),
    refreshMedicalNoteStatuses: async () => ({}),
  };
  return { deps, directory };
}

const notFoundRow = (individualId) => ({ id: `unmatchedLocalRegulars:${individualId}`, individualId, group: 'not_in_pco', externalPersonId: null });
const offListRow = (individualId, externalPersonId) => ({ id: `unmatchedLocalRegulars:${individualId}`, individualId, group: 'in_pco_off_list', externalPersonId });
const deferAll = (review) => ({
  decisionContractVersion: 2,
  identityDecisions: Object.fromEntries(Object.keys(review.plan.reviewContext.identities).map((id) => [id, { outcome: 'defer' }])),
});

test('turn-on reads the full directory and classifies every unlinked active regular', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none' });
  const review = await orchestrator.previewAuthoritySwitch({ churchId, provider: 'planning_center' }, deps);

  assert.deepEqual(review.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  const pending = new Set([
    ...review.plan.linkPeople.map((action) => action.individualId),
    ...review.plan.ambiguousPeople.flatMap((action) => action.candidateIndividualIds),
  ]);
  assert.ok(pending.has(4), 'Mia is left to her own identity suggestion');
  // The not-found step replaces outside-list archive proposals on turn-on.
  assert.deepEqual(review.plan.archive.filter((action) => action.reason === 'outside_all_sync_sources'), []);
  assert.equal(review.summary.unmatchedLocalRegulars, 2);
  assert.ok(Object.hasOwn(review.plan.people.external, 'nora'), 'the off-list PCO person is in the review directory');
  const [run] = await runRepository.listRecentRuns(churchId, 'planning_center');
  assert.equal(run.status, 'review_required');
  assert.equal(run.counts.unmatchedLocalRegulars, 2);
}));

test('a turn-on review carrying not-found rows still verifies and applies against a fresh plan', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none', withMia: false });
  const review = await orchestrator.previewAuthoritySwitch({ churchId, provider: 'planning_center' }, deps);
  assert.equal(review.plan.unmatchedLocalRegulars.length, 2);
  const applied = await orchestrator.applyReviewed({
    churchId, provider: 'planning_center', batchId: null, reviewToken: review.reviewToken,
    operationKind: 'authority_switch', selections: deferAll(review),
  }, deps);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await authority.getAuthority(churchId), { active: 'planning_center', pending: null });
}));

test('draft-only lists at authority_switch still classify an off-list directory match as in_pco_off_list', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none', draftOnly: true });
  let directoryReads = 0;
  const provider = deps.getProvider();
  const counted = { ...deps, getProvider: () => ({ ...provider, fetchReconciliationSnapshot: async (args) => { directoryReads += 1; return provider.fetchReconciliationSnapshot(args); } }) };
  const review = await orchestrator.previewAuthoritySwitch({ churchId, provider: 'planning_center' }, counted);
  assert.equal(directoryReads, 1);
  // Mia is a member of the draft list, so she is a pending suggestion, not off-list.
  assert.deepEqual(review.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  // Outside-list archive proposals stay gated on fully active lists.
  assert.deepEqual(review.plan.archive.filter((action) => action.reason === 'outside_all_sync_sources'), []);
  // The read also refreshes the stored directory used by the person picker.
  const stored = await Database.query('SELECT external_person_id FROM planning_center_directory WHERE church_id = ? ORDER BY external_person_id', [churchId]);
  assert.deepEqual(stored.map((row) => row.external_person_id), ['lee', 'mia', 'nora', 'vera']);
  // The same draft promotion and directory read reproduce the signed plan at apply.
  const applied = await orchestrator.applyReviewed({
    churchId, provider: 'planning_center', batchId: null, reviewToken: review.reviewToken,
    operationKind: 'authority_switch', selections: deferAll(review),
  }, counted);
  assert.equal(applied.status, 'applied');
  assert.equal(directoryReads, 2);
}));

test('a draft-only manual review still skips the directory read', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { draftOnly: true });
  let directoryReads = 0;
  const provider = deps.getProvider();
  const counted = { ...deps, getProvider: () => ({ ...provider, fetchReconciliationSnapshot: async (args) => { directoryReads += 1; return provider.fetchReconciliationSnapshot(args); } }) };
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'manual' }, counted);
  assert.equal(directoryReads, 0);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, []);
}));

test('setup review classifies unlinked regulars and keeps linked outside-list archive proposals', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId);
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  const outside = review.plan.archive.filter((action) => action.reason === 'outside_all_sync_sources');
  assert.deepEqual(outside.map((action) => [action.individualId, action.linkRequired]), [[5, false]]);
  const [run] = await runRepository.listRecentRuns(churchId, 'planning_center');
  assert.equal(run.trigger, 'setup_review');
  assert.equal(run.status, 'review_required');
}));

test('an ordinary manual review leaves the not-found bucket empty and keeps the compound archive proposal', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId);
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'manual' }, deps);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, []);
  const outside = review.plan.archive.filter((action) => action.reason === 'outside_all_sync_sources');
  assert.deepEqual(outside.map((action) => [action.individualId, action.linkRequired]).sort(), [[1, true], [5, false]]);
}));

test('a stored "not this person" exclusion keeps a turn-on row out of the off-list group', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none' });
  await Database.query("INSERT INTO people_sync_match_exclusions(church_id,provider,external_person_id,individual_id) VALUES(?,'planning_center','nora',1)", [churchId]);
  const review = await orchestrator.previewAuthoritySwitch({ churchId, provider: 'planning_center' }, deps);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, [notFoundRow(1), notFoundRow(2)]);
}));
