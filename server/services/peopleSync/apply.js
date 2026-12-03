const Database = require('../../config/database');
const connectionStore = require('./connectionStore');
const linkRepository = require('./linkRepository');
const matchReviewRepository = require('./matchReviewRepository');
const authority = require('./authority');
const batchRepository = require('./batchRepository');
const { replacePendingIdentityObservationsWithConnection } = require('./pendingIdentityProjection');
const { digestSourceIdentity } = require('./sourceModel');
const { BUCKETS } = require('./plan');
const { assertEstablishedMembership, confirmApprovedEmptyLists, acceptAutomaticActions, assertReconciliationAuthority, applyReviewedFamilies, removeReviewedLegacyMembership, persistReconciliationKeeps } = require('./reconciliationApply');
const { buildLocalIdentityDigest } = require('./reviewContext');
const { digestPlan, digestReviewToken } = require('./planDigest');
const { validateHouseholdChoiceSelections, assertHouseholdChoicesWithConnection, persistHouseholdChoicesWithConnection } = require('./householdChoiceApply');
const {
  validateDestructiveSelections,
  validateIdentityDecisions,
} = require('./identityDecisions');
const { validateNotFoundDecisions } = require('./notFoundDecisions');

const PROVIDERS = new Set(['planning_center', 'elvanto']);
const PEOPLE_TYPES = new Set(['regular', 'local_visitor', 'traveller_visitor']);

// Buckets that mutate an EXISTING individual's own fields/lifecycle/family.
// Buckets that only create new records or establish an identity link
// (linkPeople, linkFamilies, addPeople, addFamilies, addToGathering) are not
// subject to the authority lock — see enforceAuthorityLock() below for why.
const INDIVIDUAL_MUTATION_BUCKETS = [
  'updateManagedFields', 'promoteToRegular', 'demoteToLocalVisitor', 'archive', 'reactivate', 'moveFamily',
];
const SUGGESTION_DEPENDENT_BUCKETS = [
  ...INDIVIDUAL_MUTATION_BUCKETS, 'addToGathering', 'removeFromGathering',
];
const LEGACY_FORBIDDEN_CORRECTION_FIELDS = [
  'linkCorrections',
  'correctionExclusionsToAdd',
  'correctionHoldsToUpsert',
  'correctionHoldsToDelete',
];

function assertProvider(provider) {
  if (!PROVIDERS.has(provider)) throw new Error(`Unsupported people-sync provider: ${provider}`);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toPositiveInt(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label} must be a valid positive integer ID`);
  return id;
}

function reviewedApplyError(code, message, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

async function isReviewTokenApplied({
  churchId, provider, reviewToken, rootReviewTokenDigest,
}) {
  const applicationDigest = rootReviewTokenDigest || digestReviewToken(reviewToken);
  const rows = await Database.queryForChurch(
    churchId,
    `SELECT 1 AS applied
       FROM people_sync_review_applications
      WHERE church_id = ? AND provider = ? AND review_token_digest = ?
      LIMIT 1`,
    [churchId, provider, applicationDigest]
  );
  return rows.length > 0;
}

async function claimReviewedApplyWithConnection(conn, {
  churchId, provider, reviewToken, rootReviewTokenDigest, planDigest, userId,
}) {
  const tokenDigest = rootReviewTokenDigest || digestReviewToken(reviewToken);
  const result = await conn.query(
    `INSERT INTO people_sync_review_applications
       (church_id, provider, review_token_digest, plan_digest, applied_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(church_id, provider, review_token_digest) DO NOTHING`,
    [churchId, provider, tokenDigest, planDigest, userId || null]
  );
  if (result.affectedRows !== 1) {
    throw reviewedApplyError(
      'SYNC_REVIEW_ALREADY_APPLIED',
      'This review has already been applied. Refresh before applying another sync.'
    );
  }
}

async function assertLocalIdentityContextWithConnection(conn, churchId, provider, reviewContext) {
  const expected = reviewContext?.localIdentityDigest;
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw reviewedApplyError('SYNC_REVIEW_INVALID', 'This review is missing its local identity context.', 400);
  }
  const [individualRows, familyRows, linkRows, exclusionRows, holdRows] = await Promise.all([
    conn.query(
      `SELECT id, first_name, last_name, people_type, family_id, is_child, is_active
         FROM individuals WHERE church_id = ? ORDER BY id`,
      [churchId]
    ),
    conn.query(
      `SELECT id, family_name FROM families WHERE church_id = ? ORDER BY id`,
      [churchId]
    ),
    conn.query(
      `SELECT external_person_id, individual_id FROM external_person_links
        WHERE church_id = ? AND provider = ? ORDER BY id`,
      [churchId, provider]
    ),
    conn.query(
      `SELECT external_person_id, individual_id FROM people_sync_match_exclusions
        WHERE church_id = ? AND provider = ? ORDER BY external_person_id, individual_id`,
      [churchId, provider]
    ),
    conn.query(
      `SELECT external_person_id, reason FROM people_sync_match_holds
        WHERE church_id = ? AND provider = ? ORDER BY external_person_id`,
      [churchId, provider]
    ),
  ]);
  const actual = buildLocalIdentityDigest({
    localPeople: individualRows.map((row) => ({
      id: Number(row.id),
      firstName: row.first_name,
      lastName: row.last_name,
      peopleType: provider === 'planning_center' ? row.people_type ?? 'regular' : row.people_type,
      familyId: row.family_id === null || row.family_id === undefined ? null : Number(row.family_id),
      isChild: !!row.is_child,
      isActive: !!row.is_active,
    })),
    localFamilies: familyRows.map((row) => ({ id: Number(row.id), familyName: row.family_name })),
    personLinks: linkRows.map((row) => ({
      externalPersonId: row.external_person_id,
      individualId: Number(row.individual_id),
    })),
    exclusions: exclusionRows.map((row) => ({
      externalPersonId: row.external_person_id,
      individualId: Number(row.individual_id),
    })),
    holds: holdRows.map((row) => ({
      externalPersonId: row.external_person_id,
      reason: row.reason,
    })),
  });
  if (actual !== expected) {
    throw reviewedApplyError(
      'SYNC_PLAN_STALE',
      'A local person or family changed after this review was built. Refresh the review before applying.'
    );
  }
}

// The returned result object shares summarizePlan's bucket KEYS, but each
// count means "actions actually applied this call", not "plan bucket size" —
// the two can and do diverge. Review-only buckets (ambiguousPeople,
// unmatchedLocalRegulars, skipped) always stay 0 here since
// apply never mutates anything directly off them. Selected familyConflicts
// resolutions count here and also in moveFamily/addFamilies/linkFamilies. Other resolutions surface
// through other counters instead (e.g. an accepted ambiguousPeople selection
// increments linkPeople, not ambiguousPeople). linkPeople itself can be
// LARGER than plan.linkPeople.length (accepted ambiguous/visitor selections
// add extra links not counted in that array) or SMALLER (a reviewRequired
// linkPeople suggestion nobody accepted this call contributes 0).
function emptyResult() {
  const result = {};
  for (const bucket of BUCKETS) result[bucket] = 0;
  result.familyNamesUpdated = 0;
  result.gatheringAssigned = 0;
  result.gatheringRemoved = 0;
  return result;
}

/**
 * Pure, DB-free validation of a reviewer's selections against a plan.
 *
 * The selection payload is intentionally narrow:
 *   {
 *     ambiguous: { [externalPersonId]: individualId },
 *     skipExternalPersonIds: [],
 *     visitorChoices: { [externalPersonId]: 'promote' | 'keep' },
 *     acceptArchiveIndividualIds: [],
 *     acceptFamilyRenameIds: [],
 *   }
 *
 * Every choice must resolve against something the plan itself already
 * offered (an ambiguousPeople candidate, a reviewRequired linkPeople
 * suggestion, an addPeople addition, an unmatchedLocalRegulars/ambiguous
 * candidate individual, or a renameFamily action id). Because the plan was
 * computed server-side against this church's own local people, restricting
 * every selection to values already present in the plan is what prevents a
 * selection from reaching into another church via an arbitrary local ID —
 * validateSelections never accepts a bare ID it hasn't first verified
 * appears somewhere in the plan's own review buckets.
 */
function validateLegacySelections(plan, selections = {}) {
  if (!plan || typeof plan !== 'object') throw new Error('A plan is required to validate selections against');

  const ambiguousByExternal = new Map(asArray(plan.ambiguousPeople).map((a) => [a.externalPersonId, a]));
  const addByExternal = new Map(asArray(plan.addPeople).map((a) => [a.externalPersonId, a]));
  const reviewLinksByExternal = new Map(
    asArray(plan.linkPeople).filter((a) => a.reviewRequired).map((a) => [a.externalPersonId, a])
  );
  const establishedLinks = asArray(plan.linkPeople).filter((a) => !a.reviewRequired);
  const acceptedLinks = [];
  const claimedExternalIds = new Set(establishedLinks.map((a) => a.externalPersonId));
  const claimedIndividualIds = new Set(establishedLinks.map((a) => a.individualId));

  const claimLink = (externalPersonId, individualId, sourceLabel) => {
    if (claimedExternalIds.has(externalPersonId) || claimedIndividualIds.has(individualId)) {
      throw new Error(`${sourceLabel} selection for ${externalPersonId} collides with another accepted link or addition`);
    }
    claimedExternalIds.add(externalPersonId);
    claimedIndividualIds.add(individualId);
  };

  for (const [externalPersonId, rawIndividualId] of Object.entries(asRecord(selections.ambiguous))) {
    const entry = ambiguousByExternal.get(externalPersonId);
    if (!entry) throw new Error(`Ambiguous selection references a person not offered for review in this plan: ${externalPersonId}`);
    const individualId = toPositiveInt(rawIndividualId, 'Ambiguous selection individual ID');
    const candidateIds = entry.candidateIndividualIds || [];
    if (!candidateIds.includes(individualId)) {
      throw new Error(`Ambiguous selection for ${externalPersonId} must choose one of this plan's own candidate individuals`);
    }
    claimLink(externalPersonId, individualId, 'Ambiguous');
    acceptedLinks.push({ externalPersonId, individualId, linkSource: 'manual' });
  }

  for (const [externalPersonId, choice] of Object.entries(asRecord(selections.visitorChoices))) {
    const entry = reviewLinksByExternal.get(externalPersonId);
    if (!entry) throw new Error(`Visitor choice references a person not offered for review in this plan: ${externalPersonId}`);
    if (choice !== 'promote' && choice !== 'keep') {
      throw new Error(`Visitor choice for ${externalPersonId} must be "promote" or "keep"`);
    }
    if (choice === 'promote') {
      claimLink(externalPersonId, entry.individualId, 'Visitor');
      acceptedLinks.push({ externalPersonId, individualId: entry.individualId, linkSource: 'manual' });
    }
  }

  const skipExternalPersonIds = new Set();
  for (const externalPersonId of asArray(selections.skipExternalPersonIds)) {
    if (!addByExternal.has(externalPersonId)) {
      throw new Error(`Cannot skip an addition not offered in this plan: ${externalPersonId}`);
    }
    skipExternalPersonIds.add(externalPersonId);
  }

  const destructive = validateDestructiveSelections(plan, selections, claimedIndividualIds);
  return {
    contractVersion: 1,
    acceptedLinks,
    skipExternalPersonIds,
    ...destructive,
  };
}

// People and PCO identities a match decision in this same apply already
// links or creates, so a not-found decision can never claim them again.
function identityClaims(plan, accepted) {
  const links = accepted.contractVersion === 2
    ? accepted.linkActions
    : [...asArray(plan.linkPeople).filter((a) => !a.reviewRequired), ...accepted.acceptedLinks];
  const creates = accepted.contractVersion === 2
    ? [...accepted.createExternalIds]
    : asArray(plan.addPeople).map((a) => a.externalPersonId).filter((id) => !accepted.skipExternalPersonIds.has(id));
  return {
    claimedIndividualIds: new Set(links.map((a) => a.individualId)),
    claimedExternalIds: new Set([...links.map((a) => a.externalPersonId), ...creates]),
  };
}

// notFoundContext carries what the pure plan cannot: the PCO directory read
// this plan was built from, and every PCO person already linked after this
// review's corrections (see orchestrator.notFoundContextFor).
function withNotFoundDecisions(plan, selections, accepted, notFoundContext = {}) {
  const context = notFoundContext || {};
  return {
    ...accepted,
    notFoundDecisions: validateNotFoundDecisions(plan, selections, {
      ...identityClaims(plan, accepted),
      linkedExternalIds: context.linkedExternalIds,
      directoryExternalIds: context.directoryExternalIds,
    }),
  };
}

function validateDecisionsWithoutNotFound(plan, selections) {
  if (plan?.reviewContext?.version === 2) {
    if (selections?.decisionContractVersion !== 2) {
      throw new Error('A signed version 2 plan requires decision contract version 2 selections');
    }
    return validateIdentityDecisions(plan, selections);
  }
  if (LEGACY_FORBIDDEN_CORRECTION_FIELDS.some((field) =>
    selections && Object.hasOwn(selections, field))) {
    throw new Error('Established-link corrections require a signed version 2 review plan');
  }
  if (selections && Object.hasOwn(selections, 'decisionContractVersion')) {
    if (selections.decisionContractVersion !== 2) {
      throw new Error('Unsupported identity decision contract version');
    }
    return validateIdentityDecisions(plan, selections);
  }
  if (selections && Object.hasOwn(selections, 'identityDecisions')) {
    throw new Error('Identity decisions require decision contract version 2');
  }
  return validateLegacySelections(plan, selections);
}

function validateSelections(plan, selections = {}, notFoundContext = {}) {
  if (!plan || typeof plan !== 'object') throw new Error('A plan is required to validate selections against');
  validateHouseholdChoiceSelections(plan, selections);
  return withNotFoundDecisions(plan, selections, validateDecisionsWithoutNotFound(plan, selections), notFoundContext);
}

function collectTouchedIndividualIds(plan, acceptedArchiveIndividualIds) {
  const ids = new Set();
  for (const bucket of INDIVIDUAL_MUTATION_BUCKETS) {
    for (const action of asArray(plan[bucket])) ids.add(action.individualId);
  }
  for (const individualId of acceptedArchiveIndividualIds) ids.add(individualId);
  return [...ids];
}

function collectTouchedFamilyIds(plan) {
  const ids = new Set();
  for (const action of asArray(plan.moveFamily)) if (action.familyId != null) ids.add(Number(action.familyId));
  for (const action of asArray(plan.renameFamily)) if (action.familyId != null) ids.add(Number(action.familyId));
  return [...ids];
}

function planWithSuppressedSuggestions(plan, accepted) {
  if (accepted.contractVersion !== 2) return plan;
  const externalPersonIds = new Set();
  const individualIds = new Set();
  for (const pair of accepted.suppressedSuggestedPairs) {
    externalPersonIds.add(pair.externalPersonId);
    individualIds.add(pair.suggestedIndividualId);
  }
  if (externalPersonIds.size === 0) return plan;

  const filtered = { ...plan };
  for (const bucket of SUGGESTION_DEPENDENT_BUCKETS) {
    filtered[bucket] = asArray(plan[bucket]).filter((action) =>
      !externalPersonIds.has(action.externalPersonId) && !individualIds.has(action.individualId)
    );
  }
  return filtered;
}

function planWithReviewedArchiveSelections(plan, accepted) {
  // Transaction-validated terminal statuses and signed manual selections share this filter.
  return {
    ...plan,
    archive: asArray(plan.archive).filter((action) =>
      accepted.acceptedArchiveIndividualIds.has(action.individualId)
    ),
  };
}

async function outsideSourceLinksWithConnection(conn, { churchId, provider, plan, accepted, reviewedApply, allowedMutationBuckets }) {
  const actions = asArray(plan.archive).filter((action) => !action.automatic && action.reason === 'outside_all_sync_sources' &&
    accepted.acceptedArchiveIndividualIds.has(action.individualId));
  if (!actions.length) return [];
  if (provider !== 'planning_center' || !plan.authoritative || accepted.contractVersion !== 2 ||
      reviewedApply?.operationKind !== 'people_sync' || allowedMutationBuckets !== null) {
    throw reviewedApplyError('SYNC_REVIEW_INVALID', 'Linking and archiving outside-list people requires a full signed sync review.', 400);
  }
  const links = [];
  const claimedExternal = new Set();
  const claimedLocal = new Set();
  for (const action of actions) {
    const { individualId, externalPersonId, linkRequired } = action;
    if (!Number.isSafeInteger(individualId) || individualId <= 0 || typeof externalPersonId !== 'string' ||
        !externalPersonId || typeof linkRequired !== 'boolean' || claimedExternal.has(externalPersonId) || claimedLocal.has(individualId) ||
        accepted.linkActions.some((link) => link.externalPersonId === externalPersonId || link.individualId === individualId)) {
      throw reviewedApplyError('SYNC_REVIEW_INVALID', 'The outside-list identity decision conflicts with another action.', 400);
    }
    claimedExternal.add(externalPersonId); claimedLocal.add(individualId);
    const [person] = await conn.query('SELECT is_active, people_type, planning_center_id FROM individuals WHERE church_id = ? AND id = ?', [churchId, individualId]);
    const existing = await conn.query(`SELECT external_person_id, individual_id FROM external_person_links
      WHERE church_id = ? AND provider = ? AND (external_person_id = ? OR individual_id = ?)`,
    [churchId, provider, externalPersonId, individualId]);
    const expectedLink = existing.length === 1 && existing[0].external_person_id === externalPersonId && existing[0].individual_id === individualId;
    if (!person || !person.is_active || (person.people_type ?? 'regular') !== 'regular' ||
        (linkRequired ? existing.length !== 0 || !!person.planning_center_id
          : !expectedLink || !!person.planning_center_id && person.planning_center_id !== externalPersonId)) {
      throw reviewedApplyError('SYNC_PLAN_STALE', 'The outside-list person or their PCO identity link changed.');
    }
    if (linkRequired) links.push({ externalPersonId, individualId, linkSource: 'manual' });
  }
  return links;
}

// A plan carries not-found rows only for a Planning Center turn-on or setup
// review; decisions on them are honoured only inside that signed apply.
function isNotFoundReview({ provider, plan, reviewedApply, activateAuthority }) {
  return provider === 'planning_center' && plan.authoritative === true && !!reviewedApply &&
    (activateAuthority === true || plan.reviewTrigger === 'setup_review');
}

// Rechecks every not-found decision against the database after this apply's
// link corrections: the person must still be an active, unlinked regular and
// a link target must still be unlinked and in the PCO directory. Falls back
// to the stored directory only when the caller did not pass the directory
// read the plan was built from.
async function notFoundDecisionEffectsWithConnection(conn, {
  churchId, provider, plan, accepted, reviewedApply, activateAuthority, notFoundContext,
}) {
  const effects = { links: [], archiveIds: [], visitorIds: [] };
  const decisions = accepted.notFoundDecisions;
  if (!decisions || decisions.size === 0) return effects;
  if (!isNotFoundReview({ provider, plan, reviewedApply, activateAuthority })) {
    throw reviewedApplyError('SYNC_REVIEW_INVALID', 'Not-found decisions require a signed Planning Center turn-on or setup review.', 400);
  }
  if (!activateAuthority) {
    const state = await authority.getAuthorityWithConnection(conn, churchId);
    if (state.active !== 'planning_center') {
      throw reviewedApplyError('SYNC_PLAN_STALE', 'Planning Center is no longer the active people source.');
    }
  }
  const directoryIds = notFoundContext?.directoryExternalIds == null ? null : new Set(notFoundContext.directoryExternalIds);
  for (const [individualId, decision] of decisions) {
    const [person] = await conn.query(
      'SELECT is_active, people_type, planning_center_id FROM individuals WHERE church_id = ? AND id = ?',
      [churchId, individualId]
    );
    const ownLinks = await conn.query(
      'SELECT 1 FROM external_person_links WHERE church_id = ? AND provider = ? AND individual_id = ? LIMIT 1',
      [churchId, provider, individualId]
    );
    if (!person || !person.is_active || (person.people_type ?? 'regular') !== 'regular' || ownLinks.length ||
        (person.planning_center_id != null && String(person.planning_center_id).trim() !== '')) {
      throw reviewedApplyError('SYNC_PLAN_STALE', 'A person in the not-found step changed after this review was built. Refresh the review.');
    }
    if (decision.action === 'archive') effects.archiveIds.push(individualId);
    else if (decision.action === 'keep_visitor') effects.visitorIds.push(individualId);
    else {
      const { externalPersonId } = decision;
      const targetLinks = await conn.query(
        'SELECT 1 FROM external_person_links WHERE church_id = ? AND provider = ? AND external_person_id = ? LIMIT 1',
        [churchId, provider, externalPersonId]
      );
      const targetOwners = await conn.query(
        'SELECT 1 FROM individuals WHERE church_id = ? AND planning_center_id = ? LIMIT 1',
        [churchId, externalPersonId]
      );
      if (targetLinks.length || targetOwners.length) {
        throw reviewedApplyError('SYNC_PLAN_STALE', `Planning Center person ${externalPersonId} was linked to someone else after this review was built.`);
      }
      const inDirectory = directoryIds !== null
        ? directoryIds.has(externalPersonId)
        : (await conn.query(
          'SELECT 1 FROM planning_center_directory WHERE church_id = ? AND external_person_id = ? LIMIT 1',
          [churchId, externalPersonId]
        )).length > 0;
      if (!inDirectory) {
        throw reviewedApplyError('SYNC_PLAN_STALE', `Planning Center person ${externalPersonId} is not in the Planning Center directory. Refresh and try again.`);
      }
      effects.links.push({ externalPersonId, individualId, linkSource: 'manual' });
    }
  }
  return effects;
}

function planWithResolvedHeldGatherings(plan, accepted) {
  if (accepted.contractVersion !== 2) return plan;
  const resolved = new Map(accepted.linkActions.map((action) => [action.externalPersonId, action.individualId]));
  for (const externalPersonId of accepted.createExternalIds) resolved.set(externalPersonId, null);
  const additions = [...asArray(plan.addToGathering)];
  const seen = new Set(additions.map((action) => `${action.externalPersonId}\u0000${action.gatheringTypeId}`));
  for (const [externalPersonId, individualId] of resolved) {
    const identity = plan.reviewContext.identities[externalPersonId];
    if (!identity?.held) continue;
    for (const assignment of asArray(identity.gatheringAssignments)) {
      const batchId = toPositiveInt(assignment.batchId, 'Held identity batch ID');
      const gatheringTypeId = toPositiveInt(assignment.gatheringTypeId, 'Held identity gathering ID');
      const key = `${externalPersonId}\u0000${gatheringTypeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      additions.push({
        id: `addToGathering:${batchId}:${gatheringTypeId}:${encodeURIComponent(externalPersonId)}:resolved`,
        batchId, gatheringTypeId, externalPersonId, individualId,
        reason: 'resolved_deferred_identity',
      });
    }
  }
  return { ...plan, addToGathering: additions };
}

function assertAllowedMutationBuckets(plan, allowed) {
  if (!allowed) return;
  for (const bucket of BUCKETS) {
    if (!allowed.has(bucket) && Array.isArray(plan[bucket]) && plan[bucket].length > 0) {
      throw reviewedApplyError(
        'SYNC_REVIEW_INVALID',
        `Plan contains forbidden ${bucket} actions`,
        400
      );
    }
  }
}

async function applyCorrectionReviewState(conn, { churchId, provider, accepted, userId }) {
  for (const exclusion of accepted.correctionExclusionsToAdd) {
    await matchReviewRepository.upsertExclusionWithConnection(conn, {
      churchId, provider, ...exclusion, userId,
    });
  }
  for (const hold of accepted.correctionHoldsToUpsert) {
    await matchReviewRepository.upsertHoldWithConnection(conn, {
      churchId, provider, ...hold, userId,
    });
  }
  for (const externalPersonId of accepted.correctionHoldsToDelete) {
    await matchReviewRepository.deleteHoldWithConnection(conn, {
      churchId, provider, externalPersonId,
    });
  }
}

function finalizePendingIdentityObservations(observations, accepted, linkActions, newIndividualIdByExternal, promotedBatches) {
  if (observations === null || observations === undefined) return null;
  if (!Array.isArray(observations)) throw new Error('Pending identity observations must be an array');
  const resolved = new Set([
    ...linkActions.map((action) => action.externalPersonId),
    ...newIndividualIdByExternal.keys(),
  ]);
  const promotedByBatchId = new Map((promotedBatches || []).map((batch) => [batch.id, batch]));
  return observations.map((observation) => {
    const promoted = promotedByBatchId.get(observation.batchId);
    const source = promoted ? {
      sourceRole: 'active',
      sourceIdentityDigest: digestSourceIdentity(promoted.source),
      sourceRevision: promoted.sourceRevision,
      sourceBaseRevision: null,
    } : {};
    return {
      ...observation,
      ...source,
      items: observation.items
        .filter((item) => !resolved.has(item.externalPersonId))
        .map((item) => ({
          ...item,
          reason: accepted.deferredReasons?.get(item.externalPersonId) || item.reason,
        })),
    };
  });
}

// Defense in depth: Task 6's plan.js already refuses to generate managed
// mutations for a person/family locked by a DIFFERENT active authority (see
// plan.js's `canManage`/`activeAuthority` gating). This re-checks the same
// invariant directly against the database inside the transaction, so a
// stale, hand-built, or buggy plan can never mutate an authority-linked
// record just because it slipped past plan computation. Pure identity
// actions (linkPeople/linkFamilies/addPeople/addFamilies/addToGathering)
// are exempt: tracking which external IDs correspond to a person across
// multiple providers is authority-agnostic — only mutating that person's
// own fields/lifecycle/family is restricted to the current authority.
async function enforceAuthorityLock(conn, churchId, provider, plan, acceptedArchiveIndividualIds) {
  const authorityState = await authority.getAuthorityWithConnection(conn, churchId);
  if (authorityState.active === 'none' || authorityState.active === provider) return;

  const touchedIndividualIds = collectTouchedIndividualIds(plan, acceptedArchiveIndividualIds);
  if (touchedIndividualIds.length > 0) {
    const managedLinks = await authority.getManagedLinks(churchId, touchedIndividualIds);
    for (const individualId of touchedIndividualIds) {
      if (authority.isPersonLocked(authorityState.active, managedLinks.get(individualId))) {
        throw new Error(
          `Individual ${individualId} is managed by the active people-sync authority (${authorityState.active}); ` +
          `a non-authoritative ${provider} plan cannot modify it`
        );
      }
    }
  }

  const touchedFamilyIds = collectTouchedFamilyIds(plan);
  if (touchedFamilyIds.length > 0) {
    const managedFamilyIds = await authority.getManagedFamilyIds(churchId, touchedFamilyIds, authorityState.active);
    for (const familyId of touchedFamilyIds) {
      if (managedFamilyIds.has(familyId)) {
        throw new Error(
          `Family ${familyId} is managed by the active people-sync authority (${authorityState.active}); ` +
          `a non-authoritative ${provider} plan cannot modify it`
        );
      }
    }
  }
}

/**
 * Applies a provider-neutral sync plan (see plan.js's computePeopleSyncPlan)
 * inside ONE critical database transaction. Unlike the legacy PCO apply
 * service, this never catches-and-continues per item: any failure in a
 * person/family/link mutation throws and rolls back everything this call
 * did. Optional, non-critical provider extras (e.g. PCO background-check
 * projection) are NOT this function's concern — they belong outside/after
 * the critical transaction, in whichever caller wires up that provider.
 */
async function applyLifecycleChange(conn, { churchId, provider, action, active, userId, runId }) {
  if (provider !== 'planning_center') {
    await conn.query("UPDATE individuals SET is_active = ?, updated_at = datetime('now') WHERE church_id = ? AND id = ?",
      [Number(active), churchId, action.individualId]);
    return;
  }
  const update = await conn.query(
    `UPDATE individuals SET is_active = ?, updated_at = datetime('now')
      WHERE church_id = ? AND id = ? AND is_active = ?
        ${active ? '' : "AND COALESCE(people_type, 'regular') = 'regular'"}`,
    [Number(active), churchId, action.individualId, Number(!active)]);
  if (update.affectedRows !== 1) {
    throw reviewedApplyError('SYNC_PLAN_STALE', 'The person’s activity or visitor status changed before apply.');
  }
  await conn.query(
    `INSERT INTO audit_log (church_id, user_id, action, table_name, record_id, old_values, new_values)
     VALUES (?, ?, ?, 'individuals', ?, ?, ?)`,
    [churchId, userId || null, active ? 'PEOPLE_SYNC_REACTIVATE' : 'PEOPLE_SYNC_ARCHIVE', action.individualId,
      JSON.stringify({ isActive: !active }), JSON.stringify({ isActive: active, provider,
        externalPersonId: action.externalPersonId ?? null, reason: action.reason, runId, automatic: action.automatic === true })]);
}

async function applyPeopleSyncPlan({
  churchId,
  provider,
  plan,
  selections = {},
  userId,
  activateAuthority = false,
  authorityPreviewId = null,
  sourcePromotions = [],
  pendingIdentityObservations = null,
  reviewedApply = null,
  unattended = false,
  archiveEvidence = null,
  runId = null,
  authorityExpectation = null,
  sourceExpectations = null,
  batchConfigurationExpectation = null,
  connectionExpectation = null,
  requireConnection = false,
  allowedMutationBuckets = null,
  markLinksSeen = true,
  notFoundContext = null,
  ...unsupportedInput
}) {
  assertProvider(provider);
  if (!churchId) throw new Error('A churchId is required to apply a people-sync plan');
  if (!plan || typeof plan !== 'object') throw new Error('A plan is required to apply');
  if (plan.provider && plan.provider !== provider) {
    throw new Error(`Plan was computed for provider "${plan.provider}", not "${provider}"`);
  }
  if (Object.hasOwn(unsupportedInput, 'sourcePromotion')) {
    throw new Error('sourcePromotion has been replaced by sourcePromotions');
  }
  if (!Array.isArray(sourcePromotions)) throw new Error('sourcePromotions must be an array');
  assertAllowedMutationBuckets(plan, allowedMutationBuckets);

  return Database.transactionForChurch(churchId, async (conn) => {
    if (authorityExpectation) {
      await authority.assertAuthorityExpectationWithConnection(conn, churchId, authorityExpectation);
    }
    if (sourceExpectations) {
      await batchRepository.assertSourceExpectationsWithConnection(conn, {
        churchId, provider, expectations: sourceExpectations,
        requireExactSet: activateAuthority === true || plan.sourceContext?.requireExactBatchSet === true,
      });
    }
    if (batchConfigurationExpectation) {
      const signedConfigurationDigest = plan.sourceContext?.batchConfigurationDigest;
      if (signedConfigurationDigest !== batchConfigurationExpectation.configurationDigest ||
          batchConfigurationExpectation.requireExactSet !== (activateAuthority === true || plan.sourceContext?.requireExactBatchSet === true)) {
        throw reviewedApplyError(
          'SYNC_PLAN_STALE',
          'The reviewed sync batch configuration changed before apply.'
        );
      }
      await batchRepository.assertPlanAffectingBatchConfigurationWithConnection(conn, {
        churchId,
        provider,
        expectation: batchConfigurationExpectation,
      });
    }
    if (connectionExpectation) {
      const signedGeneration = plan.sourceContext?.connectionGeneration;
      if (!Number.isSafeInteger(signedGeneration) || signedGeneration < 0 ||
          signedGeneration !== connectionExpectation.generation) {
        throw reviewedApplyError(
          'SYNC_PLAN_STALE',
          'The reviewed provider connection generation changed before apply.'
        );
      }
      await connectionStore.assertConnectionGenerationWithConnection(conn, {
        churchId,
        provider,
        expectedGeneration: connectionExpectation.generation,
      });
    }
    if (requireConnection || activateAuthority) {
      const connections = await conn.query(
        `SELECT connection_status
           FROM integration_connections
          WHERE church_id = ? AND provider = ?
          LIMIT 1`,
        [churchId, provider]
      );
      if (!connections.length || connections[0].connection_status === 'invalid') {
        throw reviewedApplyError(
          'SYNC_NOT_CONNECTED',
          `A usable ${provider === 'planning_center' ? 'Planning Center' : 'Elvanto'} connection is required to apply this reconciliation.`
        );
      }
    }
    let reviewedVerification = null;
    if (reviewedApply) {
      const currentPlanDigest = digestPlan(plan);
      if (currentPlanDigest !== reviewedApply.planDigest) {
        throw reviewedApplyError('SYNC_PLAN_STALE', 'The reviewed plan changed before it could be applied.');
      }
      const verification = reviewedApply.verifyReviewToken?.(reviewedApply.reviewToken, {
        operationKind: reviewedApply.operationKind,
        churchId,
        provider,
        batchId: reviewedApply.batchId ?? null,
        planDigest: currentPlanDigest,
      });
      if (!verification?.ok) {
        const code = verification?.code || 'SYNC_REVIEW_INVALID';
        throw reviewedApplyError(
          code,
          code === 'SYNC_REVIEW_EXPIRED'
            ? 'This review has expired; fetch a fresh review before applying.'
            : code === 'SYNC_PLAN_STALE'
              ? 'The reviewed plan is out of date; fetch a fresh review before applying.'
              : 'This review token is invalid.',
          code === 'SYNC_REVIEW_INVALID' ? 400 : 409
        );
      }
      reviewedVerification = verification;
    }
    const accepted = reviewedApply
      ? validateSelections(plan, selections, notFoundContext)
      : withNotFoundDecisions(plan, selections, selections && Object.hasOwn(selections, 'decisionContractVersion')
        ? validateIdentityDecisions(plan, selections)
        : validateLegacySelections(plan, selections), notFoundContext);
    if (reviewedApply) {
      await claimReviewedApplyWithConnection(conn, {
        churchId,
        provider,
        reviewToken: reviewedApply.reviewToken,
        rootReviewTokenDigest: reviewedVerification?.payload?.rootReviewTokenDigest,
        planDigest: reviewedApply.planDigest,
        userId,
      });
      await assertLocalIdentityContextWithConnection(conn, churchId, provider, plan.reviewContext);
    }
    if (unattended) {
      const [settings] = await conn.query('SELECT sync_enabled FROM people_sync_settings WHERE church_id = ?', [churchId]);
      if (settings && !settings.sync_enabled) throw reviewedApplyError('SYNC_PLAN_STALE', 'People sync was paused before apply.');
    }
    await assertEstablishedMembership(conn, { churchId, provider, plan, accepted, unattended, reviewedApply,
      sourceExpectations, batchConfigurationExpectation, archiveEvidence });
    const automatic = await acceptAutomaticActions(conn, { churchId, provider, plan, accepted, unattended, reviewedApply, activateAuthority });
    if (automatic && !reviewedApply) await assertLocalIdentityContextWithConnection(conn, churchId, provider, plan.reviewContext);
    const applicablePlan = planWithResolvedHeldGatherings(
      planWithReviewedArchiveSelections(planWithSuppressedSuggestions(plan, accepted), accepted),
      accepted
    );
    assertAllowedMutationBuckets(applicablePlan, allowedMutationBuckets);
    await enforceAuthorityLock(conn, churchId, provider, applicablePlan, accepted.acceptedArchiveIndividualIds);

    await assertReconciliationAuthority(conn, { churchId, provider, plan, accepted, reviewedApply, activateAuthority, unattended });
    await assertHouseholdChoicesWithConnection(conn, { churchId, provider, plan, selections, reviewedApply, allowedMutationBuckets, accepted });
    const outsideSourceLinks = await outsideSourceLinksWithConnection(conn, { churchId, provider, plan: applicablePlan, accepted, reviewedApply, allowedMutationBuckets });
    const result = emptyResult();

    if (accepted.contractVersion === 2) {
      await linkRepository.applyPersonLinkCorrectionsWithConnection(conn, {
        churchId,
        provider,
        corrections: accepted.linkCorrections,
      });
      await applyCorrectionReviewState(conn, {
        churchId,
        provider,
        accepted,
        userId,
      });
    }
    // After corrections, so a link target freed by this review counts as free.
    const notFound = await notFoundDecisionEffectsWithConnection(conn, {
      churchId, provider, plan, accepted, reviewedApply, activateAuthority, notFoundContext,
    });

    // 1. Person links: auto-approved matches plus reviewer-accepted
    // ambiguous/visitor choices. Must run before addPeople/archive/etc so an
    // auto-linked-then-archived person (see plan.js's carried-forward note)
    // ends up linked, then archived — not archived against a link that
    // doesn't exist yet.
    const identityLinks = accepted.contractVersion === 2
      ? accepted.linkActions
      : [...asArray(plan.linkPeople).filter((a) => !a.reviewRequired), ...accepted.acceptedLinks];
    // Not-found links take the identity-link path: audited link row,
    // planning_center_id, cleared holds and resolved pending observations.
    const linkActions = [...identityLinks, ...outsideSourceLinks, ...notFound.links];
    for (const action of linkActions) {
      await linkRepository.upsertPersonLinkWithConnection(conn, {
        churchId, provider, externalPersonId: action.externalPersonId,
        individualId: action.individualId, linkSource: action.linkSource || 'matched', markSeen: markLinksSeen,
      });
      if (provider === 'planning_center') {
        await conn.query(
          `UPDATE individuals SET planning_center_id = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
          [action.externalPersonId, action.individualId, churchId]
        );
      }
      result.linkPeople++;
    }

    await applyReviewedFamilies(conn, { churchId, provider, plan, accepted, userId, result, markLinksSeen });

    // 2. Family links established by reviewed household reconciliation.
    for (const action of asArray(plan.linkFamilies)) {
      await linkRepository.upsertFamilyLinkWithConnection(conn, {
        churchId, provider, externalFamilyId: action.externalFamilyId,
        familyId: action.familyId, linkSource: action.linkSource || 'matched', markSeen: markLinksSeen,
      });
      if (provider === 'planning_center') {
        await conn.query(
          `UPDATE families SET planning_center_id = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
          [action.externalFamilyId, action.familyId, churchId]
        );
      }
      result.linkFamilies++;
    }

    // 3. New families. The reviewed name must already be on the action —
    // apply never derives/rebuilds a family name from member data. New
    // household actions carry their dependent person IDs so deferring every
    // member cannot leave an empty family behind. Older actions without that
    // metadata retain their established unconditional behavior.
    const acceptedCreateExternalIds = accepted.contractVersion === 2
      ? accepted.createExternalIds
      : new Set(asArray(plan.addPeople)
        .filter((action) => !accepted.skipExternalPersonIds.has(action.externalPersonId))
        .map((action) => action.externalPersonId));
    const addFamilyActions = asArray(plan.addFamilies).filter((action) => {
      const memberExternalIds = asArray(action.memberExternalIds);
      return memberExternalIds.length === 0 ||
        memberExternalIds.some((externalPersonId) => acceptedCreateExternalIds.has(externalPersonId));
    });
    const singlePersonFamilyIds = new Map();
    for (const action of addFamilyActions) {
      const familyName = typeof action.familyName === 'string' ? action.familyName.trim() : '';
      if (!familyName) throw new Error(`addFamilies action ${action.id} is missing a reviewed family name`);
      if (action.singlePersonExternalId != null && (provider !== 'planning_center' || action.externalFamilyId != null ||
          !acceptedCreateExternalIds.has(action.singlePersonExternalId) || singlePersonFamilyIds.has(action.singlePersonExternalId) ||
          action.memberExternalIds?.length !== 1 || action.memberExternalIds[0] !== action.singlePersonExternalId)) {
        throw new Error('The personal family proposal is invalid');
      }
      const insertResult = await conn.query(
        `INSERT INTO families (church_id, family_name, created_by, created_at) VALUES (?, ?, ?, datetime('now'))`,
        [churchId, familyName, userId || null]
      );
      const familyId = insertResult.insertId;
      if (action.singlePersonExternalId != null) singlePersonFamilyIds.set(action.singlePersonExternalId, familyId);
      if (action.externalFamilyId) {
        await linkRepository.upsertFamilyLinkWithConnection(conn, {
          churchId, provider, externalFamilyId: action.externalFamilyId, familyId, linkSource: 'created',
          markSeen: markLinksSeen,
        });
        if (provider === 'planning_center') {
          await conn.query(
            `UPDATE families SET planning_center_id = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
            [action.externalFamilyId, familyId, churchId]
          );
        }
      }
      result.addFamilies++;
    }

    // 4. New people. IMPORTANT: action.familyId here is the EXTERNAL
    // provider's household/family id (see plan.js's
    // `familyId: externalPerson.familyId ?? null` — the same raw value
    // matcher.js treats as an external-side key throughout), NOT a local
    // families.id. Resolve it through external_family_links, scoped to this
    // church and provider; if that household hasn't been linked to a local
    // family, leave the new person family-less. Confirmed no-household PCO
    // people instead use the personal family from addFamilies, or the signed
    // createPerson fallback for an explicit late Create identity decision.
    // Names are always signed data; apply never derives them.
    const newIndividualIdByExternal = new Map();
    let addPeopleActions;
    if (accepted.contractVersion === 2) {
      const byExternalPersonId = new Map();
      const createPersonFor = (externalPersonId) => {
        const createPerson = plan.reviewContext.identities[externalPersonId].createPerson;
        return {
          id: `addPeople:${externalPersonId}`,
          externalPersonId,
          firstName: createPerson.firstName,
          lastName: createPerson.lastName,
          isChild: createPerson.isChild,
          familyId: createPerson.externalFamilyId,
          singlePersonFamilyName: createPerson.singlePersonFamilyName,
          peopleType: createPerson.peopleType,
        };
      };
      for (const action of asArray(plan.addPeople)) {
        if (accepted.skippedAddExternalIds.has(action.externalPersonId)) continue;
        if (accepted.createExternalIds.has(action.externalPersonId)) {
          byExternalPersonId.set(action.externalPersonId, createPersonFor(action.externalPersonId));
        }
      }
      for (const externalPersonId of accepted.createExternalIds) {
        if (!byExternalPersonId.has(externalPersonId)) {
          byExternalPersonId.set(externalPersonId, createPersonFor(externalPersonId));
        }
      }
      addPeopleActions = [...byExternalPersonId.values()];
    } else {
      addPeopleActions = asArray(plan.addPeople)
        .filter((action) => !accepted.skipExternalPersonIds.has(action.externalPersonId));
    }
    for (const action of addPeopleActions) {
      const peopleType = action.peopleType;
      if (!PEOPLE_TYPES.has(peopleType)) throw new Error(`addPeople action ${action.id} has an invalid people type`);
      let familyId = null;
      if (action.familyId !== null && action.familyId !== undefined) {
        familyId = await linkRepository.findFamilyIdByExternalId(conn, churchId, provider, action.familyId);
      }
      if (singlePersonFamilyIds.has(action.externalPersonId)) {
        if (action.familyId != null) throw new Error('A personal family cannot replace a provider household');
        familyId = singlePersonFamilyIds.get(action.externalPersonId);
      } else if (action.singlePersonFamilyName !== undefined) {
        const familyName = typeof action.singlePersonFamilyName === 'string' ? action.singlePersonFamilyName.trim() : '';
        if (provider !== 'planning_center' || !plan.authoritative || plan.snapshot?.mode !== 'full' ||
            action.familyId != null || !familyName) throw new Error('The signed personal family name is invalid');
        const insertedFamily = await conn.query(
          `INSERT INTO families (church_id, family_name, created_by) VALUES (?, ?, ?)`,
          [churchId, familyName, userId || null]
        );
        familyId = insertedFamily.insertId;
        result.addFamilies++;
      }
      const insertResult = await conn.query(
        `INSERT INTO individuals
           (church_id, family_id, first_name, last_name, people_type, is_child, is_active, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, datetime('now'))`,
        [churchId, familyId, action.firstName, action.lastName, peopleType, action.isChild === true ? 1 : 0, userId || null]
      );
      const individualId = insertResult.insertId;
      newIndividualIdByExternal.set(action.externalPersonId, individualId);
      await linkRepository.upsertPersonLinkWithConnection(conn, {
        churchId, provider, externalPersonId: action.externalPersonId, individualId, linkSource: 'created',
        markSeen: markLinksSeen,
      });
      if (provider === 'planning_center') {
        await conn.query(
          `UPDATE individuals SET planning_center_id = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
          [action.externalPersonId, individualId, churchId]
        );
      }
      result.addPeople++;
    }

    // 5. Managed field updates. Defensively ignore an isChild change whose
    // externalValue is null/undefined — never write an unknown child state
    // into is_child, even if a plan somehow carried one (plan.js itself
    // never emits such a change; this is belt-and-braces).
    for (const action of asArray(applicablePlan.updateManagedFields)) {
      const setClauses = [];
      const params = [];
      for (const change of asArray(action.changes)) {
        if (change.field === 'firstName') {
          if (change.externalValue === null || change.externalValue === undefined) continue;
          setClauses.push('first_name = ?'); params.push(change.externalValue);
        } else if (change.field === 'lastName') {
          if (change.externalValue === null || change.externalValue === undefined) continue;
          setClauses.push('last_name = ?'); params.push(change.externalValue);
        }
        else if (change.field === 'isChild') {
          if (change.externalValue === null || change.externalValue === undefined) continue;
          setClauses.push('is_child = ?'); params.push(change.externalValue ? 1 : 0);
        }
      }
      if (setClauses.length === 0) continue;
      params.push(action.individualId, churchId);
      await conn.query(
        `UPDATE individuals SET ${setClauses.join(', ')}, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        params
      );
      result.updateManagedFields++;
    }

    // 6. People-type alignment.
    for (const action of asArray(applicablePlan.promoteToRegular)) {
      await conn.query(
        `UPDATE individuals SET people_type = 'regular', updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [action.individualId, churchId]
      );
      result.promoteToRegular++;
    }
    for (const action of asArray(applicablePlan.demoteToLocalVisitor)) {
      await conn.query(
        `UPDATE individuals SET people_type = 'local_visitor', updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [action.individualId, churchId]
      );
      result.demoteToLocalVisitor++;
    }
    for (const individualId of notFound.visitorIds) {
      await conn.query(
        `UPDATE individuals SET people_type = 'local_visitor', updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [individualId, churchId]
      );
      result.demoteToLocalVisitor++;
    }

    // 7. Archive: plan-driven (lifecycle/presence based) plus any extra
    // individuals the reviewer explicitly chose to archive instead of
    // linking/leaving unmatched.
    // Keep the RAW reviewed plan IDs separate from the applicable actions.
    // A v2 rejection can suppress a plan archive together with the rejected
    // suggested match; an explicit acceptance of that original planned ID
    // must not then be reinterpreted as an ad-hoc archive and bypass the
    // suppression below.
    const reviewedPlanArchiveIndividualIds = new Set(
      asArray(plan.archive).map((action) => action.individualId)
    );
    const pendingArchives = asArray(plan.archive).filter(action =>
      action.archiveHoldReason && !accepted.acceptedArchiveIndividualIds.has(action.individualId)).length;
    if (pendingArchives) result.pendingArchives = pendingArchives;
    const lifecycleContext = { churchId, provider, userId, runId };
    for (const action of asArray(applicablePlan.archive)) {
      await applyLifecycleChange(conn, { ...lifecycleContext, action, active: false });
      result.archive++;
    }
    for (const individualId of accepted.acceptedArchiveIndividualIds) {
      if (reviewedPlanArchiveIndividualIds.has(individualId)) continue;
      await applyLifecycleChange(conn, { ...lifecycleContext, action: { individualId, reason: 'reviewed_archive' }, active: false });
      result.archive++;
    }
    for (const individualId of notFound.archiveIds) {
      await applyLifecycleChange(conn, { ...lifecycleContext, action: { individualId, reason: 'not_found_regular' }, active: false });
      result.archive++;
    }
    await confirmApprovedEmptyLists(conn, { churchId, provider, plan, accepted, unattended, reviewedApply, archiveEvidence });

    // 8. Reactivate.
    for (const action of asArray(applicablePlan.reactivate)) {
      await applyLifecycleChange(conn, { ...lifecycleContext, action, active: true });
      result.reactivate++;
    }

    // 9. Move family. SPECULATIVE / UNVALIDATED: unlike linkFamilies,
    // addFamilies, and renameFamily (which read reasonably off the plan.js
    // spec even though plan.js doesn't populate them yet either), moveFamily
    // has no anchor in plan.js or in any spec text at all — there is no
    // producer for this bucket and no shape documented anywhere. The handling
    // below (and its dbintegration test) is only this author's guess at what
    // a future "move an individual to a different existing family" action
    // might look like; do not treat the synthetic test as proof the real
    // contract matches once a producer for this bucket actually exists.
    for (const action of asArray(applicablePlan.moveFamily)) {
      const familyId = toPositiveInt(action.familyId, 'moveFamily familyId');
      await linkRepository.assertLocalRecord(conn, 'families', familyId, churchId);
      await conn.query(
        `UPDATE individuals SET family_id = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [familyId, action.individualId, churchId]
      );
      result.moveFamily++;
    }

    // 10. Rename family: only ever the ones the reviewer explicitly
    // accepted, using the reviewed name already on the action — apply never
    // invents or recomputes a family name.
    for (const action of asArray(plan.renameFamily)) {
      if (!accepted.acceptedFamilyRenameIds.has(action.id)) continue;
      const familyName = typeof action.familyName === 'string' ? action.familyName.trim() : '';
      if (!familyName) throw new Error(`renameFamily action ${action.id} is missing a reviewed family name`);
      const familyId = toPositiveInt(action.familyId, 'renameFamily familyId');
      await linkRepository.assertLocalRecord(conn, 'families', familyId, churchId);
      await conn.query(
        `UPDATE families SET family_name = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [familyName, familyId, churchId]
      );
      result.renameFamily++;
      result.familyNamesUpdated++;
    }

    // 11. Gathering roster additions. individualId is null on an
    // addToGathering action exactly when it targets a brand-new addPeople
    // person — resolve it via the externalPersonId -> new individual map
    // built in step 4 (which must therefore run before this step).
    for (const action of asArray(applicablePlan.addToGathering)) {
      const individualId = action.individualId ?? newIndividualIdByExternal.get(action.externalPersonId);
      if (!individualId) continue; // the person this targeted was never created (e.g. skipped) — nothing to add.
      const insertResult = await conn.query(
        `INSERT INTO gathering_lists (gathering_type_id, individual_id, added_by, church_id, added_by_sync_batch_id)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(gathering_type_id, individual_id) DO NOTHING`,
        [action.gatheringTypeId, individualId, userId || null, churchId, action.batchId]
      );
      result.addToGathering++;
      if (insertResult.affectedRows > 0) result.gatheringAssigned++;
    }

    // 12. Automatic gathering removals require the owning batch's provenance.
    // Unowned legacy rows use the separate explicitly selected review branch,
    // which rechecks their identity, source coverage and unchanged provenance.
    //
    // The actual correctness guarantee that "another enabled batch still
    // qualifying this person keeps them on the roster" comes from plan.js's
    // addGatheringActions/remainsEligible, which already checks eligibility
    // across ALL enabled batches targeting this gathering before it ever
    // proposes a removal (see plan.js) — apply itself has no independent way
    // to re-derive batch eligibility (that requires live provider data plan
    // computation already folded in). The `staying` check below is only
    // belt-and-braces on top of that: it catches this SAME plan proposing a
    // contradictory addToGathering for the same pair, not a scenario apply
    // could detect on its own. If a future orchestrator ever computes a
    // single-batch (not combined) plan, this check alone would NOT be
    // sufficient to protect a row another batch's plan still wants kept.
    const staying = new Set(asArray(applicablePlan.addToGathering).map((a) => {
      const individualId = a.individualId ?? newIndividualIdByExternal.get(a.externalPersonId);
      return `${a.gatheringTypeId}:${individualId}`;
    }));
    for (const action of asArray(applicablePlan.removeFromGathering)) {
      if (action.reviewRequired && !accepted.acceptedGatheringRemovalIds.has(action.id)) continue;
      if (staying.has(`${action.gatheringTypeId}:${action.individualId}`)) continue;
      if (action.reviewRequired) {
        if (action.reason !== 'legacy_roster_not_in_source' || action.batchId !== null) {
          throw reviewedApplyError('SYNC_REVIEW_INVALID', 'Invalid reviewed attendance-list removal.', 400);
        }
        await removeReviewedLegacyMembership(conn, { churchId, provider, action });
        result.removeFromGathering++;
        result.gatheringRemoved++;
        continue;
      }
      const deleteResult = await conn.query(
        `DELETE FROM gathering_lists
          WHERE gathering_type_id = ? AND individual_id = ? AND added_by_sync_batch_id = ? AND church_id = ?`,
        [action.gatheringTypeId, action.individualId, action.batchId, churchId]
      );
      result.removeFromGathering++;
      if (deleteResult.affectedRows > 0) result.gatheringRemoved++;
    }

    await persistHouseholdChoicesWithConnection(conn, { churchId, provider, plan, userId, result, accepted });
    await persistReconciliationKeeps(conn, { churchId, provider, plan, accepted, reviewedApply, userId });

    if (accepted.contractVersion === 2) {
      for (const [externalPersonId, reason] of accepted.deferredReasons) {
        await matchReviewRepository.upsertHoldWithConnection(conn, {
          churchId, provider, externalPersonId, reason, userId,
        });
      }
      for (const exclusion of accepted.exclusionsToAdd) {
        await matchReviewRepository.upsertExclusionWithConnection(conn, {
          churchId, provider, ...exclusion, userId,
        });
      }
      for (const exclusion of accepted.exclusionsToRemove) {
        await matchReviewRepository.deleteExclusionWithConnection(conn, {
          churchId, provider, ...exclusion,
        });
      }
    }
    for (const action of linkActions) {
      await matchReviewRepository.deleteHoldWithConnection(conn, {
        churchId, provider, externalPersonId: action.externalPersonId,
      });
    }
    for (const externalPersonId of newIndividualIdByExternal.keys()) {
      await matchReviewRepository.deleteHoldWithConnection(conn, {
        churchId, provider, externalPersonId,
      });
    }

    let promotedBatches = [];
    if (sourcePromotions.length > 0) {
      try {
        promotedBatches = await batchRepository.promoteSourceDraftsWithConnection(conn, {
          churchId, provider, promotions: sourcePromotions,
        });
      } catch (error) {
        if (error?.code === 'SYNC_SOURCE_DRAFT_STALE') {
          throw reviewedApplyError(
            'SYNC_PLAN_STALE',
            'A reviewed source draft changed before this plan could be applied.'
          );
        }
        throw error;
      }
    }

    const finalObservations = finalizePendingIdentityObservations(
      pendingIdentityObservations, accepted, linkActions, newIndividualIdByExternal, promotedBatches
    );
    if (finalObservations !== null) {
      await replacePendingIdentityObservationsWithConnection(conn, {
        churchId, provider, observations: finalObservations,
      });
    }

    // Authority activation is part of this same critical transaction. If
    // the pending provider changed after review, the switch fails and every
    // person/link/family/gathering mutation above rolls back with it.
    if (activateAuthority) {
      await authority.commitAuthoritySwitchWithConnection(conn, churchId, provider, authorityPreviewId);
    }

    // A complete Planning Center turn-on or setup review confirms the
    // authoritative rules in this same transaction. Validation above already
    // rejected any undecided row; recount so the marker can never be set over
    // one. An empty not-found list still confirms (the one-click case).
    if (isNotFoundReview({ provider, plan, reviewedApply, activateAuthority })) {
      const [unresolved] = await conn.query(
        `SELECT i.id FROM individuals i
         WHERE i.church_id = ? AND i.is_active = 1 AND COALESCE(i.people_type, 'regular') = 'regular'
           AND NULLIF(TRIM(i.planning_center_id), '') IS NULL
           AND NOT EXISTS (SELECT 1 FROM external_person_links l WHERE l.church_id = i.church_id
             AND l.provider = 'planning_center' AND l.individual_id = i.id) LIMIT 1`, [churchId]);
      if (unresolved) {
        throw reviewedApplyError('SYNC_PLAN_STALE', 'An active regular still needs a Planning Center decision. Refresh the review.', 409);
      }
      result.unmatchedLocalRegulars = asArray(plan.unmatchedLocalRegulars).length;
      await authority.confirmAuthoritativeRules(churchId, conn);
    }

    return result;
  });
}

module.exports = {
  applyPeopleSyncPlan,
  isReviewTokenApplied,
  validateIdentityDecisions,
  validateLegacySelections,
  validateSelections,
};
