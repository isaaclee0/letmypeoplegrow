'use strict';

// Classifies the active local regulars that have no Planning Center link, for
// the required "Not found in Planning Center" step of the turn-on review and
// the standalone setup review. Pure: it reads the plan inputs and never
// mutates them.
//
// - in_pco_off_list: one active directory person has exactly this name, is on
//   none of the enabled lists, and is not linked to anyone. Linking them would
//   only get them archived at the next sync, so the step offers archive or
//   keep-as-visitor.
// - not_in_pco: everyone else, including duplicate-name and inactive matches.
//
// People named by a pending identity suggestion in the same review are left
// to that suggestion's own section.

const { exactName } = require('./outsideSourceReview');

const localId = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;
const externalId = (value) => value == null || String(value).trim() === '' ? null : String(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const isActive = (person) => person?.isActive === true || person?.isActive === 1;

function pendingSuggestionIndividualIds(plan) {
  const ids = new Set();
  const add = (value) => { const id = localId(value); if (id !== null) ids.add(id); };
  // Every linkPeople row is an identity decision in an interactive review,
  // including name matches and visitor matches (reason 'visitorMatches').
  for (const action of asArray(plan?.linkPeople)) add(action?.individualId);
  for (const action of asArray(plan?.ambiguousPeople)) {
    for (const id of asArray(action?.candidateIndividualIds)) add(id);
    for (const id of asArray(action?.staleLinkedIndividualIds)) add(id);
  }
  return ids;
}

function classifyUnlinkedRegulars({
  individuals = [], personLinks = [], directorySnapshot = null, memberExternalIds = new Set(), pendingIndividualIds = new Set(),
} = {}) {
  const linkedLocal = new Set();
  const linkedExternal = new Set();
  for (const link of asArray(personLinks)) {
    if (link?.provider != null && link.provider !== 'planning_center') continue;
    const id = localId(link?.individualId);
    const providerId = externalId(link?.externalPersonId);
    if (id === null || providerId === null) continue;
    linkedLocal.add(id);
    linkedExternal.add(providerId);
  }
  for (const person of asArray(individuals)) {
    const compatibilityId = externalId(person?.planningCenterId);
    if (compatibilityId !== null) linkedExternal.add(compatibilityId);
  }

  const members = new Set([...(memberExternalIds || [])].map(externalId).filter(Boolean));
  const directoryNames = new Map();
  const directoryById = new Map();
  if (directorySnapshot?.complete === true) {
    for (const person of asArray(directorySnapshot.people)) {
      const id = externalId(person?.id);
      const key = exactName(person);
      if (id === null || !key) continue;
      directoryById.set(id, person);
      if (!directoryNames.has(key)) directoryNames.set(key, new Set());
      directoryNames.get(key).add(id);
    }
  }
  const offListMatch = (person) => {
    const key = exactName(person);
    const candidates = key ? directoryNames.get(key) : null;
    if (!candidates || candidates.size !== 1) return null;
    const [id] = candidates;
    const external = directoryById.get(id);
    if (String(external?.state ?? external?.status ?? '').trim().toLowerCase() !== 'active') return null;
    return members.has(id) || linkedExternal.has(id) ? null : id;
  };

  const seen = new Set();
  const rows = [];
  for (const person of asArray(individuals)) {
    const individualId = localId(person?.id);
    if (individualId === null || seen.has(individualId)) continue;
    seen.add(individualId);
    if (person.peopleType !== 'regular' || !isActive(person) || linkedLocal.has(individualId) ||
        externalId(person.planningCenterId) !== null || pendingIndividualIds?.has(individualId)) continue;
    const externalPersonId = offListMatch(person);
    rows.push({
      id: `unmatchedLocalRegulars:${individualId}`,
      individualId,
      group: externalPersonId === null ? 'not_in_pco' : 'in_pco_off_list',
      externalPersonId,
    });
  }
  return rows.sort((a, b) => a.individualId - b.individualId);
}

module.exports = { classifyUnlinkedRegulars, pendingSuggestionIndividualIds };
