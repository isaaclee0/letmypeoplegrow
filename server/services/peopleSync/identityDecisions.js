'use strict';

const { canonicalLinkCorrections } = require('./linkCorrections');

const OUTCOMES = new Set(['accept', 'link', 'create', 'defer']);
const ALLOWED_FIELDS = {
  accept: new Set(['outcome']),
  link: new Set(['outcome', 'individualId', 'excludeIndividualId']),
  create: new Set(['outcome', 'excludeIndividualId']),
  defer: new Set(['outcome', 'excludeIndividualId']),
};

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a valid positive integer ID`);
  }
  return value;
}

function validateDestructiveSelections(plan, selections, claimedIndividualIds = new Set()) {
  const plannedArchiveIds = new Set(asArray(plan.archive).map((action) => action.individualId));
  const unmatchedLocalIds = new Set([...asArray(plan.unmatchedLocalRegulars), ...asArray(plan.conditionalNotFoundRegulars)]
    .map((action) => action.individualId));
  const renameById = new Map(asArray(plan.renameFamily).map((action) => [action.id, action]));

  const acceptedArchiveIndividualIds = new Set();
  for (const rawIndividualId of asArray(selections.acceptArchiveIndividualIds)) {
    const individualId = Number(rawIndividualId);
    if (!Number.isSafeInteger(individualId) || individualId <= 0) {
      throw new Error('Archive selection individual ID must be a valid positive integer ID');
    }
    const inAmbiguousCandidates = asArray(plan.ambiguousPeople)
      .some((action) => (action.candidateIndividualIds || []).includes(individualId));
    // Regulars not found in Planning Center are archived only through their
    // required notFoundDecisions entry (notFoundDecisions.js), so one person
    // can never be archived by two selections.
    if (unmatchedLocalIds.has(individualId)) {
      throw new Error(`Use notFoundDecisions to archive a regular not found in Planning Center: ${individualId}`);
    }
    if (!plannedArchiveIds.has(individualId) && !inAmbiguousCandidates) {
      throw new Error(`Cannot archive an individual not surfaced for review in this plan: ${individualId}`);
    }
    if (claimedIndividualIds.has(individualId)) {
      throw new Error(`Archive selection for ${individualId} collides with an accepted link`);
    }
    acceptedArchiveIndividualIds.add(individualId);
  }

  const acceptedFamilyRenameIds = new Set();
  for (const actionId of asArray(selections.acceptFamilyRenameIds)) {
    if (!renameById.has(actionId)) {
      throw new Error(`Cannot accept a family rename not offered in this plan: ${actionId}`);
    }
    acceptedFamilyRenameIds.add(actionId);
  }

  const acceptProposalIds = (field, offered, verb = 'accept') => {
    if (selections[field] !== undefined && !Array.isArray(selections[field])) {
      throw new Error(`${field} must be an array of proposal IDs`);
    }
    const accepted = new Set();
    for (const id of selections[field] || []) {
      if (typeof id !== 'string' || !offered.has(id)) throw new Error(`Cannot ${verb} a reconciliation not offered in this plan: ${id}`);
      accepted.add(id);
    }
    return accepted;
  };
  const offeredFamilyResolutionIds = new Set(
    asArray(plan.familyConflicts).filter((action) => action.resolution && plan.authoritative && plan.operationKind !== 'people_import').map((action) => action.id)
  );
  const offeredGatheringRemovalIds = new Set(
    asArray(plan.removeFromGathering).filter((action) => action.reviewRequired === true && plan.authoritative && plan.operationKind !== 'people_import').map((action) => action.id)
  );
  const acceptedFamilyResolutionIds = acceptProposalIds('acceptFamilyResolutionIds', offeredFamilyResolutionIds);
  const acceptedGatheringRemovalIds = acceptProposalIds('acceptGatheringRemovalIds', offeredGatheringRemovalIds);
  // "Keep LMPG as it is": the same signed proposals, remembered as declined.
  const keptReconciliationIds = acceptProposalIds('keepReconciliationIds',
    new Set([...offeredFamilyResolutionIds, ...offeredGatheringRemovalIds]), 'keep');
  for (const id of keptReconciliationIds) {
    if (acceptedFamilyResolutionIds.has(id) || acceptedGatheringRemovalIds.has(id)) {
      throw new Error(`A reconciliation cannot be both accepted and kept: ${id}`);
    }
  }
  return {
    acceptedArchiveIndividualIds, acceptedFamilyRenameIds, acceptedFamilyResolutionIds, acceptedGatheringRemovalIds,
    keptReconciliationIds,
  };
}

function validateDecisionFields(externalPersonId, decision) {
  const record = asRecord(decision);
  if (!record) throw new Error(`Identity decision for ${externalPersonId} must be an object`);
  if (!OUTCOMES.has(record.outcome)) {
    throw new Error(`Unsupported identity outcome for ${externalPersonId}: ${record.outcome}`);
  }
  const allowed = ALLOWED_FIELDS[record.outcome];
  if (Object.keys(record).some((field) => !allowed.has(field))) {
    throw new Error(`Identity decision for ${externalPersonId} has invalid fields for outcome "${record.outcome}"`);
  }
  return record;
}

function validateSignedLinkCorrections(version, signedCorrections, submittedCorrections) {
  const signed = canonicalLinkCorrections(version === 1 ? signedCorrections : {});
  const submitted = canonicalLinkCorrections(
    submittedCorrections === undefined ? {} : submittedCorrections
  );
  if (JSON.stringify(signed) !== JSON.stringify(submitted)) {
    throw new Error('Established-link corrections do not match the signed review preview');
  }
  return signed;
}

function normalizeAndValidate(plan, context, rawDecisions, selections) {
  const decisions = asRecord(rawDecisions);
  if (!decisions) throw new Error('Identity decisions must be an object');

  const identities = asRecord(context.identities);
  if (!identities) throw new Error('This plan has an invalid identity review context');

  const contextExternalIds = Object.keys(identities).sort();
  for (const externalPersonId of Object.keys(decisions)) {
    if (!Object.hasOwn(identities, externalPersonId)) {
      throw new Error(`Identity decision references an external person not present in this plan: ${externalPersonId}`);
    }
  }
  const canonicalDecisions = Object.fromEntries(contextExternalIds.map((externalPersonId) => [
    externalPersonId,
    Object.hasOwn(decisions, externalPersonId) ? decisions[externalPersonId] : { outcome: 'defer' },
  ]));

  const linkCorrections = validateSignedLinkCorrections(
    context.correctionContractVersion,
    context.linkCorrections,
    selections.linkCorrections,
  );
  const correctionExclusionsToAdd = linkCorrections.map(({ externalPersonId, fromIndividualId }) => ({
    externalPersonId, individualId: fromIndividualId,
  }));
  const correctionHoldsToUpsert = linkCorrections
    .filter(({ outcome }) => outcome === 'unlink')
    .map(({ externalPersonId }) => ({ externalPersonId, reason: 'pair_rejected' }));
  const correctionHoldsToDelete = linkCorrections
    .filter(({ outcome }) => outcome === 'relink')
    .map(({ externalPersonId }) => externalPersonId);

  const manualCandidates = new Set(asArray(context.manualCandidateIndividualIds));
  const addExternalIds = new Set(asArray(plan.addPeople).map((action) => action.externalPersonId));
  const claimedIndividualIds = new Set(
    Object.values(asRecord(context.projectedEstablishedLinks) || {})
      .map(({ individualId }) => individualId)
  );
  const linkActions = [];
  const createExternalIds = new Set();
  const deferredReasons = new Map();
  const exclusionsToAdd = [];
  const exclusionsToRemove = [];
  const skippedAddExternalIds = new Set();
  const suppressedSuggestedPairs = [];

  for (const externalPersonId of contextExternalIds) {
    const entry = asRecord(identities[externalPersonId]);
    if (!entry) throw new Error(`Identity review context for ${externalPersonId} must be an object`);
    const decision = validateDecisionFields(externalPersonId, canonicalDecisions[externalPersonId]);
    const suggestedIndividualId = entry.suggestedIndividualId;
    let acceptedIndividualId = null;
    let linkSource = null;

    if (decision.outcome === 'accept') {
      if (!Number.isSafeInteger(suggestedIndividualId) || suggestedIndividualId <= 0) {
        throw new Error(`Identity ${externalPersonId} has no suggested individual to accept`);
      }
      acceptedIndividualId = suggestedIndividualId;
      linkSource = 'matched';
    } else if (decision.outcome === 'link') {
      acceptedIndividualId = positiveInteger(
        decision.individualId,
        `Link individual ID for ${externalPersonId}`
      );
      if (!manualCandidates.has(acceptedIndividualId)) {
        throw new Error(`Link individual ID for ${externalPersonId} must be one of this plan's manual candidates`);
      }
      linkSource = 'manual';
    } else if (decision.outcome === 'create') {
      if (entry.canCreate !== true) throw new Error(`Identity ${externalPersonId} cannot be created`);
      if (!asRecord(entry.createPerson)) {
        throw new Error(`Identity ${externalPersonId} is missing signed create data`);
      }
      createExternalIds.add(externalPersonId);
    } else {
      deferredReasons.set(
        externalPersonId,
        Object.hasOwn(decision, 'excludeIndividualId') ? 'pair_rejected' : 'deferred'
      );
    }

    if (acceptedIndividualId !== null) {
      if (claimedIndividualIds.has(acceptedIndividualId)) {
        throw new Error(`Individual ${acceptedIndividualId} is already claimed by another identity decision`);
      }
      claimedIndividualIds.add(acceptedIndividualId);
      linkActions.push({ externalPersonId, individualId: acceptedIndividualId, linkSource });
      if (asArray(entry.excludedIndividualIds).includes(acceptedIndividualId)) {
        exclusionsToRemove.push({ externalPersonId, individualId: acceptedIndividualId });
      }
    }

    if (Object.hasOwn(decision, 'excludeIndividualId')) {
      const excludedIndividualId = positiveInteger(
        decision.excludeIndividualId,
        `Exclusion individual ID for ${externalPersonId}`
      );
      if (!asArray(entry.candidateIndividualIds).includes(excludedIndividualId)) {
        throw new Error(`Exclusion for ${externalPersonId} must reference a candidate exposed for that identity`);
      }
      if (excludedIndividualId === acceptedIndividualId) {
        throw new Error(`Identity ${externalPersonId} cannot exclude its accepted target`);
      }
      exclusionsToAdd.push({ externalPersonId, individualId: excludedIndividualId });
    }

    const suggestionWasRejected = Number.isSafeInteger(suggestedIndividualId) &&
      suggestedIndividualId > 0 &&
      acceptedIndividualId !== suggestedIndividualId;
    if (suggestionWasRejected) {
      suppressedSuggestedPairs.push({ externalPersonId, suggestedIndividualId });
    }

    if (addExternalIds.has(externalPersonId) && decision.outcome !== 'create') {
      skippedAddExternalIds.add(externalPersonId);
    }
  }

  const destructive = validateDestructiveSelections(plan, selections, claimedIndividualIds);
  const signedUnreviewedSuggestions = asArray(context.unreviewedSuggestedLinks).map((entry) => ({
    externalPersonId: typeof entry?.externalPersonId === 'string' ? entry.externalPersonId : '',
    suggestedIndividualId: entry?.individualId,
  }));
  for (const pair of signedUnreviewedSuggestions) {
    if (!pair.externalPersonId || !Number.isSafeInteger(pair.suggestedIndividualId) || pair.suggestedIndividualId <= 0) {
      throw new Error('This plan has invalid out-of-scope identity suggestions');
    }
    suppressedSuggestedPairs.push(pair);
  }
  const uniqueSuppressedSuggestedPairs = [...new Map(suppressedSuggestedPairs.map((pair) => [
    `${pair.externalPersonId}\u0000${pair.suggestedIndividualId}`, pair,
  ])).values()].sort((left, right) => left.externalPersonId.localeCompare(right.externalPersonId, 'en') ||
    left.suggestedIndividualId - right.suggestedIndividualId);

  return {
    contractVersion: 2,
    linkCorrections,
    correctionExclusionsToAdd,
    correctionHoldsToUpsert,
    correctionHoldsToDelete,
    linkActions,
    createExternalIds,
    deferredReasons,
    exclusionsToAdd,
    exclusionsToRemove,
    skippedAddExternalIds,
    suppressedSuggestedPairs: uniqueSuppressedSuggestedPairs,
    ...destructive,
  };
}

function validateIdentityDecisions(plan, selections) {
  if (!plan || typeof plan !== 'object') {
    throw new Error('A plan is required to validate identity decisions against');
  }
  if (selections?.decisionContractVersion !== 2) {
    throw new Error('Unsupported identity decision contract version');
  }
  const context = plan.reviewContext;
  if (!context || context.version !== 2) {
    throw new Error('This plan does not support identity decisions');
  }
  return normalizeAndValidate(plan, context, selections.identityDecisions, selections);
}

module.exports = {
  validateDestructiveSelections,
  validateIdentityDecisions,
  validateSignedLinkCorrections,
};
