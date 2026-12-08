'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyUnlinkedRegulars, linkedOffListRegulars, pendingSuggestionsByIndividual } = require('./notFoundRegulars');

function fixture() {
  return {
    individuals: [
      { id: 11, firstName: 'Ada', lastName: 'Reed', peopleType: 'regular', isActive: true, planningCenterId: null },
    ],
    personLinks: [],
    directorySnapshot: {
      complete: true,
      people: [{ id: 'pco-ada', firstName: 'Ada', lastName: 'Reed', state: 'active' }],
    },
    memberExternalIds: new Set(['someone-else']),
    pendingIndividualIds: new Set(),
  };
}

test('classifies an unlinked regular with a unique off-list directory match as in_pco_off_list', () => {
  const input = fixture();
  input.individuals[0].firstName = '  ÁDA ';
  const original = structuredClone({ ...input, memberExternalIds: [...input.memberExternalIds], pendingIndividualIds: [] });
  assert.deepEqual(classifyUnlinkedRegulars(input), [{
    id: 'unmatchedLocalRegulars:11', individualId: 11, group: 'in_pco_off_list', externalPersonId: 'pco-ada',
  }]);
  assert.deepEqual({ ...input, memberExternalIds: [...input.memberExternalIds], pendingIndividualIds: [] }, original);
});

test('classifies no match or a duplicate-name match as not_in_pco', () => {
  const input = fixture();
  input.individuals.push(
    { id: 3, firstName: 'Nobody', lastName: 'Known', peopleType: 'regular', isActive: 1, planningCenterId: null },
    { id: 7, firstName: 'Sam', lastName: 'Twin', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 8, firstName: 'Lou', lastName: 'Member', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 9, firstName: 'Ina', lastName: 'Active', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 10, firstName: 'Tess', lastName: 'Taken', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 12, firstName: '', lastName: 'Reed', peopleType: 'regular', isActive: true, planningCenterId: null },
  );
  input.directorySnapshot.people.push(
    { id: 'pco-sam-1', firstName: 'Sam', lastName: 'Twin', state: 'active' },
    { id: 'pco-sam-2', firstName: 'Sam', lastName: 'Twin', state: 'active' },
    // On an enabled list: matching would link them, so the step must not call them off-list.
    { id: 'pco-lou', firstName: 'Lou', lastName: 'Member', state: 'active' },
    { id: 'pco-ina', firstName: 'Ina', lastName: 'Active', status: 'inactive' },
    // Already linked to someone else.
    { id: 'pco-tess', firstName: 'Tess', lastName: 'Taken', state: 'active' },
  );
  input.memberExternalIds = new Set(['pco-lou']);
  input.personLinks = [{ provider: 'planning_center', externalPersonId: 'pco-tess', individualId: 99 }];
  const rows = classifyUnlinkedRegulars(input);
  assert.deepEqual(rows.map((row) => row.individualId), [3, 7, 8, 9, 10, 11, 12]);
  const byId = new Map(rows.map((row) => [row.individualId, row]));
  for (const id of [3, 7, 8, 9, 10, 12]) {
    assert.deepEqual(byId.get(id), { id: `unmatchedLocalRegulars:${id}`, individualId: id, group: 'not_in_pco', externalPersonId: null });
  }
  assert.equal(byId.get(11).group, 'in_pco_off_list');
});

test('a compatibility planning_center_id on another person also counts as linked', () => {
  const input = fixture();
  input.individuals.push({ id: 50, firstName: 'Old', lastName: 'Record', peopleType: 'local_visitor', isActive: false, planningCenterId: 'pco-ada' });
  assert.equal(classifyUnlinkedRegulars(input).find((row) => row.individualId === 11).group, 'not_in_pco');
});

test('two unlinked local namesakes are both not_in_pco, never two off-list rows for one PCO person', () => {
  const input = fixture();
  input.individuals.push({ id: 12, firstName: 'Ada', lastName: 'Reed', peopleType: 'regular', isActive: true, planningCenterId: null });
  assert.deepEqual(classifyUnlinkedRegulars(input), [
    { id: 'unmatchedLocalRegulars:11', individualId: 11, group: 'not_in_pco', externalPersonId: null },
    { id: 'unmatchedLocalRegulars:12', individualId: 12, group: 'not_in_pco', externalPersonId: null },
  ]);
});

for (const namesake of [
  { label: 'an inactive', peopleType: 'regular', isActive: false },
  { label: 'a visitor', peopleType: 'local_visitor', isActive: true },
]) {
  test(`${namesake.label} local namesake keeps the off-list match ambiguous`, () => {
    const input = fixture();
    input.individuals.push({ id: 30, firstName: 'Ada', lastName: 'Reed', peopleType: namesake.peopleType, isActive: namesake.isActive, planningCenterId: null });
    assert.deepEqual(classifyUnlinkedRegulars(input), [
      { id: 'unmatchedLocalRegulars:11', individualId: 11, group: 'not_in_pco', externalPersonId: null },
    ]);
  });
}

test('a recorded "not this person" exclusion makes the person not_in_pco', () => {
  const input = fixture();
  input.matchReviewState = { exclusions: [{ externalPersonId: 'pco-ada', individualId: 11 }], holds: [] };
  assert.equal(classifyUnlinkedRegulars(input)[0].group, 'not_in_pco');
  // An exclusion for a different local person does not affect this one.
  input.matchReviewState = { exclusions: [{ externalPersonId: 'pco-ada', individualId: 99 }], holds: [] };
  assert.equal(classifyUnlinkedRegulars(input)[0].group, 'in_pco_off_list');
});

test('a held PCO identity makes the person not_in_pco', () => {
  const input = fixture();
  input.matchReviewState = { exclusions: [], holds: [{ externalPersonId: 'pco-ada' }] };
  assert.deepEqual(classifyUnlinkedRegulars(input), [
    { id: 'unmatchedLocalRegulars:11', individualId: 11, group: 'not_in_pco', externalPersonId: null },
  ]);
});

test('ignores visitors even when their name matches an off-list PCO person', () => {
  const input = fixture();
  input.individuals = [
    { id: 11, firstName: 'Ada', lastName: 'Reed', peopleType: 'local_visitor', isActive: true, planningCenterId: null },
    { id: 12, firstName: 'Ada', lastName: 'Reed', peopleType: 'traveller_visitor', isActive: true, planningCenterId: null },
  ];
  assert.deepEqual(classifyUnlinkedRegulars(input), []);
});

test('ignores linked, inactive, and pending-suggestion people', () => {
  const input = fixture();
  input.individuals = [
    { id: 1, firstName: 'Linked', lastName: 'Durable', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 2, firstName: 'Linked', lastName: 'Compat', peopleType: 'regular', isActive: true, planningCenterId: 'pco-compat' },
    { id: 3, firstName: 'Gone', lastName: 'Away', peopleType: 'regular', isActive: false, planningCenterId: null },
    { id: 4, firstName: 'Pending', lastName: 'Match', peopleType: 'regular', isActive: true, planningCenterId: null },
    { id: 5, firstName: 'Elvanto', lastName: 'Only', peopleType: 'regular', isActive: true, planningCenterId: null },
  ];
  input.personLinks = [
    { externalPersonId: 'pco-durable', individualId: 1 },
    // Another provider's link never counts as a Planning Center link.
    { provider: 'elvanto', externalPersonId: 'elv-5', individualId: 5 },
  ];
  input.pendingIndividualIds = new Set([4]);
  assert.deepEqual(classifyUnlinkedRegulars(input), [
    { id: 'unmatchedLocalRegulars:5', individualId: 5, group: 'not_in_pco', externalPersonId: null },
  ]);
});

test('without a complete directory every unlinked regular is not_in_pco', () => {
  const input = fixture();
  input.directorySnapshot = { complete: false, people: input.directorySnapshot.people };
  assert.equal(classifyUnlinkedRegulars(input)[0].group, 'not_in_pco');
  assert.equal(classifyUnlinkedRegulars({ ...input, directorySnapshot: null })[0].group, 'not_in_pco');
});

test('pending suggestions cover every identity suggestion, ambiguous candidate, and visitor match', () => {
  const plan = {
    linkPeople: [
      { externalPersonId: 'a', individualId: 1, reason: 'matches', reviewRequired: false },
      { externalPersonId: 'b', individualId: 2, reason: 'visitorMatches', reviewRequired: true },
    ],
    ambiguousPeople: [
      { externalPersonId: 'c', candidateIndividualIds: [3, 4] },
      { externalPersonId: 'd', candidateIndividualIds: [], staleLinkedIndividualIds: [5] },
    ],
  };
  assert.deepEqual([...pendingSuggestionsByIndividual(plan).keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.deepEqual([...pendingSuggestionsByIndividual({})], []);
});

test('previews only active linked regulars who are active in Planning Center and on no list', () => {
  const local = (id, extra = {}) => ({ id, firstName: 'P', lastName: String(id), peopleType: 'regular', isActive: true, planningCenterId: `p${id}`, ...extra });
  const individuals = [
    local(1), // previewed
    local(2), // on a list
    local(3, { peopleType: 'local_visitor' }), // visitors are never archived
    local(4, { isActive: false }),
    local(5), // inactive in Planning Center: archived by its own state rule
    local(6), // already archived by this plan
  ];
  const personLinks = individuals.map(({ id }) => ({ externalPersonId: `p${id}`, individualId: id }));
  const directorySnapshot = { complete: true, people: individuals.map(({ id }) => ({ id: `p${id}`, state: id === 5 ? 'archived' : 'active' })) };
  assert.deepEqual(linkedOffListRegulars({
    churchId: 'c1', individuals, personLinks, directorySnapshot, memberExternalIds: new Set(['p2']), excludedIndividualIds: new Set([6]),
  }), [{ individualId: 1, externalPersonId: 'p1' }]);
});
