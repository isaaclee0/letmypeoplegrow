'use strict';

// Classifies the active local regulars that have no Planning Center link, for
// the required "Not found in Planning Center" step of the turn-on review and
// the standalone setup review. Pure: it reads the plan inputs and never
// mutates them.
//
// - in_pco_off_list: the unique exact-name directory match used for
//   outside-list archive proposals (outsideSourceReview.uniqueExactNameMatch),
//   on none of the enabled lists. Linking them would only get them archived
//   at the next sync, so the step offers archive or keep-as-visitor.
// - not_in_pco: everyone else, including namesakes, held or excluded
//   identities, and inactive matches.
//
// People named by a pending identity suggestion in the same review are left
// to that suggestion's own section.

const { buildIdentityIndex, uniqueExactNameMatch } = require('./outsideSourceReview');

const localId = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;
const externalId = (value) => value == null || String(value).trim() === '' ? null : String(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const isActive = (person) => person?.isActive === true || person?.isActive === 1;

function pendingSuggestionsByIndividual(plan) {
  const suggestions = new Map();
  function add(value, externalPersonId) {
    const id = localId(value);
    if (id === null) return;
    if (!suggestions.has(id)) suggestions.set(id, new Set());
    if (externalPersonId) suggestions.get(id).add(externalPersonId);
  }
  // Every linkPeople row is an identity decision in an interactive review,
  // including name matches and visitor matches (reason 'visitorMatches').
  for (const action of asArray(plan?.linkPeople)) add(action?.individualId, action?.externalPersonId);
  for (const action of asArray(plan?.ambiguousPeople)) {
    for (const id of asArray(action?.candidateIndividualIds)) add(id, action.externalPersonId);
    for (const id of asArray(action?.staleLinkedIndividualIds)) add(id, action.externalPersonId);
  }
  return suggestions;
}

function classifyUnlinkedRegulars({
  individuals = [], personLinks = [], directorySnapshot = null, memberExternalIds = new Set(), pendingIndividualIds = new Set(),
  matchReviewState = {},
} = {}) {
  // The same exact-name rule as outside-list archive proposals: any local or
  // directory namesake, existing link, hold, or "not this person" exclusion
  // makes the person not_in_pco, where every choice stays available.
  const index = buildIdentityIndex({
    directorySnapshot: directorySnapshot?.complete === true ? directorySnapshot : null,
    individuals, personLinks, matchReviewState,
  });
  const members = new Set([...(memberExternalIds || [])].map(externalId).filter(Boolean));

  const rows = [];
  for (const [individualId, person] of [...index.localById].sort(([a], [b]) => a - b)) {
    if (person.peopleType !== 'regular' || !isActive(person) || index.linksByLocal.has(individualId) ||
        externalId(person.planningCenterId) !== null || pendingIndividualIds?.has(individualId)) continue;
    const match = uniqueExactNameMatch(index, individualId, person);
    const externalPersonId = match !== null && !members.has(match) ? match : null;
    rows.push({
      id: `unmatchedLocalRegulars:${individualId}`,
      individualId,
      group: externalPersonId === null ? 'not_in_pco' : 'in_pco_off_list',
      externalPersonId,
    });
  }
  return rows;
}

module.exports = { classifyUnlinkedRegulars, pendingSuggestionsByIndividual };
