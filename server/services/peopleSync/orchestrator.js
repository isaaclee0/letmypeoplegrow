// Provider-neutral sync orchestrator (Task 15 of the provider-neutral
// people-sync project). This is the ONE place that composes every prior
// task into a single fetch -> match -> plan -> review/apply -> audit
// pipeline: routes (Task 16) must call buildReview/applyReviewed/
// runUnattended/previewAuthoritySwitch/previewLinkCorrections exclusively and
// must never call an adapter, matcher, plan, or apply module directly.
//
// ─── The 9-step pipeline ────────────────────────────────────────────────────
//
// A specifically requested batch is first loaded and rejected if retired,
// before connection or credential setup. Every operational batch then runs a
// prefix or all of this exact order:
//   1. load connection
//   2. load/validate batches and settings
//   3. start audit run
//   4. fetch snapshot
//   5. load local state/links
//   6. match
//   7. compute the plan
//   8. create a review token, OR apply safe unattended actions
//   9. finish audit run
//
// Steps 1-2 (and the startRun call that begins step 3) happen BEFORE any
// run row exists, so a failure there propagates directly — there is
// nothing to failRun yet. From the moment startRun succeeds onward, any
// error (fetch, local-state loading, matching, plan computation, stale
// review-token detection, selection validation, or apply itself) is
// caught, reported via failRun, and rethrown — apply is never reached
// once any of that has failed.
//
'use strict';

const { randomUUID } = require('node:crypto');
const logger = require('../../config/logger');
const Database = require('../../config/database');
const connectionStore = require('./connectionStore');
const batchRepository = require('./batchRepository');
const unattendedPolicy = require('./unattendedPolicy');
const runRepository = require('./runRepository');
const { uniquePlanningCenterLinks, combineLinkedHouseholds, mergeHousehold, directoryHouseholdVetoes } = require('./linkedPlanningCenter');
const { loadLocalProjectionState } = require('./localProjectionState');
const authority = require('./authority');
const providerRegistry = require('./providerRegistry');
const { matchPeople } = require('./matcher');
const { BUCKETS, computePeopleSyncPlan, summarizePlan } = require('./plan');
const { DECISION_CONTRACT_VERSION, buildReviewContext, buildReviewDirectory } = require('./reviewContext');
const { validateAndProjectLinkCorrections } = require('./linkCorrections');
const { projectHouseholdChoices, decorateHouseholdChoicePlan, canonicalHouseholdChoices } = require('./householdChoices');
const { holdUnsafeArchives, holdActionsWithoutMembership, emptyReadPendingAfter, unconfirmedEmptyListIds } = require('./archiveGuardrails');
const { addOutsideSourceArchiveProposals } = require('./outsideSourceReview');
const { classifyUnlinkedRegulars, linkedOffListRegulars, pendingSuggestionsByIndividual } = require('./notFoundRegulars');
const { applyPeopleSyncPlan, validateSelections, isReviewTokenApplied } = require('./apply');
const {
  digestPlan, digestReviewToken, createReviewToken, verifyReviewToken, verifyReviewTokenLineage,
} = require('./planDigest');
const {
  digestSourceIdentity,
  digestSourceSnapshot,
  effectiveAuthorityReviewBatches,
  digestAuthorityReviewSourceSet,
} = require('./sourceModel');
const { recordActiveSourceAvailable, recordActiveSourceFailure } = require('./sourceHealth');
const { notifyReviewRequired } = require('./reviewNotification');
const {
  buildPendingIdentityObservations,
  replacePendingIdentityObservations,
} = require('./pendingIdentityProjection');
const { CODE: LEGACY_BATCH_RETIRED, MESSAGE: LEGACY_BATCH_RETIRED_MESSAGE, isRetiredPlanningCenterBatch } = require('./legacyBatch');
const { assertBatchReviewable, assertBatchRunnable } = require('./batchOperationalState');
const backgroundCheckSync = require('../planningCenter/backgroundCheckSync');
const medicalNotesSync = require('../planningCenter/medicalNotesSync');
const directoryStore = require('../planningCenter/directoryStore');
const sourceMembers = require('./sourceMembers');

const PROVIDERS = new Set(['planning_center', 'elvanto']);
const BUILD_REVIEW_TRIGGERS = new Set(['onboarding', 'manual', 'full_reconciliation', 'setup_review']);
// Interactive reviews that must show every unlinked active regular in the
// required "Not found in Planning Center" step (turn-on and standalone setup).
const NOT_FOUND_REVIEW_TRIGGERS = new Set(['authority_switch', 'setup_review']);
const UNATTENDED_TRIGGERS = new Set(['scheduled']);
const HELD_REVIEW_BUCKETS = ['archive', 'ambiguousPeople', 'familyConflicts', 'renameFamily', 'unmatchedLocalRegulars'];
const REVIEW_TOKEN_TTL_SECONDS = 30 * 60;
const RAW_FIELD_DENYLIST = new Set(['attributes', 'customFields', 'custom_fields', 'raw', 'rawPayload', 'demographics']);

class OrchestratorError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'OrchestratorError';
    this.code = code;
    this.status = status;
  }
}

function assertProvider(provider) {
  if (!PROVIDERS.has(provider)) throw new OrchestratorError('SYNC_PROVIDER_INVALID', `Unsupported people-sync provider: ${provider}`, 400);
}

function assertChurchId(churchId) {
  if (!churchId || typeof churchId !== 'string') {
    throw new OrchestratorError('SYNC_CHURCH_REQUIRED', 'A churchId is required', 400);
  }
}

function assertOperationalBatch(assertion, batch, authorityProvider) {
  try {
    assertion(batch, authorityProvider);
  } catch (error) {
    throw new OrchestratorError(error.code, error.message, error.status);
  }
}

// The standalone "Not found in Planning Center" setup review: whole
// integration scope only (a single batch drops draft-only lists out of the
// member set and would misclassify people), and only while Planning Center
// is the church's active people source.
function assertSetupReviewScope({ provider, batchId }) {
  if (provider !== 'planning_center') {
    throw new OrchestratorError('SYNC_TRIGGER_INVALID', 'The setup review is available for Planning Center only.', 400);
  }
  if (batchId !== null && batchId !== undefined) {
    throw new OrchestratorError('SYNC_SETUP_REVIEW_SCOPE', 'The setup review covers every list, so it cannot run for one batch.', 400);
  }
}

function assertSetupReviewAuthority(authorityState) {
  if (authorityState?.active !== 'planning_center') {
    throw new OrchestratorError('SYNC_AUTHORITY_MISMATCH', 'Planning Center is not the active people source for this church.', 409);
  }
}

// Interactive reviews that can be previewed again or applied: an ordinary
// Review & sync, or the setup review. The rebuilt plan must use the review's
// own trigger, or its not-found rows (and digest) would not match.
const REVIEWED_TRIGGERS = new Set(['manual', 'setup_review']);

function reviewedTrigger(value) {
  const trigger = value === undefined ? 'manual' : value;
  if (!REVIEWED_TRIGGERS.has(trigger)) {
    throw new OrchestratorError('SYNC_TRIGGER_INVALID', `Invalid review trigger: ${value}`, 400);
  }
  return trigger;
}

// What not-found decision validation needs beyond the signed plan: the PCO
// directory read this plan was built from (link targets must be in it) and
// every PCO person linked once this review's corrections apply.
function notFoundContextFor(body) {
  const directoryExternalIds = body.directorySnapshot
    ? new Set(directoryStore.directoryInputFromSnapshot(body.directorySnapshot).people.map((person) => String(person.id)))
    : null;
  return {
    directoryExternalIds,
    linkedExternalIds: new Set((body.correction?.projectedLinks || []).map((link) => String(link.externalPersonId))),
  };
}

function selectionsError(error) {
  return new OrchestratorError(
    error?.code === 'SYNC_NOT_FOUND_UNDECIDED' ? error.code : 'SYNC_SELECTIONS_INVALID',
    error.message,
    400
  );
}

function assertPeopleSyncEnabled(settings) {
  if (settings.syncEnabled === false) {
    throw new OrchestratorError('SYNC_PAUSED', 'People sync is paused for this church.', 409);
  }
}

// ─── Default (production) collaborators ─────────────────────────────────────

// Church-wide sync settings (people_sync_settings). Column names are
// elvanto-prefixed for historical reasons (only Elvanto currently ever
// produces a 'contact' state — see plan.js/normalizeState — so these are
// the only provider whose behaviour they visibly change today), but the
// table holds exactly one row per church, and plan.js's own
// input.settings.includeContacts/alignPeopleType usage is fully
// provider-neutral, so this loader is shared by every provider.
async function defaultGetSyncSettings(churchId) {
  const rows = await Database.queryForChurch(
    churchId,
    `SELECT elvanto_include_contacts, elvanto_align_people_type, sync_enabled, authoritative_rules_confirmed_at FROM people_sync_settings WHERE church_id = ? LIMIT 1`,
    [churchId]
  );
  const row = rows[0] || {};
  return {
    includeContacts: row.elvanto_include_contacts === undefined ? true : !!row.elvanto_include_contacts,
    alignPeopleType: row.elvanto_align_people_type === undefined ? true : !!row.elvanto_align_people_type,
    authoritativeRulesConfirmed: !!row.authoritative_rules_confirmed_at,
    syncEnabled: row.sync_enabled === undefined ? true : !!row.sync_enabled,
  };
}

const defaultDeps = {
  getConnection: connectionStore.getConnection,
  getConnectionGeneration: connectionStore.getConnectionGeneration,
  getCredentials: connectionStore.getCredentials,
  listBatches: batchRepository.listBatches,
  getSyncSettings: defaultGetSyncSettings,
  getAuthority: authority.getAuthority,
  beginAuthoritySwitch: authority.beginAuthoritySwitch,
  getAuthorityPreviewIntent: authority.getAuthorityPreviewIntent,
  cancelAuthoritySwitch: authority.cancelAuthoritySwitch,
  startRun: runRepository.startRun,
  finishRun: runRepository.finishRun,
  failRun: runRepository.failRun,
  validateSourceProvenance: runRepository.validateSourceProvenance,
  getProvider: providerRegistry.getProvider,
  loadLocalProjectionState,
  matchPeople,
  computePeopleSyncPlan,
  applyPeopleSyncPlan,
  validateSelections,
  digestPlan,
  digestReviewToken,
  createReviewToken,
  verifyReviewToken,
  verifyReviewTokenLineage,
  isReviewTokenApplied,
  notifyReviewRequired,
  buildPendingIdentityObservations,
  replacePendingIdentityObservations,
  recordActiveSourceAvailable,
  recordActiveSourceFailure,
  getUnattendedProviderEnabled: async (churchId) => unattendedPolicy.isPeopleSyncEnabled(churchId),
  refreshBackgroundCheckStatuses: backgroundCheckSync.refreshBackgroundCheckStatuses,
  refreshMedicalNoteStatuses: medicalNotesSync.refreshMedicalNoteStatuses,
};

function mergeDeps(overrides) {
  return { ...defaultDeps, ...overrides };
}

// ─── Small pure helpers ──────────────────────────────────────────────────────

function effectiveReviewBatches(batches, batchId) {
  const reviewed = batches.map((batch) => {
    const useDraft = batchId !== null && batchId !== undefined &&
      String(batch.id) === String(batchId) && !!batch.draftSource;
    return { ...batch, effectiveSource: useDraft ? batch.draftSource : batch.source, effectiveSourceIsDraft: useDraft };
  });
  if (batchId === null || batchId === undefined) return reviewed;
  // A batch-specific initial review must not be blocked by other enabled
  // batches which are still waiting for their own first source review.
  return reviewed.filter((batch) => batch.effectiveSource || String(batch.id) === String(batchId));
}

function isIntegrationReview(provider, batchId) {
  return provider === 'planning_center' && batchId === null;
}

function effectiveManualReviewBatches(batches, provider, batchId) {
  if (!isIntegrationReview(provider, batchId)) return effectiveReviewBatches(batches, batchId);
  if (batches.some((batch) => batch.enabled && isRetiredPlanningCenterBatch(batch))) {
    throw new OrchestratorError(LEGACY_BATCH_RETIRED, LEGACY_BATCH_RETIRED_MESSAGE, 409);
  }
  // Integration review owns every enabled source draft. Keep duplicate source
  // batches distinct: each can legitimately target a different gathering.
  return batches.filter((batch) => batch.enabled).map((batch) => ({
    ...batch, effectiveSource: batch.draftSource || batch.source,
    effectiveSourceIsDraft: Boolean(batch.draftSource),
  })).sort((left, right) => Number(left.id) - Number(right.id));
}

function canReviewOutsideSources({ provider, authoritative, adapter, batches, allBatches }) {
  const enabled = (allBatches || batches).filter((batch) => batch.enabled);
  return provider === 'planning_center' && authoritative === true &&
    typeof adapter.fetchReconciliationSnapshot === 'function' && enabled.length > 0 &&
    enabled.length === batches.length && enabled.every((batch) => batch.source && !batch.draftSource) &&
    batches.every((batch) => !batch.effectiveSourceIsDraft && batch.effectiveSource);
}

function reviewBatchConfiguration(pre, provider, batches, batchId) {
  return batchRepository.buildPlanAffectingBatchConfigurationExpectation(batches, {
    requireExactSet: isIntegrationReview(provider, batchId) || canReviewOutsideSources({ provider, authoritative: pre.authorityState.active === provider,
      adapter: pre.adapter, batches, allBatches: pre.allBatches }),
  });
}

function connectionExpectationFor(provider, connectionGeneration) {
  void provider;
  return { generation: connectionGeneration };
}

function reviewedSourceContext(
  provider,
  batches,
  batchId,
  sourceProvenance,
  connectionGeneration,
  authoritySourceSet = null,
  batchConfigurationExpectation = null,
) {
  const batch = batchId === null || batchId === undefined ? null
    : batches.find((candidate) => String(candidate.id) === String(batchId));
  return {
    connectionGeneration,
    activeRevision: batch ? batch.sourceRevision : null,
    draftDigest: batch?.draftSource ? digestSourceIdentity(batch.draftSource) : null,
    snapshots: sourceProvenance.map(({ batchId: sourceBatchId, sourceKind, sourceExternalId, snapshotDigest }) => {
      const sourceBatch = batches.find((candidate) => String(candidate.id) === String(sourceBatchId));
      return {
        batchId: sourceBatchId, sourceKind, sourceExternalId, snapshotDigest,
        sourceRevision: sourceBatch?.sourceRevision ?? null,
      };
    }).sort((left, right) => Number(left.batchId) - Number(right.batchId)),
    ...(authoritySourceSet ? {
      promotions: authoritySourceSet.promotions,
      participatingBatchSourceDigest: authoritySourceSet.participatingBatchSourceDigest,
      ...(authoritySourceSet.reviewedLists ? { reviewedLists: authoritySourceSet.reviewedLists } : {}),
    } : {}),
    ...(batchConfigurationExpectation ? {
      batchConfigurationDigest: batchConfigurationExpectation.configurationDigest,
      ...(batchConfigurationExpectation.requireExactSet ? { requireExactBatchSet: true } : {}),
    } : {}),
  };
}

function toSourcePromotion(batch) {
  return {
    batchId: batch.id,
    expectedBaseRevision: batch.draftSourceBaseRevision,
    expectedDraftDigest: digestSourceIdentity(batch.draftSource),
  };
}

function authoritySourceSetFor(batches) {
  const promotions = batches
    .filter((batch) => batch.effectiveSourceIsDraft)
    .map(toSourcePromotion)
    .sort((left, right) => Number(left.batchId) - Number(right.batchId));
  return {
    promotions,
    participatingBatchSourceDigest: digestAuthorityReviewSourceSet(batches, promotions),
  };
}

function integrationSourceSetFor(batches) {
  const sourceDescription = (source) => source
    ? { kind: source.kind, externalId: source.externalId, name: source.name }
    : null;
  return {
    ...authoritySourceSetFor(batches),
    reviewedLists: batches.map((batch) => ({
      batchId: batch.id,
      name: batch.name,
      gatheringTypeId: batch.gatheringTypeId ?? null,
      activeSource: sourceDescription(batch.source),
      selectedSource: sourceDescription(batch.effectiveSource),
      isDraft: Boolean(batch.effectiveSourceIsDraft),
    })),
  };
}

function sourceExpectationsFor(batches) {
  return batches.map((batch) => ({
    batchId: batch.id,
    sourceRevision: batch.sourceRevision,
    activeSourceDigest: batch.source ? digestSourceIdentity(batch.source) : null,
    draftSourceDigest: batch.draftSource ? digestSourceIdentity(batch.draftSource) : null,
    draftSourceBaseRevision: batch.draftSourceBaseRevision ?? null,
    selectedSource: batch.effectiveSourceIsDraft ? 'draft' : 'active',
  })).sort((left, right) => Number(left.batchId) - Number(right.batchId));
}

function groupMembersByFamily(people) {
  const map = new Map();
  for (const person of people) {
    if (person.familyId === null || person.familyId === undefined) continue;
    const key = String(person.familyId);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ id: person.id });
  }
  return map;
}

function countsFromPlan(plan) {
  const counts = {};
  for (const bucket of BUCKETS) counts[bucket] = plan[bucket].length;
  if (plan.provider === 'planning_center') {
    if (counts.archive) counts.pendingArchives = counts.archive;
    if (counts.reactivate) counts.pendingReactivations = counts.reactivate;
    counts.archive = 0;
    counts.reactivate = 0;
  }
  counts.familyNamesUpdated = 0;
  counts.gatheringAssigned = 0;
  counts.gatheringRemoved = 0;
  return counts;
}

// Audit counts keep unresolved review items visible. Accepted household
// proposals are subtracted; their mutations also remain in moveFamily,
// addFamilies, and linkFamilies. Other review buckets retain existing counts.
function mergeAppliedCounts(applyResult, plan) {
  return {
    ...applyResult,
    ambiguousPeople: plan.ambiguousPeople.length,
    familyConflicts: Math.max(0, plan.familyConflicts.length - (applyResult.familyConflicts || 0)) + pendingHouseholdChoices(plan),
    // Rows resolved by this apply's not-found decisions are no longer pending.
    unmatchedLocalRegulars: Math.max(0, plan.unmatchedLocalRegulars.length - (applyResult.unmatchedLocalRegulars || 0)),
    renameFamily: plan.renameFamily.length,
    skipped: plan.skipped.length,
  };
}

function pendingGatheringRemovals(plan) {
  return (plan.removeFromGathering || []).filter((action) => action.reviewRequired && !action.automatic).length;
}

function pendingHouseholdChoices(plan) {
  return (plan.householdChoices?.groups || []).filter(group => group.membershipChoice && !plan.householdChoices.edits[group.id]).length +
    (plan.addPeople || []).filter(person => person.needsHouseholdChoice).length;
}

function heldCountsFromPlan(plan) {
  return {
    ...(pendingGatheringRemovals(plan) ? { gatheringRemovals: pendingGatheringRemovals(plan) } : {}),
    archive: plan.archive.filter(action => !action.automatic).length,
    ambiguousPeople: plan.ambiguousPeople.length,
    familyConflicts: plan.familyConflicts.filter(action => !action.automatic).length + pendingHouseholdChoices(plan),
    renameFamily: plan.renameFamily.filter(action => !action.automatic).length,
    unmatchedLocalRegulars: plan.unmatchedLocalRegulars.length,
  };
}

function hasHeldItems(plan) {
  return HELD_REVIEW_BUCKETS.some((bucket) => plan[bucket].some(action => !action.automatic)) || pendingGatheringRemovals(plan) > 0 || pendingHouseholdChoices(plan) > 0;
}

function stripRawFields(action) {
  if (!action || typeof action !== 'object') return action;
  const clean = {};
  for (const [key, value] of Object.entries(action)) {
    if (RAW_FIELD_DENYLIST.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

// Drops raw attributes/custom-field maps not needed to explain an action —
// plan.js's own bucket shapes are already lean (scalar fields only), but
// this stays defensive against a future plan.js change embedding a raw
// external-person fragment on an action.
function sanitizePlanForReview(plan, externalPeople = [], localPeople = [], externalFamilies = [], localFamilies = [], familyLinks = []) {
  const sanitized = {
    provider: plan.provider,
    authoritative: plan.authoritative,
    snapshot: { fetchedAt: plan.snapshot.fetchedAt, mode: plan.snapshot.mode },
    reviewContext: plan.reviewContext,
    people: buildReviewDirectory({
      externalPeople, externalFamilies, localPeople, localFamilies,
      familyLinks: [...familyLinks, ...(plan.linkFamilies || [])],
      reviewContext: plan.reviewContext,
    }),
  };
  for (const bucket of BUCKETS) {
    sanitized[bucket] = (plan[bucket] || []).map(stripRawFields);
  }
  const households = new Map(externalFamilies.map(family => [String(family.id), family]));
  for (const action of sanitized.familyConflicts) {
    const roster = households.get(String(action.externalFamilyId))?.householdMemberExternalIds;
    const participants = new Set(action.memberExternalIds || []);
    const contextIds = Array.isArray(roster)
      ? [...new Set(roster.filter(id => typeof id === 'string' && id.trim() && !participants.has(id)))].sort() : [];
    // Display context only: these people are not added to the signed action,
    // identity choices or local participants, and cannot be imported here.
    if (contextIds.length) action.contextMemberExternalIds = contextIds;
  }
  if (plan.keptReconciliations?.length) {
    sanitized.keptReconciliations = plan.keptReconciliations.map((entry) => ({ ...entry, action: stripRawFields(entry.action) }));
  }
  if (plan.householdChoices) sanitized.householdChoices = plan.householdChoices;
  if (plan.reviewTrigger) sanitized.reviewTrigger = plan.reviewTrigger;
  if (plan.conditionalNotFoundRegulars) sanitized.conditionalNotFoundRegulars = plan.conditionalNotFoundRegulars;
  if (plan.linkedOffListPreview) sanitized.linkedOffListPreview = plan.linkedOffListPreview;
  if (plan.sourceContext) sanitized.sourceContext = plan.sourceContext;
  return sanitized;
}

function unlinkedActiveLocalRegularCount({ provider, authoritative, individuals, personLinks }) {
  if (authoritative !== true) return 0;
  const linkedIndividualIds = new Set((personLinks || []).map((link) => Number(link.individualId)));
  let count = 0;
  for (const person of individuals || []) {
    const individualId = Number(person?.id);
    if (!Number.isSafeInteger(individualId) || individualId <= 0) continue;
    if (person?.isActive === false || person?.isActive === 0 || person?.peopleType !== 'regular') continue;
    const hasPlanningCenterCompatibilityLink = provider === 'planning_center'
      && typeof person?.planningCenterId === 'string'
      && person.planningCenterId.trim().length > 0;
    if (!linkedIndividualIds.has(individualId) && !hasPlanningCenterCompatibilityLink) count += 1;
  }
  return count;
}

function reviewCoverage(body) {
  return {
    unlinkedActiveLocalRegulars: unlinkedActiveLocalRegularCount(body),
  };
}

function safeErrorCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : null;
  return code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'SYNC_RUN_FAILED';
}

function safeErrorMessage(error) {
  const raw = error && typeof error.message === 'string' ? error.message : 'Unknown error';
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 500);
  return cleaned || 'Unknown error';
}

// Records a run failure without ever letting a failRun problem (e.g. the
// error message itself tripping runRepository's own credential/payload
// detector) mask the ORIGINAL error, and without leaving the run
// permanently stuck in 'running' if the first attempt is rejected.
async function safeFailRun(deps, { churchId, provider, runId, error }) {
  const errorCode = safeErrorCode(error);
  const errorMessage = safeErrorMessage(error);
  try {
    await deps.failRun({ churchId, provider, runId, errorCode, errorMessage });
  } catch (failErr) {
    try {
      await deps.failRun({ churchId, provider, runId, errorCode, errorMessage: 'Sync run failed; see server logs for details.' });
    } catch (fallbackErr) {
      logger.error(`peopleSync orchestrator: failed to record run failure for church ${churchId} run ${runId}: ${fallbackErr.message}`);
    }
  }
}

// Classifies and finishes a run whose applyPeopleSyncPlan call has ALREADY
// committed real church-data mutations — called only from applyReviewed's
// and runUnattended's post-apply tail, never from the fail-on-error path
// above. Folded into one guarded block deliberately: `mergeAppliedCounts`/
// `hasHeldItems` are pure functions over plan/applyResult and should never
// throw, but if something unexpected did throw here, it must still reach a
// finishRun attempt with SOME terminal status rather than silently
// skipping finishRun with no log line (which would leave the row stuck
// 'running' with no diagnostic trail at all).
//
// finishRun itself mirrors safeFailRun's own two-attempt pattern: on
// failure, retry once with a minimal payload (empty counts, no watermark,
// but retaining the already-validated source provenance) so the row still
// reaches a terminal status; only falls through to log-only (leaving the
// row 'running') if that retry also fails. Nothing here may ever route
// through safeFailRun/failRun — a run that already mutated real data must
// never be recorded 'failed'.
async function finishAppliedRun(deps, {
  churchId, provider, runId, plan, applyResult, externalWatermark, sourceProvenance, reviewRequiredWhenHeld,
}) {
  let status = 'applied';
  let counts = {};
  let refreshRequired = false;
  try {
    counts = mergeAppliedCounts(applyResult, plan);
    if (counts.pendingArchives > 0 || (reviewRequiredWhenHeld && hasHeldItems(plan))) status = 'review_required';
    if (provider === 'planning_center' && status === 'review_required' && (counts.archive || counts.reactivate)) {
      // Older review rows stored proposed and applied lifecycle counts under the
      // same keys. Explicit pending counts make a partially applied run readable.
      counts.pendingArchives ??= 0;
      counts.pendingReactivations ??= 0;
    }
  } catch (classifyErr) {
    refreshRequired = true;
    logger.error(`peopleSync orchestrator: failed to classify run outcome for church ${churchId} run ${runId}: ${classifyErr.message}`);
  }

  try {
    await deps.finishRun({ churchId, provider, runId, status, counts, externalWatermark, sourceProvenance,
      ...(provider === 'planning_center' && !reviewRequiredWhenHeld ? { appliedCounts: applyResult } : {}),
    });
  } catch (finishErr) {
    refreshRequired = true;
    logger.error(
      `peopleSync orchestrator: failed to finish an already-applied run for church ${churchId} run ${runId}: ${finishErr.message}`
    );
    try {
      await deps.finishRun({ churchId, provider, runId, status, counts: {}, externalWatermark: null, sourceProvenance });
    } catch (fallbackErr) {
      logger.error(
        `peopleSync orchestrator: failed to finish an already-applied run (fallback) for church ${churchId} run ${runId}: ${fallbackErr.message}`
      );
    }
  }

  return { status, counts, refreshRequired };
}

// Same "must not throw" reasoning as finishAppliedRun above, for the
// summary object returned to the caller after a successful apply.
function safeSummarizePlan(logContext, plan) {
  try {
    return summarizePlan(plan);
  } catch (err) {
    logger.error(`peopleSync orchestrator: failed to summarize plan for church ${logContext.churchId} run ${logContext.runId}: ${err.message}`);
    return {};
  }
}

async function safeSyncProviderExtras(deps, { churchId, provider, runId }) {
  if (provider !== 'planning_center') {
    return { backgroundCheckSynced: 0, backgroundCheckSyncFailed: 0, medicalNotesSynced: 0, medicalNotesSyncFailed: 0, refreshRequired: false };
  }
  const counts = { backgroundCheckSynced: 0, backgroundCheckSyncFailed: 0, medicalNotesSynced: 0, medicalNotesSyncFailed: 0, refreshRequired: false };
  try {
    const result = await deps.refreshBackgroundCheckStatuses(churchId);
    counts.backgroundCheckSynced = Number(result?.updated) || 0;
  } catch (error) {
    logger.warn(
      `peopleSync orchestrator: background-check refresh failed for church ${churchId} run ${runId}: ${safeErrorMessage(error)}`
    );
    counts.backgroundCheckSyncFailed = 1;
    counts.refreshRequired = true;
  }
  try {
    const result = await deps.refreshMedicalNoteStatuses(churchId);
    counts.medicalNotesSynced = Number(result?.updated) || 0;
  } catch (error) {
    logger.warn(
      `peopleSync orchestrator: medical-note refresh failed for church ${churchId} run ${runId}: ${safeErrorMessage(error)}`
    );
    counts.medicalNotesSyncFailed = 1;
    counts.refreshRequired = true;
  }
  return counts;
}

// ─── Steps 1-2: load connection, batches, settings, authority ───────────────

async function loadPreconditions({ churchId, provider, batchId, deps }) {
  let providerBatches = null;
  if (batchId !== null && batchId !== undefined) {
    const all = await deps.listBatches(churchId, provider);
    providerBatches = all || [];
    const batch = providerBatches.find((candidate) => candidate.id === batchId);
    if (!batch) throw new OrchestratorError('SYNC_BATCH_NOT_FOUND', `Batch ${batchId} not found for ${provider}`, 404);
    if (isRetiredPlanningCenterBatch(batch)) {
      throw new OrchestratorError(LEGACY_BATCH_RETIRED, LEGACY_BATCH_RETIRED_MESSAGE, 409);
    }
    if (!batch.enabled) throw new OrchestratorError('SYNC_BATCH_DISABLED', `Batch ${batchId} is disabled`, 400);
  }

  // 1. load connection
  const connection = await deps.getConnection(churchId, provider);
  if (!connection) throw new OrchestratorError('SYNC_NOT_CONNECTED', `No ${provider} connection for this church`, 400);
  if (connection.connectionStatus === 'invalid') {
    throw new OrchestratorError('SYNC_CONNECTION_INVALID', `The ${provider} connection is marked invalid`, 400);
  }
  // This durable generation must be observed before credentials. If a
  // reconnect lands between the reads, the older generation is retained and
  // the apply-time CAS fails closed instead of pairing old/new account state.
  const connectionGeneration = await deps.getConnectionGeneration(churchId, provider);
  const credentials = await deps.getCredentials(churchId, provider);
  if (!credentials) throw new OrchestratorError('SYNC_NOT_CONNECTED', `No ${provider} credentials for this church`, 400);

  const adapter = deps.getProvider(provider);

  // 2. load/validate batches and settings
  if (providerBatches === null) {
    const all = await deps.listBatches(churchId, provider);
    providerBatches = all || [];
  }
  const batches = providerBatches.filter((batch) => batch.enabled);
  if (batches.length === 0) throw new OrchestratorError('SYNC_NO_BATCHES', `No enabled ${provider} batches to review`, 400);

  const settings = await deps.getSyncSettings(churchId);
  const authorityState = await deps.getAuthority(churchId);

  return { connection, connectionGeneration, credentials, adapter, batches, allBatches: providerBatches, settings, authorityState, deps };
}

function pipelineInputFromPreconditions(pre, input = {}) {
  const batchId = input.batchId ?? null;
  const provider = input.provider;
  return {
    ...input,
    batchId,
    authoritative: Object.hasOwn(input, 'authoritative')
      ? input.authoritative
      : pre.authorityState.active === provider,
    activeAuthority: Object.hasOwn(input, 'activeAuthority')
      ? input.activeAuthority
      : pre.authorityState.active,
    batches: input.batches || effectiveReviewBatches(pre.batches, batchId),
    allBatches: pre.allBatches || pre.batches,
    settings: pre.settings,
    credentials: pre.credentials,
    adapter: pre.adapter,
    deps: input.deps || pre.deps,
    connectionExpectation: input.connectionExpectation ??
      connectionExpectationFor(provider, pre.connectionGeneration),
  };
}

// ─── Steps 4-7: fetch, load local state, match, plan ────────────────────────

function sameSourceIdentity(left, right) {
  return !!left && !!right && left.kind === right.kind && String(left.externalId) === String(right.externalId);
}

function sourceIncomplete(provider) {
  return new OrchestratorError('SYNC_SOURCE_INCOMPLETE', `${provider} source did not return a complete snapshot`, 502);
}

function sourceUnavailable(provider) {
  return new OrchestratorError('SYNC_SOURCE_UNAVAILABLE', `${provider} source is unavailable`, 502);
}

const PROVIDER_LABELS = { planning_center: 'Planning Center', elvanto: 'Elvanto' };
const SOURCE_KIND_LABELS = { planning_center_list: 'List', elvanto_category: 'category', elvanto_group: 'group' };

// A failed source read names the List/category/group and its batch, because
// every enabled batch's source is read for any review: a problem with one
// batch otherwise surfaces as an unexplained failure on another. The code is
// preserved so source health, run history and callers behave exactly as
// before; only the message (curated, never provider response text) changes.
function describedSourceFailure(provider, batch, selectedSource, failure) {
  const providerLabel = PROVIDER_LABELS[provider] || 'The provider';
  const kindLabel = SOURCE_KIND_LABELS[selectedSource?.kind] || 'source';
  const sourceName = typeof selectedSource?.name === 'string' && selectedSource.name.trim()
    ? selectedSource.name.trim().slice(0, 200) : null;
  const what = sourceName ? `the ${kindLabel} “${sourceName}”` : `one of its ${kindLabel}s`;
  const batchName = typeof batch?.name === 'string' && batch.name.trim() ? batch.name.trim().slice(0, 200) : null;
  const usedBy = batchName ? ` (used by the “${batchName}” batch)` : '';
  const messages = {
    SYNC_SOURCE_UNAVAILABLE: `${providerLabel} couldn’t find ${what}${usedBy}. It may have been deleted, or the connected ${providerLabel} account isn’t allowed to see it. Every enabled batch’s source is read for a review, so fix the source or disable that batch to continue.`,
    SYNC_SOURCE_AUTH: `${providerLabel} rejected the stored connection while reading ${what}${usedBy}. Reconnect ${providerLabel} to continue.`,
    SYNC_SOURCE_RATE_LIMIT: `${providerLabel} is limiting requests, so ${what}${usedBy} couldn’t be read. Try again in a few minutes.`,
  };
  const code = typeof failure?.code === 'string' && failure.code.startsWith('SYNC_SOURCE_') ? failure.code : 'SYNC_SOURCE_INCOMPLETE';
  const message = messages[code] || `${providerLabel} didn’t return a complete copy of ${what}${usedBy}. Try again shortly.`;
  return new OrchestratorError(code, message, failure instanceof OrchestratorError && failure.status ? failure.status : 502);
}

function staleConnectionGeneration() {
  return new OrchestratorError(
    'SYNC_PLAN_STALE',
    'The provider connection changed after this reconciliation started. Refresh and try again.',
    409
  );
}

async function assertConnectionExpectationCurrent({
  churchId, provider, connectionExpectation, deps,
}) {
  if (!connectionExpectation) return;
  const currentGeneration = await deps.getConnectionGeneration(churchId, provider);
  if (!Number.isSafeInteger(connectionExpectation.generation) || connectionExpectation.generation < 0 ||
      currentGeneration !== connectionExpectation.generation) {
    throw staleConnectionGeneration();
  }
}

function personId(person) {
  const id = person?.id === null || person?.id === undefined ? '' : String(person.id);
  return id || null;
}

function isIsoTimestamp(value, { allowNull = false } = {}) {
  if (value === null && allowNull) return true;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
}

function snapshotDigestInput(snapshot) {
  const normalizePerson = (person) => ({
    ...person,
    name: `${person?.firstName ?? ''}\u0000${person?.lastName ?? ''}`,
  });
  return {
    ...snapshot,
    providerRefreshedAt: snapshot.providerRefreshedAt ?? snapshot.source?.providerRefreshedAt ?? null,
    people: (snapshot.people || []).map(normalizePerson),
    context: (snapshot.contextPeople || []).map(normalizePerson),
    families: (snapshot.families || []).map((family) => ({
      ...family,
      primaryContactId: family?.primaryContactId ?? family?.primaryContactExternalId ?? null,
    })),
  };
}

// Pure structural validation shared by source reconciliation and one-time
// imports. Identity is deliberately separate: callers must compare the
// returned source with the source/selection they requested so an otherwise
// complete response for the wrong provider-owned source fails as unavailable,
// not merely malformed.
function isCompleteSourceSnapshot(snapshot, provider) {
  const providerRefreshedAt = snapshot?.providerRefreshedAt ?? snapshot?.source?.providerRefreshedAt ?? null;
  if (!snapshot || snapshot.provider !== provider ||
      !snapshot.source || typeof snapshot.source !== 'object' || Array.isArray(snapshot.source) ||
      snapshot.complete !== true || typeof snapshot.source.kind !== 'string' ||
      typeof snapshot.source.externalId !== 'string' ||
      typeof snapshot.source.name !== 'string' || !snapshot.source.name.trim() ||
      !isIsoTimestamp(snapshot.fetchedAt) || !isIsoTimestamp(providerRefreshedAt, { allowNull: true }) ||
      !Array.isArray(snapshot.memberExternalIds) || !Array.isArray(snapshot.people) ||
      !Array.isArray(snapshot.contextPeople) || !Array.isArray(snapshot.families)) {
    return false;
  }

  const peopleIds = new Set();
  for (const candidate of snapshot.people) {
    const id = personId(candidate);
    if (!id) return false;
    peopleIds.add(id);
  }
  for (const candidate of snapshot.contextPeople) {
    const id = personId(candidate);
    if (!id || peopleIds.has(id)) return false;
  }
  for (const rawId of snapshot.memberExternalIds) {
    const id = rawId === null || rawId === undefined ? '' : String(rawId);
    if (!id || !peopleIds.has(id)) return false;
  }
  for (const family of snapshot.families) {
    const id = family?.id === null || family?.id === undefined ? '' : String(family.id);
    if (!id) return false;
  }
  return true;
}

async function recordSourceFailureSafely(deps, input) {
  try {
    await deps.recordActiveSourceFailure(input);
    assertSyncActive(input.signal);
  } catch (healthError) {
    assertSyncActive(input.signal);
    logger.error(`peopleSync orchestrator: failed to record source health for church ${input.churchId} batch ${input.batchId}: ${healthError.message}`);
  }
}

// Retain contradictory observations before source unions discard copies. Only
// explicit lifecycle states from the configured authority are evidence.
function observePlanningCenterLifecycle(states, people) {
  for (const person of people) {
    if (!['active', 'archived', 'deceased'].includes(person.state)) continue;
    const id = String(person.id);
    const before = states.get(id);
    states.set(id, before === undefined || before === person.state ? person.state : 'conflict');
  }
}

async function acquireCompleteProviderSources({
  churchId, provider, batches, settings, credentials, adapter, deps,
  connectionExpectation = null, signal = null, authoritative = false,
}) {
  const eligibleByBatch = new Map();
  const memberIdsByBatch = new Map();
  const activeMemberIdsByBatch = new Map();
  const readTokens = new Map();
  // False once reserving or recording an active Planning Center list read
  // fails outright. Losing either to a newer read, source change or reconnect
  // is genuine staleness instead, which apply still rejects.
  let membershipRecorded = true;
  // Each active Planning Center list's previous complete read, and whether
  // this run's read leaves its empty-read suspicion pending.
  const previousReads = new Map();
  const emptyReadPendingByBatch = new Map();
  const seenMemberExternalIds = new Set();
  const memberPeopleById = new Map();
  const ineligibleMemberPeopleById = new Map();
  const matchingPeopleById = new Map();
  const contextPeopleById = new Map();
  const familiesById = new Map();
  const sourceProvenance = [];
  const observedHouseholds = new Map();
  const lifecycleStates = new Map();
  const conflictingHouseholdIds = new Set();

  for (const batch of batches) {
    assertSyncActive(signal);
    await assertConnectionExpectationCurrent({
      churchId, provider, connectionExpectation, deps,
    });
    const selectedSource = batch.effectiveSource ?? batch.source;
    if (!selectedSource) {
      throw new OrchestratorError('SYNC_SOURCE_SELECTION_REQUIRED', `Batch ${batch.id} needs a sync source selection`, 409);
    }
    const activeRead = !batch.effectiveSourceIsDraft && sameSourceIdentity(selectedSource, batch.source);
    let readOwnership = {};
    if (activeRead && provider === 'planning_center') {
      try {
        previousReads.set(batch.id, await (deps.readPreviousMembership || sourceMembers.readPreviousMembership)(churchId, provider, batch));
      } catch (error) {
        logger.warn(`Could not read previous list membership for batch ${batch.id}: ${safeErrorMessage(error)}`);
      }
      try {
        const token = await (deps.beginBatchRead || sourceMembers.beginBatchRead)(churchId, provider, batch);
        if (token) readTokens.set(batch.id, token);
      } catch (error) {
        membershipRecorded = false;
        logger.warn(`Could not reserve list membership read for batch ${batch.id}: ${safeErrorMessage(error)}`);
      }
      readOwnership = { readToken: readTokens.get(batch.id) ?? null };
    }
    let sourceSnapshot;
    try {
      sourceSnapshot = await adapter.fetchSourceSnapshot({
        churchId,
        credentials,
        sourceKind: selectedSource.kind,
        sourceExternalId: selectedSource.externalId,
        signal,
      });
      assertSyncActive(signal);
      await assertConnectionExpectationCurrent({
        churchId, provider, connectionExpectation, deps,
      });
      const providerRefreshedAt = sourceSnapshot?.providerRefreshedAt ?? sourceSnapshot?.source?.providerRefreshedAt ?? null;
      if (!sourceSnapshot || sourceSnapshot.provider !== provider ||
          !sourceSnapshot.source || typeof sourceSnapshot.source !== 'object' || Array.isArray(sourceSnapshot.source)) {
        throw sourceIncomplete(provider);
      }
      if (!sameSourceIdentity(sourceSnapshot.source, selectedSource)) throw sourceUnavailable(provider);
      if (!isCompleteSourceSnapshot(sourceSnapshot, provider)) {
        throw sourceIncomplete(provider);
      }

      if (provider === 'planning_center') {
        observePlanningCenterLifecycle(lifecycleStates, sourceSnapshot.people);
        observePlanningCenterLifecycle(lifecycleStates, sourceSnapshot.contextPeople);
      }
      const sourcePeopleById = new Map();
      for (const candidate of sourceSnapshot.people) {
        const id = personId(candidate);
        if (!id) throw sourceIncomplete(provider);
        if (!sourcePeopleById.has(id)) sourcePeopleById.set(id, candidate);
      }
      const sourceContextPeopleById = new Map();
      for (const candidate of sourceSnapshot.contextPeople) {
        const id = personId(candidate);
        if (!id || sourcePeopleById.has(id)) throw sourceIncomplete(provider);
        if (!sourceContextPeopleById.has(id)) sourceContextPeopleById.set(id, candidate);
      }
      for (const candidate of [...sourcePeopleById.values(), ...sourceContextPeopleById.values()]) {
        // Related-person copies can omit this relationship. Unknown is not
        // evidence against a complete observation; an explicit [] still is.
        if (!Array.isArray(candidate.householdIds)) continue;
        const id = personId(candidate);
        const householdIds = [...new Set(candidate.householdIds.map(String))].sort();
        const previous = observedHouseholds.get(id);
        if (previous && JSON.stringify(previous.householdIds) !== JSON.stringify(householdIds)) conflictingHouseholdIds.add(id);
        if (!previous) observedHouseholds.set(id, { householdIds, familyId: candidate.familyId });
      }
      const memberIds = new Set();
      const eligible = new Set();
      for (const rawId of sourceSnapshot.memberExternalIds) {
        const id = rawId === null || rawId === undefined ? '' : String(rawId);
        const member = sourcePeopleById.get(id);
        if (!id || !member) throw sourceIncomplete(provider);
        memberIds.add(id);
        seenMemberExternalIds.add(id);
        // Lifecycle-ineligible records remain part of the provider snapshot
        // digest/provenance and planning input, but never become eligible for
        // matching, creation, or gathering membership without a durable link.
        if (!adapter.isLifecycleEligible(member, settings)) {
          if (!memberPeopleById.has(id)) {
            if (!ineligibleMemberPeopleById.has(id)) {
              ineligibleMemberPeopleById.set(id, member);
            }
            matchingPeopleById.delete(id);
          }
          continue;
        }
        eligible.add(id);
        // A person may have appeared as household-only context in an
        // earlier source. Once a source owns them as a member, the member
        // snapshot is authoritative for both matching and review display.
        contextPeopleById.delete(id);
        ineligibleMemberPeopleById.delete(id);
        if (!memberPeopleById.has(id)) {
          memberPeopleById.set(id, member);
          matchingPeopleById.set(id, member);
        }
      }
      for (const contextPerson of sourceContextPeopleById.values()) {
        const id = personId(contextPerson);
        if (!matchingPeopleById.has(id) && !ineligibleMemberPeopleById.has(id)) {
          matchingPeopleById.set(id, contextPerson);
        }
      }
      for (const contextPerson of sourceContextPeopleById.values()) {
        const id = personId(contextPerson);
        if (!memberPeopleById.has(id) && !contextPeopleById.has(id)) contextPeopleById.set(id, contextPerson);
      }
      for (const family of sourceSnapshot.families) {
        const id = family?.id === null || family?.id === undefined ? '' : String(family.id);
        if (!id) throw sourceIncomplete(provider);
        mergeHousehold(familiesById, family, provider === 'planning_center');
      }

      eligibleByBatch.set(batch.id, eligible);
      memberIdsByBatch.set(batch.id, memberIds);

      const provenanceEntry = {
        batchId: batch.id,
        sourceKind: selectedSource.kind,
        sourceExternalId: String(selectedSource.externalId),
        sourceName: sourceSnapshot.source.name,
        memberCount: memberIds.size,
        providerRefreshedAt,
        fetchedAt: sourceSnapshot.fetchedAt,
        snapshotDigest: digestSourceSnapshot(snapshotDigestInput(sourceSnapshot)),
      };
      deps.validateSourceProvenance([...sourceProvenance, provenanceEntry], provider);
      sourceProvenance.push(provenanceEntry);

      if (activeRead) {
        activeMemberIdsByBatch.set(batch.id, memberIds);
        if (provider === 'planning_center') {
          emptyReadPendingByBatch.set(batch.id, emptyReadPendingAfter(previousReads.get(batch.id), memberIds.size));
        }
        assertSyncActive(signal);
        await deps.recordActiveSourceAvailable({
          churchId, provider, batchId: batch.id, expectedSource: batch.source,
          observedSource: sourceSnapshot.source, checkedAt: sourceSnapshot.fetchedAt,
          connectionExpectation, signal, ...readOwnership,
        });
      }
    } catch (error) {
      // Cancellation wins over a provider result or provider failure. In
      // particular, a request that no longer owns this preview must not
      // update active-source health or emit its missing-source transition.
      assertSyncActive(signal);
      const failure = error?.code ? error : sourceIncomplete(provider);
      if (failure.code === 'SYNC_PLAN_STALE') {
        throw failure instanceof OrchestratorError ? failure : staleConnectionGeneration();
      }
      if (activeRead) {
        assertSyncActive(signal);
        await recordSourceFailureSafely(deps, {
          churchId, provider, batchId: batch.id, expectedSource: batch.source,
          code: failure.code, checkedAt: new Date().toISOString(),
          notifyOnError: provider === 'planning_center' && authoritative && settings.authoritativeRulesConfirmed === true,
          connectionExpectation, signal, ...readOwnership,
        });
      }
      if (typeof failure.code === 'string' && failure.code.startsWith('SYNC_SOURCE_')) {
        throw describedSourceFailure(provider, batch, selectedSource, failure);
      }
      throw failure;
    }
  }

  // Every source snapshot above was complete (an incomplete one throws), so
  // the active lists' membership is safe to record. Draft-source reads are
  // excluded: they are not what the list currently syncs. Apply requires this
  // recorded membership before any off-list archive or list-based restore
  // (assertEstablishedMembership), and rejects the whole plan as stale
  // without it. A failure here is only logged. membershipRecorded then tells
  // runUnattended to hold those archives and defer those restores before
  // apply, so the rest of the run still applies and ends review_required. A
  // signed reviewed plan cannot change, so applyReviewed still fails as stale
  // and the reviewer retries. Losing to a newer read stays a stale plan.
  for (const [batchId, memberIds] of activeMemberIdsByBatch) {
    try {
      const batch = batches.find(candidate => candidate.id === batchId);
      await (deps.recordBatchMembers || sourceMembers.recordBatchMembers)(churchId, provider, batchId, [...memberIds], {
        sourceRevision: batch.sourceRevision, sourceExternalId: batch.source.externalId,
        ...(provider === 'planning_center' ? {
          readToken: readTokens.get(batch.id) ?? null, emptyReadPending: emptyReadPendingByBatch.get(batch.id),
        } : {}),
        connectionGeneration: connectionExpectation?.generation,
      });
    } catch (error) {
      if (error?.code !== 'SYNC_PLAN_STALE') membershipRecorded = false;
      logger.warn(`Failed to record list membership for batch ${batchId} (church ${churchId}): ${error.message}`);
    }
  }

  // Preserve complete household evidence even if the preferred person copy
  // omitted it. Keep all other member/context and lifecycle precedence intact.
  // Two explicit observations can race with a provider edit: those still fail
  // closed rather than authorizing whichever household arrived first.
  for (const map of [memberPeopleById, ineligibleMemberPeopleById, matchingPeopleById, contextPeopleById]) {
    for (const [id, person] of map) {
      if (conflictingHouseholdIds.has(id)) {
        map.set(id, { ...person, householdIds: null });
      } else if (!Array.isArray(person.householdIds) && observedHouseholds.has(id)) {
        map.set(id, { ...person, ...observedHouseholds.get(id) });
      }
    }
  }
  const fetchedAt = sourceProvenance.map((entry) => entry.fetchedAt).sort().at(-1) || new Date().toISOString();
  return {
    snapshot: {
      provider,
      mode: 'full',
      complete: true,
      fetchedAt,
      watermark: null,
      people: [...memberPeopleById.values()],
      families: [...familiesById.values()],
    },
    conflictingHouseholdIds, lifecycleStates,
    contextPeople: [...contextPeopleById.values()],
    matchingPeople: [...matchingPeopleById.values()],
    ineligibleMemberPeople: [...ineligibleMemberPeopleById.values()],
    eligibleByBatch,
    memberIdsByBatch,
    readTokens,
    membershipRecorded,
    emptyReadPendingByBatch,
    seenMemberExternalIds,
    sourceProvenance,
  };
}

function memberOnlyMatcherResult(result, memberIds) {
  const member = (value) => memberIds.has(String(value?.externalPersonId));
  return {
    ...result,
    linked: (result.linked || []).filter(member),
    matches: (result.matches || []).filter(member),
    ambiguous: (result.ambiguous || []).filter(member),
    visitorMatches: (result.visitorMatches || []).filter(member),
    archivedMatches: (result.archivedMatches || []).filter(member),
    unmatchedExternalIds: (result.unmatchedExternalIds || []).filter((id) => memberIds.has(String(id))),
  };
}

async function acquirePipelineState(input) {
  // 4. Fetch every provider-owned source sequentially and build one member union.
  const providerState = await acquireCompleteProviderSources(input);
  assertSyncActive(input.signal);

  // 5. Load church-scoped local state only after the complete provider read.
  const { individuals, families, personLinks, familyLinks, gatheringMemberships, matchReviewState, reconciliationKeeps, householdPreferences } =
    await input.deps.loadLocalProjectionState(input.churchId, input.provider);
  assertSyncActive(input.signal);

  const linkedMaintenance = input.provider === 'planning_center' && input.authoritative === true &&
    typeof input.adapter.fetchLinkedSnapshot === 'function';
  const automaticLinks = linkedMaintenance ? uniquePlanningCenterLinks({ churchId: input.churchId, individuals, personLinks }) : null;
  if (automaticLinks) {
    const externalPersonIds = [...automaticLinks.keys()].filter(id => !providerState.seenMemberExternalIds.has(id)).sort();
    if (externalPersonIds.length) {
      const linked = await input.adapter.fetchLinkedSnapshot({ churchId: input.churchId, externalPersonIds, signal: input.signal });
      assertSyncActive(input.signal);
      await assertConnectionExpectationCurrent(input);
      const ids = new Set(Array.isArray(linked?.people) ? linked.people.map(personId) : []);
      if (!linked || linked.provider !== input.provider || linked.complete !== true || !isIsoTimestamp(linked.fetchedAt) ||
          !Array.isArray(linked.people) || linked.people.length !== externalPersonIds.length ||
          externalPersonIds.some(id => !ids.has(id)) || !Array.isArray(linked.contextPeople) ||
          linked.contextPeople.some(person => !personId(person) || ids.has(personId(person))) ||
          !Array.isArray(linked.families) || linked.families.some(family => !family?.id)) throw sourceIncomplete(input.provider);
      observePlanningCenterLifecycle(providerState.lifecycleStates, linked.people);
      observePlanningCenterLifecycle(providerState.lifecycleStates, linked.contextPeople);
      combineLinkedHouseholds(providerState, linked);
    }
  }
  let directorySnapshot = null;
  // Turn-on and the setup review always read the full directory for the
  // not-found step, even while a list still has an unpromoted draft source.
  if (input.trigger !== 'scheduled' && (canReviewOutsideSources(input) || needsNotFoundDirectory(input))) {
    directorySnapshot = await input.adapter.fetchReconciliationSnapshot({ churchId: input.churchId, signal: input.signal });
    if (!isCompleteSourceSnapshot(directorySnapshot, input.provider)) throw sourceIncomplete(input.provider);
    if (input.provider === 'planning_center') {
      // Piggyback on the read we already made to refresh the stored directory
      // used for manual linking. A cache failure must never fail a sync.
      try {
        const { people, householdNamesById } = directoryStore.directoryInputFromSnapshot(directorySnapshot);
        await directoryStore.replaceDirectory(input.churchId, people, directorySnapshot.fetchedAt, householdNamesById,
          input.connectionExpectation?.generation);
      } catch (error) {
        logger.warn(`Failed to store Planning Center directory for church ${input.churchId}: ${error.message}`);
      }
    }
    if (automaticLinks) {
      observePlanningCenterLifecycle(providerState.lifecycleStates, directorySnapshot.people);
      observePlanningCenterLifecycle(providerState.lifecycleStates, directorySnapshot.contextPeople);
    }
    assertSyncActive(input.signal);
  }

  if (automaticLinks && [...automaticLinks.keys()].some(id => providerState.lifecycleStates.get(id) === 'conflict')) {
    throw sourceIncomplete(input.provider);
  }
  return {
    ...input,
    ...providerState,
    completeActiveListUnion: readAllActiveLists(input, providerState.memberIdsByBatch),
    directorySnapshot,
    householdVetoIds: directoryHouseholdVetoes(providerState, directorySnapshot, automaticLinks),
    automaticLinks,
    individuals,
    families,
    personLinks,
    familyLinks,
    matchReviewState,
    reconciliationKeeps: reconciliationKeeps || [],
    householdPreferences: householdPreferences || [],
    gatheringMemberships,
    pendingIdentityObservations: input.deps.buildPendingIdentityObservations({
      batches: input.batches,
      eligibleByBatch: providerState.eligibleByBatch,
      personLinks,
      holds: matchReviewState.holds,
    }),
  };
}

function correctionScopeExternalIds(eligibleByBatch, batchId) {
  if (batchId === null || batchId === undefined) return new Set();
  const entries = eligibleByBatch instanceof Map ? eligibleByBatch.entries() : Object.entries(eligibleByBatch || {});
  for (const [candidateBatchId, values] of entries) {
    if (String(candidateBatchId) !== String(batchId)) continue;
    return new Set([...(values instanceof Set ? values : values || [])].map(String));
  }
  return new Set();
}

function decisionScopeExternalIds(eligibleByBatch, { batchId = null, authoritySwitch = false } = {}) {
  if (authoritySwitch || batchId === null || batchId === undefined) {
    const entries = eligibleByBatch instanceof Map ? eligibleByBatch.values() : Object.values(eligibleByBatch || {});
    return new Set([...entries].flatMap((ids) => [...(ids instanceof Set ? ids : ids || [])].map(String)));
  }
  return correctionScopeExternalIds(eligibleByBatch, batchId);
}

function unattendedIdentityDecisions(plan) {
  const linkedExternalIds = new Set((plan.linkPeople || []).map((action) => String(action.externalPersonId)));
  const addedExternalIds = new Set((plan.addPeople || []).map((action) => String(action.externalPersonId)));
  return Object.fromEntries(Object.keys(plan.reviewContext?.identities || {}).sort().map((externalPersonId) => {
    if (linkedExternalIds.has(externalPersonId)) return [externalPersonId, { outcome: 'accept' }];
    if (addedExternalIds.has(externalPersonId)) return [externalPersonId, { outcome: 'create' }];
    return [externalPersonId, { outcome: 'defer' }];
  }));
}

function applyCorrectionReviewState(matchReviewState, correction) {
  const exclusions = new Map();
  for (const entry of matchReviewState?.exclusions || []) {
    exclusions.set(`${String(entry.externalPersonId)}\u0000${Number(entry.individualId)}`, { ...entry });
  }
  for (const entry of correction.exclusionsToAdd) {
    exclusions.set(`${entry.externalPersonId}\u0000${entry.individualId}`, entry);
  }

  const holds = new Map();
  for (const entry of matchReviewState?.holds || []) holds.set(String(entry.externalPersonId), { ...entry });
  for (const externalPersonId of correction.holdsToDelete) holds.delete(externalPersonId);
  for (const entry of correction.holdsToUpsert) holds.set(entry.externalPersonId, entry);

  return {
    exclusions: [...exclusions.values()].sort((left, right) =>
      String(left.externalPersonId).localeCompare(String(right.externalPersonId), 'en') ||
      Number(left.individualId) - Number(right.individualId)),
    holds: [...holds.values()].sort((left, right) =>
      String(left.externalPersonId).localeCompare(String(right.externalPersonId), 'en')),
  };
}

function matchProjectedPeople(acquired, correction, effectiveReviewState) {
  const linkedExternalIds = new Set(correction.projectedLinks.map((link) => String(link.externalPersonId)));
  const matchingPeople = acquired.matchingPeople.filter((person) =>
    !correction.unlinkedExternalIds.has(String(person.id)));
  // Retain an ineligible record only when it protects an existing projected
  // link from being rematched. The durable identity may reach lifecycle
  // planning, while eligibility still prevents matching or creation.
  for (const person of acquired.ineligibleMemberPeople) {
    if (linkedExternalIds.has(String(person.id))) matchingPeople.push(person);
  }

  const result = memberOnlyMatcherResult(acquired.deps.matchPeople({
    externalPeople: matchingPeople,
    localPeople: acquired.individuals,
    existingLinks: correction.projectedLinks.map((link) => ({
      externalPersonId: link.externalPersonId,
      individualId: link.individualId,
    })),
    excludedPairs: new Set(effectiveReviewState.exclusions.map((entry) =>
      `${String(entry.externalPersonId)}\u0000${Number(entry.individualId)}`)),
    heldExternalIds: new Set(effectiveReviewState.holds.map((entry) => String(entry.externalPersonId))),
    externalFamilyMembers: groupMembersByFamily(matchingPeople),
    localFamilyMembers: groupMembersByFamily(acquired.individuals),
  }), acquired.seenMemberExternalIds);
  if (acquired.automaticLinks) {
    const corrected = new Set(correction.corrections.map(change => change.externalPersonId));
    const invalid = new Map();
    for (const link of acquired.personLinks) {
      const id = link.externalPersonId;
      if ((link.churchId && link.churchId !== acquired.churchId) || (link.provider && link.provider !== acquired.provider) ||
          corrected.has(id) || acquired.automaticLinks.get(id) === link.individualId) continue;
      if (!invalid.has(id)) invalid.set(id, new Set());
      invalid.get(id).add(link.individualId);
    }
    result.linked = result.linked.filter(link => !invalid.has(link.externalPersonId));
    const alreadyAmbiguous = new Set(result.ambiguous.map(row => row.externalPersonId));
    for (const [externalPersonId, staleIds] of invalid) {
      if (!alreadyAmbiguous.has(externalPersonId)) result.ambiguous.push({
        externalPersonId, candidateIndividualIds: [], staleLinkedIndividualIds: [...staleIds].sort((a,b) => a-b), reason: 'stale_link',
      });
    }
  }
  return result;
}

function appendDeferredCorrectionRows(plan, unlinkedExternalIds) {
  const skippedById = new Map((plan.skipped || []).map((action) => [action.id, action]));
  for (const externalPersonId of [...unlinkedExternalIds].sort((left, right) => left.localeCompare(right, 'en'))) {
    const id = `skipped:${encodeURIComponent(externalPersonId)}:link_correction_deferred`;
    skippedById.set(id, { id, externalPersonId, reason: 'link_correction_deferred' });
  }
  plan.skipped = [...skippedById.values()].sort((left, right) => String(left.id).localeCompare(String(right.id), 'en'));
}

function classifiesNotFoundRegulars({ provider, authoritative, trigger }) {
  return provider === 'planning_center' && authoritative === true && NOT_FOUND_REVIEW_TRIGGERS.has(trigger);
}

function needsNotFoundDirectory(input) {
  return classifiesNotFoundRegulars(input) && typeof input.adapter?.fetchReconciliationSnapshot === 'function';
}

// The not-found step replaces outside-list archive proposals for unlinked
// people, so one person never appears twice. Already-linked outside-list
// proposals are dropped too: lists are the only way to stay a regular, so
// there is nothing to decide. The first sync after these reviews archives
// those people automatically, and the review lists them read-only in
// linkedOffListPreview, which is neither a held bucket nor an apply action.
// memberExternalIds is every member read in this run across the reviewed
// lists, draft or active (drafts become active on apply). If the adapter
// cannot read a directory, every unlinked regular is not_in_pco, so the step
// still requires a decision for each of them.
function addNotFoundRegulars(plan, acquired, personLinks, matchReviewState) {
  plan.archive = plan.archive.filter((action) => action.reason !== 'outside_all_sync_sources');
  plan.linkedOffListPreview = linkedOffListRegulars({
    churchId: acquired.churchId,
    individuals: acquired.individuals,
    personLinks,
    directorySnapshot: acquired.directorySnapshot,
    lifecycleStates: acquired.lifecycleStates,
    memberExternalIds: acquired.seenMemberExternalIds,
    // Someone this apply already archives (for example a PCO terminal state)
    // is not left for the first sync.
    excludedIndividualIds: new Set(plan.archive.map((action) => action.individualId)),
  });
  const suggestions = pendingSuggestionsByIndividual(plan);
  const rows = classifyUnlinkedRegulars({
    individuals: acquired.individuals,
    personLinks,
    directorySnapshot: acquired.directorySnapshot,
    memberExternalIds: acquired.seenMemberExternalIds,
    matchReviewState,
  });
  plan.unmatchedLocalRegulars = rows.filter(row => !suggestions.has(row.individualId));
  const conditional = rows.filter(row => suggestions.has(row.individualId)).map(row => ({
    ...row, pendingExternalIds: [...suggestions.get(row.individualId)].sort(),
  }));
  if (conditional.length) plan.conditionalNotFoundRegulars = conditional;
}

function readAllActiveLists(acquired, memberIdsByBatch) {
  const enabled = acquired.allBatches.filter(batch => batch.enabled);
  return acquired.provider === 'planning_center' && acquired.batchId === null &&
    acquired.trigger !== 'authority_switch' && enabled.length > 0 && acquired.batches.length === enabled.length &&
    enabled.every(batch => batch.source && !batch.draftSource && !batch.needsSourceReview &&
      memberIdsByBatch.has(batch.id)) && acquired.batches.every(batch => !batch.effectiveSourceIsDraft);
}

function computeProjectedPlan(acquired, correction, matcherResult, effectiveReviewState) {
  const linkedPeople = acquired.linkedPeople || [];
  const planningPeople = [...acquired.snapshot.people, ...acquired.ineligibleMemberPeople, ...linkedPeople];
  const projectedLinks = new Map(correction.projectedLinks.map(link => [link.externalPersonId, link.individualId]));
  const automaticLinks = acquired.automaticLinks && new Map([...acquired.automaticLinks]
    .filter(([id, localId]) => projectedLinks.get(id) === localId));
  const supplementalLinks = linkedPeople.filter(person => automaticLinks.has(person.id)).map(person => ({
    externalPersonId: person.id, individualId: automaticLinks.get(person.id),
  }));
  let plan = acquired.deps.computePeopleSyncPlan({
    provider: acquired.provider,
    externalPeople: planningPeople,
    externalFamilies: acquired.snapshot.families,
    householdPeople: [...planningPeople, ...acquired.contextPeople],
    localPeople: acquired.individuals,
    localFamilies: acquired.families,
    automaticLinks,
    householdVetoIds: acquired.householdVetoIds,
    matcher: { ...matcherResult, linked: [...(matcherResult.linked || []), ...supplementalLinks] },
    batches: acquired.batches,
    allBatches: acquired.allBatches,
    eligibleByBatch: acquired.eligibleByBatch,
    memberIdsByBatch: acquired.memberIdsByBatch,
    settings: acquired.settings,
    completeActiveListUnion: acquired.completeActiveListUnion,
    authoritative: acquired.authoritative,
    activeAuthority: acquired.activeAuthority,
    trigger: acquired.trigger,
    personLinks: correction.projectedLinks.map((link) => ({
      externalPersonId: link.externalPersonId,
      individualId: link.individualId,
    })),
    familyLinks: acquired.familyLinks,
    snapshot: {
      fetchedAt: acquired.snapshot.fetchedAt,
      watermark: acquired.snapshot.watermark,
      mode: acquired.snapshot.mode,
      complete: acquired.snapshot.complete,
    },
    familyConflicts: [],
    gatheringMemberships: acquired.gatheringMemberships,
    reconciliationKeeps: acquired.reconciliationKeeps || [],
    localHouseholdExternalIds: acquired.localHouseholdExternalIds || new Set(),
    savedHouseholdExternalIds: acquired.protectedPreferences,
    confirmedMultiple: acquired.confirmedMultiple,
    rememberedPlacements: acquired.rememberedPlacements,
  });
  appendDeferredCorrectionRows(plan, correction.unlinkedExternalIds);

  if (acquired.directorySnapshot && canReviewOutsideSources(acquired) && !acquired.settings.authoritativeRulesConfirmed) {
    plan = addOutsideSourceArchiveProposals(plan, {
      directorySnapshot: acquired.directorySnapshot, individuals: acquired.individuals,
      personLinks: correction.projectedLinks, matchReviewState: effectiveReviewState,
      memberExternalIds: acquired.seenMemberExternalIds,
      sourceNames: acquired.batches.map((batch) => batch.effectiveSource.name),
    });
  }
  if (automaticLinks && acquired.settings.authoritativeRulesConfirmed) {
    const linked = new Set(automaticLinks.values());
    const activeLinkedRegularCount = acquired.individuals.filter(person =>
      linked.has(person.id) && person.isActive && person.peopleType === 'regular').length;
    plan = holdUnsafeArchives(plan, {
      activeLinkedRegularCount, syncEnabled: acquired.settings.syncEnabled !== false,
      allSourcesHealthy: acquired.completeActiveListUnion &&
        !unconfirmedEmptyListIds(acquired.memberIdsByBatch, acquired.emptyReadPendingByBatch).length,
    }).plan;
  }
  if (classifiesNotFoundRegulars(acquired)) addNotFoundRegulars(plan, acquired, correction.projectedLinks, effectiveReviewState);
  // Signed in the digest: a setup-review token never verifies against an
  // ordinary manual plan (or vice versa), and apply confirms the rules only
  // for this review.
  if (acquired.trigger === 'setup_review') plan.reviewTrigger = 'setup_review';

  const externalPeople = [...planningPeople, ...acquired.contextPeople];
  const displayedIds = new Set(externalPeople.map((person) => String(person.id)));
  const outsideIds = new Set([
    ...plan.archive.filter((action) => action.reason === 'outside_all_sync_sources').map((action) => action.externalPersonId),
    ...plan.unmatchedLocalRegulars.map((action) => action.externalPersonId).filter(Boolean),
    ...(plan.linkedOffListPreview || []).map((row) => row.externalPersonId),
  ]);
  for (const person of acquired.directorySnapshot?.people || []) {
    if (outsideIds.has(String(person.id)) && !displayedIds.has(String(person.id))) externalPeople.push(person);
  }
  const sourceExternalIds = decisionScopeExternalIds(acquired.eligibleByBatch, {
    batchId: acquired.batchId,
    authoritySwitch: acquired.trigger === 'authority_switch',
  });
  plan.reviewContext = buildReviewContext({
    plan,
    externalPeople,
    externalFamilies: acquired.snapshot.families,
    completeSnapshot: acquired.snapshot.complete === true,
    localPeople: acquired.individuals,
    localFamilies: acquired.families,
    basePersonLinks: acquired.personLinks,
    projectedPersonLinks: correction.projectedLinks,
    baseExclusions: acquired.matchReviewState?.exclusions || [],
    projectedExclusions: effectiveReviewState.exclusions,
    baseHolds: acquired.matchReviewState?.holds || [],
    projectedHolds: effectiveReviewState.holds,
    sourceExternalIds,
    decisionScopeExternalIds: sourceExternalIds,
    linkCorrections: correction.corrections,
    batches: acquired.batches,
    eligibleByBatch: acquired.eligibleByBatch,
  });
  return { plan, externalPeople };
}

function projectPipelineLinkCorrections(acquired, linkCorrections = {}) {
  return validateAndProjectLinkCorrections({
    rawCorrections: linkCorrections,
    baseLinks: acquired.personLinks,
    sourceExternalIds: decisionScopeExternalIds(acquired.eligibleByBatch, {
      batchId: acquired.batchId,
      authoritySwitch: acquired.trigger === 'authority_switch',
    }),
    localIndividualIds: new Set(acquired.individuals.map(({ id }) => Number(id))),
  });
}

function computePipelineProjection(acquired, { linkCorrections = {}, householdChoices = {} } = {}) {
  const edits = canonicalHouseholdChoices(householdChoices);
  if (Object.keys(edits).length && Object.keys(linkCorrections || {}).length) {
    throw new Error('Review person-link corrections and household choices separately.');
  }
  const correction = projectPipelineLinkCorrections(acquired, linkCorrections);
  const effectiveReviewState = applyCorrectionReviewState(acquired.matchReviewState, correction);
  const projected = projectHouseholdChoices({ ...acquired, personLinks: correction.projectedLinks }, edits);
  // Household validation follows the projected identity, while the local
  // identity digest must still describe the actual pre-apply identity links.
  projected.personLinks = acquired.personLinks;
  const matcherResult = matchProjectedPeople(projected, correction, effectiveReviewState);
  const { plan, externalPeople } = computeProjectedPlan(projected, correction, matcherResult, effectiveReviewState);
  return { ...projected, externalPeople, correction, effectiveReviewState, matcherResult,
    plan: decorateHouseholdChoicePlan(plan, projected) };
}

async function runPipelineBody(input, { linkCorrections = {} } = {}) {
  const acquired = await acquirePipelineState(input);
  return computePipelineProjection(acquired, { linkCorrections });
}

// ─── buildReview ─────────────────────────────────────────────────────────────
//
// Always uses a full snapshot for onboarding, manual, "review & sync", and
// (via previewAuthoritySwitch) authority switching. Never applies anything,
// never increments missing counters — a pure preview, however many times
// it is called.
async function buildReview({
  churchId, provider, batchId = null, trigger, forceFull, linkCorrections = {}, signal,
} = {}, overrides = {}) {
  void forceFull; // accepted for interface parity; buildReview is always a full-snapshot preview.
  const deps = mergeDeps(overrides);
  assertChurchId(churchId);
  assertProvider(provider);
  if (!BUILD_REVIEW_TRIGGERS.has(trigger)) {
    throw new OrchestratorError('SYNC_TRIGGER_INVALID', `Invalid buildReview trigger: ${trigger}`, 400);
  }

  if (trigger === 'setup_review') assertSetupReviewScope({ provider, batchId });
  const pre = await loadPreconditions({ churchId, provider, batchId, deps });
  if (trigger === 'setup_review') assertSetupReviewAuthority(pre.authorityState);
  assertPeopleSyncEnabled(pre.settings);
  const reviewedBatch = batchId !== null && batchId !== undefined
    ? pre.batches.find((candidate) => String(candidate.id) === String(batchId))
    : pre.batches[0];
  assertOperationalBatch(assertBatchReviewable, reviewedBatch, pre.authorityState.active);
  const connectionExpectation = connectionExpectationFor(provider, pre.connectionGeneration);
  const reviewBatches = effectiveManualReviewBatches(pre.batches, provider, batchId);
  const reviewSourceSet = isIntegrationReview(provider, batchId) ? integrationSourceSetFor(reviewBatches) : null;
  const batchConfigurationExpectation = reviewBatchConfiguration(pre, provider, reviewBatches, batchId);
  const authoritative = true;
  const activeAuthority = provider;

  const run = await deps.startRun({ churchId, provider, batchId, trigger, fetchMode: 'full' });
  try {
    const body = await runPipelineBody(pipelineInputFromPreconditions(pre, {
      churchId, provider, trigger, mode: 'full', watermark: undefined,
      batchId, authoritative, activeAuthority, batches: reviewBatches, connectionExpectation, signal,
    }), { linkCorrections });

    body.plan.sourceContext = reviewedSourceContext(
      provider, pre.batches, batchId, body.sourceProvenance, pre.connectionGeneration,
      reviewSourceSet, batchConfigurationExpectation,
    );
    assertSyncActive(signal);
    await deps.replacePendingIdentityObservations(churchId, provider, body.pendingIdentityObservations);
    const planDigest = deps.digestPlan(body.plan);
    const reviewToken = deps.createReviewToken({
      operationKind: 'people_sync',
      churchId, provider, batchId, planDigest, expiresInSeconds: REVIEW_TOKEN_TTL_SECONDS,
    });

    await deps.finishRun({
      churchId, provider, runId: run.id, status: 'review_required',
      counts: countsFromPlan(body.plan), externalWatermark: null, sourceProvenance: body.sourceProvenance,
    });

    return {
      runId: run.id,
      reviewToken,
      decisionContractVersion: DECISION_CONTRACT_VERSION,
      summary: summarizePlan(body.plan),
      coverage: reviewCoverage(body),
      plan: sanitizePlanForReview(body.plan, body.externalPeople, body.individuals, body.snapshot.families, body.families, body.familyLinks),
      snapshot: { fetchedAt: body.plan.snapshot.fetchedAt, mode: body.plan.snapshot.mode },
    };
  } catch (err) {
    await safeFailRun(deps, { churchId, provider, runId: run.id, error: err });
    throw err;
  }
}

// Rebuilds the unsigned base and corrected projections from one acquired
// provider/local snapshot. The base token must still describe that snapshot
// before any submitted correction is validated or signed. Unlike buildReview,
// this interactive edit preview deliberately creates no audit run.
async function previewLinkCorrections({
  churchId, provider, batchId = null, baseReviewToken, linkCorrections, householdChoices = {}, signal,
  trigger: requestedTrigger,
} = {}, overrides = {}) {
  const deps = mergeDeps(overrides);
  assertChurchId(churchId);
  assertProvider(provider);
  const trigger = reviewedTrigger(requestedTrigger);
  if (trigger === 'setup_review') assertSetupReviewScope({ provider, batchId });

  const pre = await loadPreconditions({ churchId, provider, batchId, deps });
  if (trigger === 'setup_review') assertSetupReviewAuthority(pre.authorityState);
  assertPeopleSyncEnabled(pre.settings);
  const reviewedBatch = batchId === null ? pre.batches[0]
    : pre.batches.find((candidate) => String(candidate.id) === String(batchId));
  assertOperationalBatch(assertBatchReviewable, reviewedBatch, pre.authorityState.active);
  const reviewBatches = effectiveManualReviewBatches(pre.batches, provider, batchId);
  const reviewSourceSet = isIntegrationReview(provider, batchId) ? integrationSourceSetFor(reviewBatches) : null;
  const acquired = await acquirePipelineState(pipelineInputFromPreconditions(pre, {
    churchId, provider, batchId, trigger, mode: 'full', watermark: undefined,
    authoritative: true, activeAuthority: provider, batches: reviewBatches, signal,
  }));
  const sourceContext = reviewedSourceContext(
    provider, pre.batches, batchId, acquired.sourceProvenance, pre.connectionGeneration,
    reviewSourceSet, reviewBatchConfiguration(pre, provider, acquired.batches, batchId),
  );

  const base = computePipelineProjection(acquired, { linkCorrections: {} });
  base.plan.sourceContext = sourceContext;
  const baseDigest = deps.digestPlan(base.plan);
  const baseVerification = deps.verifyReviewToken(baseReviewToken, {
    operationKind: 'people_sync', churchId, provider, batchId, planDigest: baseDigest,
  });
  if (!baseVerification.ok) {
    throw new OrchestratorError(
      baseVerification.code,
      reviewTokenErrorMessage(baseVerification.code),
      reviewTokenErrorStatus(baseVerification.code)
    );
  }

  const rootReviewTokenDigest = baseVerification.payload?.rootReviewTokenDigest ||
    deps.digestReviewToken(baseReviewToken);
  if (await deps.isReviewTokenApplied({
    churchId, provider, reviewToken: baseReviewToken, rootReviewTokenDigest,
  })) {
    throw new OrchestratorError(
      'SYNC_REVIEW_ALREADY_APPLIED',
      'This review has already been applied. Refresh before previewing another correction.',
      409
    );
  }

  let corrected;
  try {
    corrected = computePipelineProjection(acquired, { linkCorrections, householdChoices });
  } catch (selectionErr) {
    throw new OrchestratorError('SYNC_SELECTIONS_INVALID', selectionErr.message, 400);
  }
  corrected.plan.sourceContext = sourceContext;
  const correctedDigest = deps.digestPlan(corrected.plan);
  const reviewToken = deps.createReviewToken({
    operationKind: 'people_sync', churchId, provider, batchId, planDigest: correctedDigest,
    basePlanDigest: baseDigest,
    rootReviewTokenDigest,
    expiresInSeconds: REVIEW_TOKEN_TTL_SECONDS,
  });

  return {
    reviewToken,
    decisionContractVersion: DECISION_CONTRACT_VERSION,
    summary: summarizePlan(corrected.plan),
    coverage: reviewCoverage(corrected),
    plan: sanitizePlanForReview(
      corrected.plan, corrected.externalPeople, corrected.individuals,
      corrected.snapshot.families, corrected.families, corrected.familyLinks
    ),
    snapshot: { fetchedAt: corrected.plan.snapshot.fetchedAt, mode: corrected.plan.snapshot.mode },
  };
}

async function previewHouseholdChoices(input = {}, overrides = {}) {
  if (input.provider !== 'planning_center') {
    throw new OrchestratorError('SYNC_SELECTIONS_INVALID', 'Household choices are available for Planning Center only.', 400);
  }
  return previewLinkCorrections({ ...input, linkCorrections: {} }, overrides);
}

// ─── previewAuthoritySwitch ──────────────────────────────────────────────────
//
// Stages the switch (beginAuthoritySwitch sets pending_authority_provider)
// and builds a full reconciliation review AS IF `provider` were already
// authoritative (authoritative: true, activeAuthority: provider), even
// though people_sync_settings.authority_provider itself does not flip
// until a later applyReviewed call succeeds and activates it inside the
// same transaction as the reviewed reconciliation.
// Always review-only — never applies anything, never touches presence
// counters.
function assertSyncActive(signal) {
  if (signal?.aborted) {
    throw new OrchestratorError(
      'SYNC_ROUTE_TIMEOUT',
      'The sync operation timed out while preparing the review.',
      503
    );
  }
}

async function previewAuthoritySwitch({
  churchId,
  provider,
  authorityPreviewId = randomUUID(),
  signal = null,
} = {}, overrides = {}) {
  const deps = mergeDeps(overrides);
  assertChurchId(churchId);
  assertProvider(provider);
  if (typeof authorityPreviewId !== 'string' || authorityPreviewId.length === 0 || authorityPreviewId.length > 200) {
    throw new OrchestratorError('SYNC_AUTHORITY_PREVIEW_INVALID', 'A valid authority preview ID is required', 400);
  }

  // Validate preconditions BEFORE staging the switch: if the church isn't
  // connected, has no enabled batches, etc., we must not leave
  // pending_authority_provider set with no review token ever issued — that
  // would be confusing, lingering state for a preview that never happened.
  const pre = await loadPreconditions({ churchId, provider, batchId: null, deps });
  const connectionExpectation = connectionExpectationFor(provider, pre.connectionGeneration);
  const reviewBatches = effectiveAuthorityReviewBatches(pre.batches);
  const authoritySourceSet = authoritySourceSetFor(reviewBatches);
  const batchConfigurationExpectation = batchRepository.buildPlanAffectingBatchConfigurationExpectation(
    reviewBatches,
    { requireExactSet: true }
  );
  // beginAuthoritySwitch is the source of truth for the resulting pending
  // state — it does NOT always set pending to `provider` (e.g. re-previewing
  // the CURRENT active authority clears pending back to null; see
  // authority.js). Never assume/echo `provider` here.
  let authorityState = null;
  let stagedThisPreview = false;
  let run = null;
  try {
    // A route timeout can win while loadPreconditions is still completing.
    // Check on both sides of beginAuthoritySwitch so every ordering is safe:
    // canceled-before-stage never stages; canceled-during-stage enters the
    // catch below and conditionally removes only this exact intent.
    assertSyncActive(signal);
    authorityState = await deps.beginAuthoritySwitch(churchId, provider, authorityPreviewId);
    stagedThisPreview = authorityState.pending === provider;
    assertSyncActive(signal);
    run = await deps.startRun({ churchId, provider, batchId: null, trigger: 'authority_switch', fetchMode: 'full' });
    assertSyncActive(signal);
    const body = await runPipelineBody(pipelineInputFromPreconditions(pre, {
      churchId, provider, trigger: 'authority_switch', mode: 'full', watermark: undefined,
      batchId: null, authoritative: true, activeAuthority: provider, batches: reviewBatches,
      connectionExpectation, signal,
    }));
    assertSyncActive(signal);

    body.plan.sourceContext = reviewedSourceContext(
      provider, reviewBatches, null, body.sourceProvenance, pre.connectionGeneration,
      authoritySourceSet, batchConfigurationExpectation,
    );
    await deps.replacePendingIdentityObservations(churchId, provider, body.pendingIdentityObservations);
    if (stagedThisPreview) body.plan.authorityPreviewId = authorityPreviewId;
    const planDigest = deps.digestPlan(body.plan);
    const reviewToken = deps.createReviewToken({
      operationKind: 'authority_switch',
      churchId, provider, batchId: null, planDigest, expiresInSeconds: REVIEW_TOKEN_TTL_SECONDS,
    });

    await deps.finishRun({
      churchId, provider, runId: run.id, status: 'review_required',
      counts: countsFromPlan(body.plan), externalWatermark: null, sourceProvenance: body.sourceProvenance,
    });
    assertSyncActive(signal);

    return {
      runId: run.id,
      reviewToken,
      decisionContractVersion: DECISION_CONTRACT_VERSION,
      summary: summarizePlan(body.plan),
      coverage: reviewCoverage(body),
      plan: sanitizePlanForReview(body.plan, body.externalPeople, body.individuals, body.snapshot.families, body.families, body.familyLinks),
      snapshot: { fetchedAt: body.plan.snapshot.fetchedAt, mode: body.plan.snapshot.mode },
      authority: authorityState,
      authorityPreviewId: stagedThisPreview ? authorityPreviewId : null,
    };
  } catch (err) {
    if (run) await safeFailRun(deps, { churchId, provider, runId: run.id, error: err });
    if (stagedThisPreview) {
      try {
        await deps.cancelAuthoritySwitch(churchId, provider, authorityPreviewId);
      } catch (cancelErr) {
        logger.warn(
          `peopleSync orchestrator: failed to clear authority preview ${authorityPreviewId} for church ${churchId}: ${cancelErr.message}`
        );
      }
    }
    throw err;
  }
}

function reviewTokenErrorStatus(code) {
  return code === 'SYNC_REVIEW_INVALID' ? 400 : 409;
}

function reviewTokenErrorMessage(code) {
  if (code === 'SYNC_PLAN_STALE') return 'The reviewed plan is out of date; fetch a fresh review before applying.';
  if (code === 'SYNC_REVIEW_EXPIRED') return 'This review has expired; fetch a fresh review before applying.';
  return 'This review token is invalid.';
}

// ─── applyReviewed ───────────────────────────────────────────────────────────
//
// Re-fetches a fresh full snapshot and rebuilds the plan under the SAME
// authoritative provider stance the reviewed plan used. Ordinary applies
// require `provider` to remain active; authority-switch applies use the
// pending provider staged by beginAuthoritySwitch. It then verifies
// the caller's token against the FRESH digest, validates selections, then
// applies inside apply.js's one critical transaction.
//
// IMPORTANT: once applyPeopleSyncPlan has committed, real church data has
// already been durably mutated (people created/archived/linked). Nothing
// after that point may ever cause this run's audit record to read
// 'failed' — that would misrepresent a successful import/archive as
// having not happened. Authority activation is committed inside that same
// apply transaction; only finishRun remains after it returns.
async function applyReviewed({
  churchId, provider, batchId = null, reviewToken, selections = {}, userId, onCriticalCommit = null,
  operationKind: requestedOperationKind, reviewTrigger: requestedReviewTrigger, signal,
} = {}, overrides = {}) {
  const deps = mergeDeps(overrides);
  assertChurchId(churchId);
  assertProvider(provider);
  if (requestedOperationKind !== undefined && !['people_sync', 'authority_switch'].includes(requestedOperationKind)) {
    throw new OrchestratorError('SYNC_REVIEW_INVALID', 'This sync operation is invalid.', 400);
  }
  const reviewTrigger = reviewedTrigger(requestedReviewTrigger);
  const isSetupReview = reviewTrigger === 'setup_review';
  if (isSetupReview && requestedOperationKind === 'authority_switch') {
    throw new OrchestratorError('SYNC_REVIEW_INVALID', 'A setup review is not an authority switch.', 400);
  }
  if (isSetupReview) assertSetupReviewScope({ provider, batchId });
  if (typeof reviewToken !== 'string' || reviewToken.length === 0) {
    throw new OrchestratorError('SYNC_REVIEW_INVALID', 'A review token is required', 400);
  }
  const linkCorrections = selections?.linkCorrections === undefined
    ? {}
    : selections.linkCorrections;
  const householdChoices = selections?.householdChoices === undefined ? {} : selections.householdChoices;

  const pre = await loadPreconditions({ churchId, provider, batchId, deps });
  if (isSetupReview) assertSetupReviewAuthority(pre.authorityState);
  const connectionExpectation = connectionExpectationFor(provider, pre.connectionGeneration);
  const isAuthoritySwitch = !isSetupReview && requestedOperationKind !== 'people_sync' && batchId === null &&
    pre.authorityState.pending === provider;
  if (requestedOperationKind === 'authority_switch' && !isAuthoritySwitch) {
    throw new OrchestratorError('SYNC_REVIEW_INVALID', 'There is no matching pending authority switch.', 400);
  }
  if (!isAuthoritySwitch) assertPeopleSyncEnabled(pre.settings);
  const reviewBatches = isAuthoritySwitch
    ? effectiveAuthorityReviewBatches(pre.batches)
    : effectiveManualReviewBatches(pre.batches, provider, batchId);
  const authoritySourceSet = isAuthoritySwitch ? authoritySourceSetFor(reviewBatches)
    : isIntegrationReview(provider, batchId) ? integrationSourceSetFor(reviewBatches) : null;
  const sourcePromotions = isAuthoritySwitch
    ? authoritySourceSet.promotions
    : reviewBatches.filter((batch) => batch.effectiveSourceIsDraft).map(toSourcePromotion);
  const operationKind = isAuthoritySwitch ? 'authority_switch' : 'people_sync';
  const reviewedBatch = batchId !== null && batchId !== undefined
    ? pre.batches.find((candidate) => String(candidate.id) === String(batchId))
    : pre.batches[0];
  if (!isAuthoritySwitch) {
    assertOperationalBatch(assertBatchReviewable, reviewedBatch, pre.authorityState.active);
  }
  const pendingAuthorityIntent = isAuthoritySwitch
    ? await deps.getAuthorityPreviewIntent(churchId)
    : null;
  const authorityPreviewId = pendingAuthorityIntent?.provider === provider
    ? pendingAuthorityIntent.authorityPreviewId
    : null;
  const authoritative = true;
  const activeAuthority = provider;
  const trigger = isAuthoritySwitch ? 'authority_switch' : reviewTrigger;
  const authorityExpectation = {
    active: pre.authorityState.active,
    pending: pre.authorityState.pending,
    ...(isAuthoritySwitch ? { authorityPreviewId } : {}),
  };
  const sourceExpectations = sourceExpectationsFor(reviewBatches);
  const batchConfigurationExpectation = isAuthoritySwitch
    ? batchRepository.buildPlanAffectingBatchConfigurationExpectation(reviewBatches, { requireExactSet: true })
    : reviewBatchConfiguration(pre, provider, reviewBatches, batchId);
  const run = await deps.startRun({ churchId, provider, batchId, trigger, fetchMode: 'full' });

  // Everything that can still legitimately fail THIS run (fetch,
  // local-state loading, matching, plan computation, stale-token
  // detection, selection validation, and the apply itself) is caught here
  // and reported through failRun — apply is never reached once any of it
  // has failed. Once applyPeopleSyncPlan below returns successfully, we
  // exit this try/catch entirely; see the best-effort tail beneath it.
  let body;
  let applyResult;
  try {
    const acquired = await acquirePipelineState(pipelineInputFromPreconditions(pre, {
      churchId, provider, trigger, mode: 'full', watermark: undefined,
      batchId, authoritative, activeAuthority, batches: reviewBatches, connectionExpectation, signal,
    }));

    try {
      projectPipelineLinkCorrections(acquired, linkCorrections);
      projectHouseholdChoices(acquired, canonicalHouseholdChoices(householdChoices));
      if (Object.keys(householdChoices || {}).length && Object.keys(linkCorrections || {}).length) {
        throw new Error('Review person-link corrections and household choices separately.');
      }
    } catch (selectionErr) {
      const base = computePipelineProjection(acquired, { linkCorrections: {} });
      base.plan.sourceContext = reviewedSourceContext(
        provider, reviewBatches, batchId, base.sourceProvenance, pre.connectionGeneration,
        authoritySourceSet, batchConfigurationExpectation,
      );
      if (isAuthoritySwitch && authorityPreviewId) base.plan.authorityPreviewId = authorityPreviewId;
      const lineageVerification = deps.verifyReviewTokenLineage(reviewToken, {
        operationKind,
        churchId,
        provider,
        batchId,
        basePlanDigest: deps.digestPlan(base.plan),
      });
      if (!lineageVerification.ok) {
        throw new OrchestratorError(
          lineageVerification.code,
          reviewTokenErrorMessage(lineageVerification.code),
          reviewTokenErrorStatus(lineageVerification.code)
        );
      }
      throw new OrchestratorError('SYNC_SELECTIONS_INVALID', selectionErr.message, 400);
    }

    body = computePipelineProjection(acquired, { linkCorrections, householdChoices });

    body.plan.sourceContext = reviewedSourceContext(
      provider, reviewBatches, batchId, body.sourceProvenance, pre.connectionGeneration,
      authoritySourceSet, batchConfigurationExpectation,
    );
    if (isAuthoritySwitch && authorityPreviewId) body.plan.authorityPreviewId = authorityPreviewId;
    const planDigest = deps.digestPlan(body.plan);
    const verification = deps.verifyReviewToken(reviewToken, {
      operationKind, churchId, provider, batchId, planDigest,
    });
    if (!verification.ok) {
      throw new OrchestratorError(verification.code, reviewTokenErrorMessage(verification.code), reviewTokenErrorStatus(verification.code));
    }

    const notFoundContext = notFoundContextFor(body);
    try {
      deps.validateSelections(body.plan, selections, notFoundContext);
    } catch (selectionErr) {
      throw selectionsError(selectionErr);
    }

    // 8. apply — the last step that may still cause this run to be
    // recorded as failed.
    assertSyncActive(signal);
    applyResult = await deps.applyPeopleSyncPlan({
      churchId, provider, plan: body.plan, selections, userId, runId: run.id,
      archiveEvidence: { memberIdsByBatch: body.memberIdsByBatch, lifecycleStates: body.lifecycleStates, readTokens: body.readTokens,
        confirmedUnion: body.completeActiveListUnion && body.settings?.authoritativeRulesConfirmed },
      pendingIdentityObservations: body.pendingIdentityObservations,
      activateAuthority: isAuthoritySwitch,
      authorityPreviewId,
      reviewedApply: {
        operationKind,
        reviewToken,
        planDigest,
        batchId,
        verifyReviewToken: deps.verifyReviewToken,
      },
      sourcePromotions,
      authorityExpectation,
      sourceExpectations,
      batchConfigurationExpectation,
      connectionExpectation,
      requireConnection: true,
      notFoundContext,
    });
  } catch (err) {
    const transactionalCodes = new Set([
      'SYNC_REVIEW_INVALID', 'SYNC_REVIEW_EXPIRED', 'SYNC_PLAN_STALE', 'SYNC_REVIEW_ALREADY_APPLIED',
      'SYNC_NOT_CONNECTED',
    ]);
    const reportedError = !(err instanceof OrchestratorError) && transactionalCodes.has(err?.code)
      ? new OrchestratorError(
        err.code,
        err.message || reviewTokenErrorMessage(err.code),
        Number.isInteger(err.status) ? err.status
          : err.code === 'SYNC_NOT_CONNECTED' ? 409 : reviewTokenErrorStatus(err.code)
      )
      : err;
    await safeFailRun(deps, { churchId, provider, runId: run.id, error: reportedError });
    throw reportedError;
  }

  // This synchronous handoff lets the HTTP authority route distinguish a
  // timeout in optional post-commit work from a failed critical apply. A
  // broken observer must never relabel or undo the committed transaction.
  if (typeof onCriticalCommit === 'function') {
    try {
      onCriticalCommit({ runId: run.id, status: 'applied' });
    } catch (callbackError) {
      logger.warn(
        `peopleSync orchestrator: post-commit observer failed for church ${churchId} run ${run.id}: ${safeErrorMessage(callbackError)}`
      );
    }
  }

  const {
    refreshRequired: providerRefreshRequired,
    ...providerExtraCounts
  } = await safeSyncProviderExtras(deps, { churchId, provider, runId: run.id });
  applyResult = { ...applyResult, ...providerExtraCounts };

  // 9. classify and finish the audit run — see finishAppliedRun's own
  // header note for why this is one guarded block rather than a bare
  // mergeAppliedCounts()/finishRun() pair.
  const { status, refreshRequired: auditRefreshRequired } = await finishAppliedRun(deps, {
    churchId, provider, runId: run.id, plan: body.plan, applyResult,
    externalWatermark: null, sourceProvenance: body.sourceProvenance, reviewRequiredWhenHeld: false,
  });

  const refreshRequired = isAuthoritySwitch && (providerRefreshRequired || auditRefreshRequired);
  return {
    runId: run.id, status, applied: applyResult, summary: safeSummarizePlan({ churchId, runId: run.id }, body.plan),
    ...(refreshRequired ? {
      refreshRequired: true,
      message: 'Authority applied; refresh status.',
    } : {}),
  };
}

// ─── runUnattended ───────────────────────────────────────────────────────────
//
// Permitted only when `provider` is the church's current active authority.
// Applies deterministic links, additions, managed updates, reactivations,
// and provenance-safe gathering changes. It accepts only deterministic
// identity suggestions and signed creations; ambiguous or previously held
// identities are explicitly deferred. Archive, household, family rename and
// legacy gathering-removal proposals are never selected on this path.
// Whenever any held-review bucket is non-empty, the run is marked review_required
// (with its pending counts) instead of applied, and notifyReviewRequired is
// called so admins learn about it later (a scheduled run has nobody
// watching in real time — unlike buildReview/applyReviewed, which are
// always interactive, so they never call notifyReviewRequired themselves).
async function runUnattended({ churchId, provider, batchId, forceFull = false, trigger = 'scheduled' } = {}, overrides = {}) {
  void forceFull; // Provider-owned sources have only a complete full-snapshot contract.
  const deps = mergeDeps(overrides);
  assertChurchId(churchId);
  assertProvider(provider);
  if (batchId === null || batchId === undefined) {
    throw new OrchestratorError('SYNC_BATCH_REQUIRED', 'runUnattended requires a batchId', 400);
  }
  if (!UNATTENDED_TRIGGERS.has(trigger)) {
    throw new OrchestratorError('SYNC_TRIGGER_INVALID', `Invalid runUnattended trigger: ${trigger}`, 400);
  }

  const pre = await loadPreconditions({ churchId, provider, batchId, deps });
  assertPeopleSyncEnabled(pre.settings);
  const targetBatch = pre.batches.find((candidate) => String(candidate.id) === String(batchId));
  assertOperationalBatch(assertBatchRunnable, targetBatch, pre.authorityState.active);
  const connectionExpectation = connectionExpectationFor(provider, pre.connectionGeneration);
  if (pre.authorityState.active !== provider) {
    throw new OrchestratorError(
      'SYNC_AUTHORITY_MISMATCH',
      `Provider "${provider}" is not the active people-sync authority for this church`,
      409
    );
  }
  if (!(await deps.getUnattendedProviderEnabled(churchId, provider))) {
    throw new OrchestratorError(
      'SYNC_UNATTENDED_DISABLED',
      `Unattended ${provider === 'planning_center' ? 'Planning Center' : provider} sync is disabled for this church`,
      409
    );
  }

  if (pre.batches.some((batch) => batch.draftSource)) {
    throw new OrchestratorError('SYNC_SOURCE_REVIEW_REQUIRED', 'A source selection draft must be reviewed before unattended sync can run', 409);
  }
  if (pre.batches.some((batch) => !batch.source)) {
    throw new OrchestratorError('SYNC_SOURCE_SELECTION_REQUIRED', 'Every enabled batch needs a sync source before unattended sync can run', 409);
  }
  const mode = 'full';
  const unattendedBatches = effectiveReviewBatches(pre.batches, null);
  const authorityExpectation = { active: pre.authorityState.active, pending: pre.authorityState.pending };
  const sourceExpectations = sourceExpectationsFor(unattendedBatches);
  const batchConfigurationExpectation = batchRepository.buildPlanAffectingBatchConfigurationExpectation(unattendedBatches, {
    requireExactSet: provider === 'planning_center' && typeof pre.adapter.fetchLinkedSnapshot === 'function',
  });

  const run = await deps.startRun({ churchId, provider, batchId, trigger, fetchMode: mode });

  // Same principle as applyReviewed: once applyPeopleSyncPlan below has
  // committed, real church data has already been mutated, so nothing
  // after it may cause this run to be recorded 'failed' — see the
  // best-effort tail beneath this try/catch.
  let body;
  let applyResult;
  try {
    body = await runPipelineBody(pipelineInputFromPreconditions(pre, {
      churchId, provider, trigger,
      batchId: null, authoritative: true, activeAuthority: provider, batches: unattendedBatches,
      connectionExpectation,
    }));

    body.plan.sourceContext = reviewedSourceContext(
      provider, pre.batches, null, body.sourceProvenance, pre.connectionGeneration,
      null, batchConfigurationExpectation,
    );
    const confirmedUnion = body.completeActiveListUnion && body.settings?.authoritativeRulesConfirmed;
    // No signed digest constrains an unattended plan, so it can still drop
    // the actions apply could not verify without recorded list membership.
    if (provider === 'planning_center' && body.membershipRecorded === false) {
      body.plan = holdActionsWithoutMembership(body.plan, { confirmedUnion });
    }

    // 8. Apply safe unattended actions. Deterministic matches and signed
    // additions are accepted. Ambiguities are deferred. The transaction
    // revalidates established-link automatic actions before applying them.
    applyResult = await deps.applyPeopleSyncPlan({
      churchId, provider, plan: body.plan, runId: run.id,
      archiveEvidence: { memberIdsByBatch: body.memberIdsByBatch, lifecycleStates: body.lifecycleStates, readTokens: body.readTokens,
        confirmedUnion },
      unattended: true,
      selections: {
        decisionContractVersion: 2,
        identityDecisions: unattendedIdentityDecisions(body.plan),
      }, userId: null,
      pendingIdentityObservations: body.pendingIdentityObservations,
      authorityExpectation, sourceExpectations,
      batchConfigurationExpectation,
      connectionExpectation,
      requireConnection: true,
    });
  } catch (err) {
    await safeFailRun(deps, { churchId, provider, runId: run.id, error: err });
    throw err;
  }

  const {
    refreshRequired: _providerRefreshRequired,
    ...providerExtraCounts
  } = await safeSyncProviderExtras(deps, { churchId, provider, runId: run.id });
  // Scheduled callers have no stale Apply action to clear; their durable run
  // counts retain the provider-refresh failure for later administrator review.
  void _providerRefreshRequired;
  applyResult = { ...applyResult, ...providerExtraCounts };

  // 9. classify and finish the audit run — see finishAppliedRun's own
  // header note for why this is one guarded block rather than a bare
  // hasHeldItems()/mergeAppliedCounts()/finishRun() sequence.
  const { status, counts } = await finishAppliedRun(deps, {
    churchId, provider, runId: run.id, plan: body.plan, applyResult,
    externalWatermark: null, sourceProvenance: body.sourceProvenance, reviewRequiredWhenHeld: true,
  });

  if (status === 'review_required') {
    try {
      // Held-bucket counts only (see HELD_REVIEW_BUCKETS) — note all five
      // are currently church-wide/batch-invariant in practice (matching/
      // unmatched-local review does not vary per batch today), which is
      // what makes per-provider (not per-batch) notification dedup safe;
      // revisit if a held bucket ever becomes batch-scoped.
      const heldArchiveIds = body.plan.archive.filter(action => !action.automatic && action.reason === 'outside_all_sync_sources')
        .map(action => action.id);
      await deps.notifyReviewRequired({ churchId, provider, runId: run.id, counts: heldCountsFromPlan(body.plan),
        ...(provider === 'planning_center' && heldArchiveIds.length ? { heldArchiveIds } : {}),
      });
    } catch (notifyErr) {
      logger.error(`peopleSync orchestrator: review notification failed for church ${churchId} run ${run.id}: ${notifyErr.message}`);
    }
  }

  return {
    runId: run.id,
    status,
    counts,
    fetchMode: mode,
    complete: body.snapshot.complete,
    externalWatermark: body.snapshot.watermark,
  };
}

module.exports = {
  OrchestratorError,
  buildReview,
  applyReviewed,
  runUnattended,
  previewAuthoritySwitch,
  previewLinkCorrections,
  previewHouseholdChoices,
  sanitizePlanForReview,
  reviewCoverage,
  isCompleteSourceSnapshot,
  sameSourceIdentity,
  snapshotDigestInput,
  // Exported for orchestrator.test.js's dependency-injected unit tests.
  defaultDeps,
};
