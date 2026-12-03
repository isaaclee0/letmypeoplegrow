'use strict';

// Validates the admin's choice for every row of the required "Not found in
// Planning Center" step (plan.unmatchedLocalRegulars, built only for the
// turn-on review and the standalone setup review). Pure: apply.js rechecks
// the targets against the database inside its transaction.
//
// selections.notFoundDecisions: { [individualId]: decision }, where decision is
//   { action: 'link', externalPersonId }  (not_in_pco rows only)
//   { action: 'archive' }
//   { action: 'keep_visitor' }
//
// There is no "decide later": every row needs a decision, except a row whose
// person this same review links through a match decision (that link is their
// decision). The submitted keys must be exactly those rows, so decisions made
// against a different review fail instead of applying to whoever is left.

const FIELDS = {
  link: ['action', 'externalPersonId'],
  archive: ['action'],
  keep_visitor: ['action'],
};

function selectionError(message, code = 'SYNC_SELECTIONS_INVALID', extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const asArray = (value) => Array.isArray(value) ? value : [];
const asSet = (value) => value instanceof Set ? value : new Set(asArray(value));

function signedRows(plan) {
  const rows = new Map();
  for (const row of [...asArray(plan?.unmatchedLocalRegulars), ...asArray(plan?.conditionalNotFoundRegulars)]) {
    const individualId = row?.individualId;
    if (!Number.isSafeInteger(individualId) || individualId <= 0 || rows.has(individualId) ||
        !['in_pco_off_list', 'not_in_pco'].includes(row.group)) {
      throw selectionError('This plan has an invalid "Not found in Planning Center" row.');
    }
    rows.set(individualId, row);
  }
  return rows;
}

function decisionFor(individualId, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw selectionError(`The decision for person ${individualId} must be an object.`);
  }
  const fields = FIELDS[raw.action];
  if (!fields) throw selectionError(`Unsupported decision for person ${individualId}: ${raw.action}`);
  if (Object.keys(raw).some((key) => !fields.includes(key))) {
    throw selectionError(`The decision for person ${individualId} has fields that "${raw.action}" does not take.`);
  }
  if (raw.action !== 'link') return { action: raw.action };
  if (typeof raw.externalPersonId !== 'string' || raw.externalPersonId.trim() === '' ||
      raw.externalPersonId !== raw.externalPersonId.trim()) {
    throw selectionError(`The link for person ${individualId} needs a Planning Center person.`);
  }
  return { action: 'link', externalPersonId: raw.externalPersonId };
}

/**
 * @param plan        the signed plan (its unmatchedLocalRegulars rows)
 * @param selections  the reviewer's selections (notFoundDecisions)
 * @param context     {
 *   claimedIndividualIds: people linked by a match decision in this apply,
 *   claimedExternalIds:   PCO people linked or created by a match decision,
 *   linkedExternalIds:    PCO people already linked (after corrections),
 *   directoryExternalIds: PCO people in the directory read for this plan, or
 *                         null when unavailable (apply then checks the stored
 *                         directory in its transaction).
 * }
 * @returns Map<individualId, decision>, ordered by individualId.
 */
function validateNotFoundDecisions(plan, selections = {}, context = {}) {
  const rows = signedRows(plan);
  const raw = selections?.notFoundDecisions === undefined ? {} : selections.notFoundDecisions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw selectionError('notFoundDecisions must be an object keyed by person ID.');
  }

  const claimedIndividualIds = asSet(context.claimedIndividualIds);
  const claimedExternalIds = asSet(context.claimedExternalIds);
  const linkedExternalIds = context.linkedExternalIds == null
    ? new Set(Object.keys(plan?.reviewContext?.projectedEstablishedLinks || {}))
    : asSet(context.linkedExternalIds);
  const directoryExternalIds = context.directoryExternalIds == null ? null : asSet(context.directoryExternalIds);

  for (const key of Object.keys(raw)) {
    const individualId = Number(key);
    if (String(individualId) !== key || !rows.has(individualId)) {
      throw selectionError(`A decision references person ${key}, who is not in this review. Refresh the review and decide again.`, 'SYNC_SELECTIONS_INVALID');
    }
  }

  const decisions = new Map();
  const undecided = [];
  const chosenTargets = new Set();
  for (const [individualId, row] of [...rows].sort(([left], [right]) => left - right)) {
    const hasDecision = Object.hasOwn(raw, String(individualId));
    if (claimedIndividualIds.has(individualId)) {
      if (hasDecision) {
        throw selectionError(`Person ${individualId} is already linked by a match decision in this review; remove their not-found decision.`);
      }
      continue;
    }
    if (!hasDecision) {
      undecided.push(individualId);
      continue;
    }
    const decision = decisionFor(individualId, raw[String(individualId)]);
    if (decision.action === 'link') {
      if (row.group === 'in_pco_off_list') {
        throw selectionError(`Person ${individualId} is in Planning Center but on none of your lists. To keep them as a regular, add them to a list in Planning Center and refresh.`);
      }
      const target = decision.externalPersonId;
      if (chosenTargets.has(target)) {
        throw selectionError(`Planning Center person ${target} was chosen more than once. One Planning Center person can be linked to one person here.`);
      }
      if (linkedExternalIds.has(target) || claimedExternalIds.has(target)) {
        throw selectionError(`Planning Center person ${target} is already linked to someone else.`);
      }
      if (directoryExternalIds !== null && !directoryExternalIds.has(target)) {
        throw selectionError(`Planning Center person ${target} is not in the Planning Center directory. Refresh the directory and try again.`);
      }
      chosenTargets.add(target);
    }
    decisions.set(individualId, decision);
  }
  if (undecided.length) {
    throw selectionError(
      `Every regular not found in Planning Center needs a decision (link, archive, or keep as visitor). ${undecided.length} still needs a decision.`,
      'SYNC_NOT_FOUND_UNDECIDED',
      { individualIds: undecided }
    );
  }
  return decisions;
}

module.exports = { validateNotFoundDecisions };
