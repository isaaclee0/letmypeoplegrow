import type {
  EstablishedLinkCorrection,
  IdentityDecision,
  NotFoundDecision,
  PeopleSyncReview,
  PeopleSyncReviewContext,
  PeopleSyncSelections,
} from './types';

export type VisitorChoice = 'promote' | 'keep';

export interface SyncSelectionState {
  // Undefined keeps pre-v2 reviews on their established legacy payload.
  // V2 review state is initialized with every signed identity explicitly
  // present, using null until the reviewer makes a required decision.
  identityDecisions?: Record<string, IdentityDecision | null>;
  linkCorrections?: Record<string, EstablishedLinkCorrection>;
  ambiguousChoices: Record<string, number | null>;
  skippedExternalIds: Set<string>;
  visitorChoices: Record<string, VisitorChoice | null>;
  acceptedArchiveIds: Set<number>;
  acceptedFamilyRenameIds: Set<string>;
  acceptedFamilyResolutionIds?: Set<string>;
  acceptedGatheringRemovalIds?: Set<string>;
  keptReconciliationIds?: Set<string>;
  // individualId -> decision for each plan.unmatchedLocalRegulars row; null
  // until the reviewer decides. Present only when the review has rows.
  notFoundDecisions?: Record<string, NotFoundDecision | null>;
}

// Off-list rows default to archive (keeping them as a regular means adding
// them to a list in Planning Center). Rows not in Planning Center have no
// default: every one needs an explicit choice.
export function initialNotFoundDecisions(review: Pick<PeopleSyncReview, 'plan'>): Record<string, NotFoundDecision | null> | undefined {
  const rows = [...(review.plan.unmatchedLocalRegulars || []), ...(review.plan.conditionalNotFoundRegulars || [])];
  if (rows.length === 0) return undefined;
  return Object.fromEntries(rows.map((row) => [
    String(row.individualId),
    row.group === 'in_pco_off_list' ? { action: 'archive' } : null,
  ]));
}

// A signed conditional row belongs to matching until all its candidates have
// decisions. An accepted suggestion or manual identity link resolves the local
// person once, even if they also had a choice in the not-found step.
export function notFoundReviewState(plan: PeopleSyncReview['plan'], state: SyncSelectionState) {
  const claimed = new Set<number>();
  const reservedIds = new Set<string>();
  for (const [externalId, decision] of Object.entries(state.identityDecisions || {})) {
    if (!decision || decision.outcome === 'defer') continue;
    reservedIds.add(externalId);
    const id = decision.outcome === 'link' ? decision.individualId
      : decision.outcome === 'accept' ? plan.reviewContext?.identities[externalId]?.suggestedIndividualId : null;
    if (id != null) claimed.add(id);
  }
  const rows = (plan.unmatchedLocalRegulars || []).filter((row) => !claimed.has(row.individualId));
  let pending = false;
  for (const row of plan.conditionalNotFoundRegulars || []) {
    if (claimed.has(row.individualId)) continue;
    if (row.pendingExternalIds.some((id) => !state.identityDecisions?.[id])) pending = true;
    else rows.push(row);
  }
  const decisions = Object.fromEntries(rows.map((row) => [row.individualId, state.notFoundDecisions?.[row.individualId] || null]));
  let conflict = false;
  for (const decision of Object.values(decisions)) {
    if (decision?.action !== 'link') continue;
    if (reservedIds.has(decision.externalPersonId)) conflict = true;
    reservedIds.add(decision.externalPersonId);
  }
  return { rows, decisions, pending, conflict, reservedIds, undecided: Object.values(decisions).some((decision) => !decision) };
}

function notFoundSelections(state: SyncSelectionState): Pick<PeopleSyncSelections, 'notFoundDecisions'> {
  const decisions = sortedRecord(state.notFoundDecisions || {});
  return Object.keys(decisions).length ? { notFoundDecisions: decisions } : {};
}

export function initializeSyncSelectionState(review: PeopleSyncReview): SyncSelectionState {
  return {
    identityDecisions: review.decisionContractVersion === 2 ? initializeIdentityDecisions(review) : undefined,
    linkCorrections: {},
    ambiguousChoices: {},
    skippedExternalIds: new Set(),
    visitorChoices: {},
    acceptedArchiveIds: new Set(),
    acceptedFamilyRenameIds: new Set(),
    acceptedFamilyResolutionIds: new Set(),
    acceptedGatheringRemovalIds: new Set(),
    notFoundDecisions: initialNotFoundDecisions(review),
  };
}

function sortedKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).sort((left, right) => left.localeCompare(right));
}

function sortedRecord<T>(record: Record<string, T | null | undefined>): Record<string, T> {
  const entries: [string, T][] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value !== null && value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

export function initializeIdentityDecisions(review: PeopleSyncReview): Record<string, IdentityDecision | null> {
  const reviewContext = review.plan.reviewContext;
  if (!reviewContext || review.decisionContractVersion !== 2) return {};

  const unmatchedAdditions = new Set(review.plan.addPeople.map((action) => action.externalPersonId));
  return Object.fromEntries(sortedKeys(reviewContext.identities).map((externalPersonId) => {
    const identity = reviewContext.identities[externalPersonId];
    if (identity.held) return [externalPersonId, null];
    if (identity.suggestedIndividualId !== null) return [externalPersonId, { outcome: 'accept' }];
    if (identity.canCreate && unmatchedAdditions.has(externalPersonId)) {
      return [externalPersonId, { outcome: 'create' }];
    }
    return [externalPersonId, null];
  }));
}

export function incompleteIdentityExternalIds(
  state: SyncSelectionState,
  reviewContext: PeopleSyncReviewContext | undefined,
): string[] {
  if (!reviewContext) return [];
  return sortedKeys(reviewContext.identities).filter((externalPersonId) =>
    state.identityDecisions?.[externalPersonId] === null ||
    state.identityDecisions?.[externalPersonId] === undefined
  );
}

function destructiveSelections(state: SyncSelectionState): Pick<
  PeopleSyncSelections,
  'acceptArchiveIndividualIds' | 'acceptFamilyRenameIds' | 'acceptFamilyResolutionIds' | 'acceptGatheringRemovalIds'
  | 'keepReconciliationIds'
> {
  return {
    acceptArchiveIndividualIds: [...state.acceptedArchiveIds].sort((left, right) => left - right),
    acceptFamilyRenameIds: [...state.acceptedFamilyRenameIds].sort(),
    ...(state.acceptedFamilyResolutionIds?.size
      ? { acceptFamilyResolutionIds: [...state.acceptedFamilyResolutionIds].sort() } : {}),
    ...(state.acceptedGatheringRemovalIds?.size
      ? { acceptGatheringRemovalIds: [...state.acceptedGatheringRemovalIds].sort() } : {}),
    ...(state.keptReconciliationIds?.size
      ? { keepReconciliationIds: [...state.keptReconciliationIds].sort() } : {}),
  };
}

export function buildSyncSelections(state: SyncSelectionState): PeopleSyncSelections {
  if (state.identityDecisions !== undefined) {
    const linkCorrections = sortedRecord(state.linkCorrections || {});
    return {
      decisionContractVersion: 2,
      identityDecisions: sortedRecord(state.identityDecisions),
      ...(Object.keys(linkCorrections).length > 0 ? { linkCorrections } : {}),
      ...notFoundSelections(state),
      ...destructiveSelections(state),
    };
  }
  return {
    ambiguous: sortedRecord(state.ambiguousChoices),
    skipExternalPersonIds: [...state.skippedExternalIds].sort(),
    visitorChoices: sortedRecord(state.visitorChoices),
    ...destructiveSelections(state),
  };
}
