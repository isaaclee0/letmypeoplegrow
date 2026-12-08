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
const decideAll = (review, notFoundDecisions) => ({ ...deferAll(review), notFoundDecisions });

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
  // Lee is linked but on no list: the first sync archives him, so the review
  // shows him read-only rather than as a decision.
  assert.deepEqual(review.plan.linkedOffListPreview, [{ individualId: 5, externalPersonId: 'lee' }]);
  assert.equal(review.plan.people.local['5'].firstName, 'Lee');
  assert.equal(review.plan.people.external.lee.lastName, 'Linked');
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
    operationKind: 'authority_switch', selections: decideAll(review, { 1: { action: 'archive' }, 2: { action: 'keep_visitor' } }),
  }, deps);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await authority.getAuthority(churchId), { active: 'planning_center', pending: null });
  // The read-only preview is not an action: the turn-on leaves Lee active.
  assert.deepEqual(await person(churchId, 5), { isActive: true, peopleType: 'regular', planningCenterId: 'lee' });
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
    operationKind: 'authority_switch', selections: {
      ...decideAll(review, { 1: { action: 'archive' }, 2: { action: 'archive' } }),
      identityDecisions: { ...deferAll(review).identityDecisions, mia: { outcome: 'link', individualId: 4 } },
    },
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

test('setup review classifies unlinked regulars and shows linked off-list regulars read-only', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId);
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  // Lists are the only way to stay a regular, so a linked off-list regular is
  // not a decision here: the first sync after setup archives him.
  assert.deepEqual(review.plan.archive.filter((action) => action.reason === 'outside_all_sync_sources'), []);
  assert.deepEqual(review.plan.linkedOffListPreview, [{ individualId: 5, externalPersonId: 'lee' }]);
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

// ─── Task 7: not-found decisions ────────────────────────────────────────────

function addDirectoryPerson(directory, id, firstName, lastName) {
  const person = pcoPerson(id, firstName, lastName);
  directory.people.push(person);
  directory.memberExternalIds.push(id);
  directory.families.push({ id: person.familyId, name: `${lastName} Household`, memberExternalIds: [id] });
}

async function marker(churchId) {
  return (await authority.getPeopleSyncPolicy(churchId)).authoritativeRulesConfirmed;
}

async function person(churchId, id) {
  const [row] = await Database.query(
    'SELECT is_active, people_type, planning_center_id FROM individuals WHERE church_id = ? AND id = ?', [churchId, id]
  );
  return { isActive: !!row.is_active, peopleType: row.people_type, planningCenterId: row.planning_center_id };
}

async function linkOf(churchId, externalPersonId) {
  const rows = await Database.query(
    "SELECT individual_id, link_source FROM external_person_links WHERE church_id = ? AND provider = 'planning_center' AND external_person_id = ?",
    [churchId, externalPersonId]
  );
  return rows.map((row) => [Number(row.individual_id), row.link_source]);
}

const setupApply = (churchId, review, selections, extra = {}) => ({
  churchId, provider: 'planning_center', batchId: null, reviewToken: review.reviewToken,
  operationKind: 'people_sync', reviewTrigger: 'setup_review', selections, ...extra,
});

for (const trigger of ['authority_switch', 'setup_review']) {
  test(`${trigger} requires a decision for a regular whose suggested match is deferred`, async () => withTestChurchDb(async (churchId) => {
    const switching = trigger === 'authority_switch';
    const { deps } = await fixture(churchId, { authorityProvider: switching ? 'none' : 'planning_center' });
    const input = { churchId, provider: 'planning_center', batchId: null };
    const review = switching ? await orchestrator.previewAuthoritySwitch(input, deps)
      : await orchestrator.buildReview({ ...input, trigger }, deps);
    assert.deepEqual(review.plan.conditionalNotFoundRegulars, [{ ...notFoundRow(4), pendingExternalIds: ['mia'] }]);
    const selections = decideAll(review, { 1: { action: 'archive' }, 2: { action: 'keep_visitor' } });
    const request = switching ? { ...input, selections, operationKind: 'authority_switch', reviewToken: review.reviewToken }
      : setupApply(churchId, review, selections);
    await assert.rejects(orchestrator.applyReviewed(request, deps), error => error.code === 'SYNC_NOT_FOUND_UNDECIDED');
    assert.equal(await marker(churchId), false);
    selections.notFoundDecisions[4] = { action: 'keep_visitor' };
    assert.equal((await orchestrator.applyReviewed(request, deps)).status, 'applied');
    assert.equal((await person(churchId, 4)).peopleType, 'local_visitor');
    assert.equal(await marker(churchId), true);
  }));
}

test('setup classifies SQL NULL regulars and confirms their archive and link decisions', async () => withTestChurchDb(async (churchId) => {
  const { deps, directory } = await fixture(churchId, { withMia: false });
  addDirectoryPerson(directory, 'gustav', 'Gustav', 'Gone');
  await Database.query('UPDATE individuals SET people_type = NULL WHERE church_id = ? AND id IN (1,2)', [churchId]);
  assert.equal(await marker(churchId), false);
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  assert.deepEqual(review.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  const selections = decideAll(review, { 1: { action: 'archive' }, 2: { action: 'link', externalPersonId: 'gustav' } });

  // A setup-review token only verifies against a plan rebuilt with the setup trigger.
  await assert.rejects(
    orchestrator.applyReviewed({ ...setupApply(churchId, review, selections), reviewTrigger: undefined }, deps),
    (error) => error.code === 'SYNC_PLAN_STALE'
  );

  const applied = await orchestrator.applyReviewed(setupApply(churchId, review, selections), deps);
  assert.equal(applied.status, 'applied');
  assert.equal(await marker(churchId), true);
  assert.deepEqual(await person(churchId, 1), { isActive: false, peopleType: null, planningCenterId: null });
  assert.deepEqual(await person(churchId, 2), { isActive: true, peopleType: null, planningCenterId: 'gustav' });
  assert.deepEqual(await linkOf(churchId, 'gustav'), [[2, 'manual']]);
  const [run] = await runRepository.listRecentRuns(churchId, 'planning_center');
  assert.equal(run.trigger, 'setup_review');
  assert.equal(run.status, 'applied');
  assert.equal(run.counts.unmatchedLocalRegulars, 0);
  const reviewedLists = await batchRepository.listBatches(churchId, 'planning_center');
  for (const batch of reviewedLists) {
    const summary = JSON.parse(batch.lastSyncResult);
    assert.equal(summary.status, 'applied');
    assert.equal(summary.counts.archive, 1);
    assert.equal(summary.counts.reactivate, 0);
  }
}));

test('setup review keep-as-visitor converts the regular and an empty not-found list still confirms', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { withMia: false });
  const first = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  await orchestrator.applyReviewed(setupApply(churchId, first,
    decideAll(first, { 1: { action: 'keep_visitor' }, 2: { action: 'keep_visitor' } })), deps);
  assert.deepEqual(await person(churchId, 1), { isActive: true, peopleType: 'local_visitor', planningCenterId: null });
  assert.deepEqual(await person(churchId, 2), { isActive: true, peopleType: 'local_visitor', planningCenterId: null });
  assert.equal(await marker(churchId), true);

  // The one-click case: nothing left to decide, the apply still confirms.
  await authority.clearAuthoritativeRules(churchId);
  const second = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  assert.deepEqual(second.plan.unmatchedLocalRegulars, []);
  const applied = await orchestrator.applyReviewed(setupApply(churchId, second, deferAll(second)), deps);
  assert.equal(applied.status, 'applied');
  assert.equal(await marker(churchId), true);
}));

test('stale review is rejected when a target was linked after the plan was signed', async () => withTestChurchDb(async (churchId) => {
  const { deps, directory } = await fixture(churchId, { withMia: false });
  addDirectoryPerson(directory, 'gustav', 'Gustav', 'Gone');
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  // Someone links the chosen PCO person to another local person after signing.
  await Database.query("INSERT INTO external_person_links(church_id,provider,external_person_id,individual_id,link_source) VALUES(?,'planning_center','gustav',3,'manual')", [churchId]);
  await assert.rejects(
    orchestrator.applyReviewed(setupApply(churchId, review,
      decideAll(review, { 1: { action: 'archive' }, 2: { action: 'link', externalPersonId: 'gustav' } })), deps),
    (error) => error.code === 'SYNC_PLAN_STALE' && error.status === 409
  );
  assert.equal(await marker(churchId), false);
  assert.deepEqual(await person(churchId, 1), { isActive: true, peopleType: 'regular', planningCenterId: null });
  assert.deepEqual(await linkOf(churchId, 'gustav'), [[3, 'manual']]);
}));

test('a manual identity link resolves an unmatched regular in the completed setup history', async () => withTestChurchDb(async churchId => {
  const { deps } = await fixture(churchId, { withMia: false });
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  const choices = decideAll(review, { 1: { action: 'archive' } });
  choices.identityDecisions.mia = { outcome: 'link', individualId: 2 };
  await orchestrator.applyReviewed(setupApply(churchId, review, choices), deps);
  const [run] = await runRepository.listRecentRuns(churchId, 'planning_center');
  assert.equal(run.counts.unmatchedLocalRegulars, 0);
  assert.equal((await person(churchId, 2)).planningCenterId, 'mia');
}));

test('turn-on rejects undecided rows, then applies the decisions and confirms the rules in the same apply', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none', withMia: false });
  const review = await orchestrator.previewAuthoritySwitch({ churchId, provider: 'planning_center' }, deps);
  const input = (selections) => ({
    churchId, provider: 'planning_center', batchId: null, reviewToken: review.reviewToken, operationKind: 'authority_switch', selections,
  });
  await assert.rejects(
    orchestrator.applyReviewed(input(decideAll(review, { 1: { action: 'archive' } })), deps),
    (error) => error.code === 'SYNC_NOT_FOUND_UNDECIDED' && error.status === 400 && /needs a decision/.test(error.message)
  );
  await assert.rejects(
    orchestrator.applyReviewed(input(decideAll(review, { 1: { action: 'link', externalPersonId: 'nora' }, 2: { action: 'archive' } })), deps),
    (error) => error.code === 'SYNC_SELECTIONS_INVALID' && /add them to a list/.test(error.message)
  );
  // The old archive selection cannot stand in for a not-found decision.
  await assert.rejects(
    orchestrator.applyReviewed(input({ ...decideAll(review, { 1: { action: 'archive' }, 2: { action: 'archive' } }), acceptArchiveIndividualIds: [2] }), deps),
    (error) => error.code === 'SYNC_SELECTIONS_INVALID' && /notFoundDecisions/.test(error.message)
  );
  assert.deepEqual(await authority.getAuthority(churchId), { active: 'none', pending: 'planning_center' });
  assert.equal(await marker(churchId), false);

  const applied = await orchestrator.applyReviewed(input(decideAll(review, { 1: { action: 'keep_visitor' }, 2: { action: 'archive' } })), deps);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await authority.getAuthority(churchId), { active: 'planning_center', pending: null });
  assert.equal(await marker(churchId), true);
  assert.deepEqual(await person(churchId, 1), { isActive: true, peopleType: 'local_visitor', planningCenterId: null });
  assert.deepEqual(await person(churchId, 2), { isActive: false, peopleType: 'regular', planningCenterId: null });
}));

test('a setup review correction preview rebuilds with the setup trigger and its token applies', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { withMia: false });
  const review = await orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps);
  const preview = await orchestrator.previewLinkCorrections({
    churchId, provider: 'planning_center', batchId: null, baseReviewToken: review.reviewToken, linkCorrections: {}, trigger: 'setup_review',
  }, deps);
  assert.deepEqual(preview.plan.unmatchedLocalRegulars, [offListRow(1, 'nora'), notFoundRow(2)]);
  const applied = await orchestrator.applyReviewed(setupApply(churchId, preview,
    { ...decideAll(preview, { 1: { action: 'archive' }, 2: { action: 'archive' } }), linkCorrections: {} }), deps);
  assert.equal(applied.status, 'applied');
  assert.equal(await marker(churchId), true);
}));

test('a setup review needs the whole-integration scope and Planning Center as the active people source', async () => withTestChurchDb(async (churchId) => {
  const { deps } = await fixture(churchId, { authorityProvider: 'none' });
  await assert.rejects(
    orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: null, trigger: 'setup_review' }, deps),
    (error) => error.code === 'SYNC_AUTHORITY_MISMATCH' && error.status === 409
  );
  await Database.query("UPDATE people_sync_settings SET authority_provider = 'planning_center' WHERE church_id = ?", [churchId]);
  const [batch] = await batchRepository.listBatches(churchId, 'planning_center');
  await assert.rejects(
    orchestrator.buildReview({ churchId, provider: 'planning_center', batchId: batch.id, trigger: 'setup_review' }, deps),
    (error) => error.code === 'SYNC_SETUP_REVIEW_SCOPE' && error.status === 400
  );
  await assert.rejects(
    orchestrator.applyReviewed({
      churchId, provider: 'planning_center', batchId: batch.id, reviewToken: 'x.y', reviewTrigger: 'setup_review', selections: {},
    }, deps),
    (error) => error.code === 'SYNC_SETUP_REVIEW_SCOPE'
  );
  const runs = await runRepository.listRecentRuns(churchId, 'planning_center');
  assert.deepEqual(runs, [], 'a rejected setup review never starts a run');
}));
