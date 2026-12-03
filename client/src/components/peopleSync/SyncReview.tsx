import React, { useEffect, useMemo, useRef, useState } from 'react';
import IdentityReviewTable, {
  type CorrectionPreviewRequestContext,
  type IdentityReviewTableHandle,
} from './IdentityReviewTable';
import SyncPlanSections, { deriveSyncPlanView } from './SyncPlanSections';
import ReconciliationDecisions, { reconciliationCounts } from './ReconciliationDecisions';
import UnresolvedLinkWarnings, { unresolvedLinkedPeople } from './UnresolvedLinkWarnings';
import { withoutCoveredHouseholdWarnings } from './HouseholdChoiceEditor';
import NotFoundRegularsStep, { LinkedOffListPreview } from './NotFoundRegularsStep';
import OutsideSourceArchiveDecisions from './OutsideSourceArchiveDecisions';
import GatheringReviewFilter, { filterGatheringReview, reviewGatherings, type ReviewGathering } from './GatheringReviewFilter';
import {
  isRefreshOnlyReviewError,
  peopleSyncErrorCode,
  peopleSyncErrorMessage,
} from './apiError';
import {
  buildSyncSelections,
  incompleteIdentityExternalIds,
  initialNotFoundDecisions,
  notFoundReviewState,
  initializeIdentityDecisions,
  type SyncSelectionState,
  type VisitorChoice,
} from './syncSelections';
import { isReviewDirty, selectedChangeCount } from './syncReviewModel';
import type { ReviewRowFilter } from './syncReviewModel';
import { hasForbiddenImportMutations } from '../peopleImport/types';
import { useChurchTime } from '../../hooks/useChurchTime';
import type { PeopleImportReview } from '../peopleImport/types';
import type {
  AmbiguousPersonAction,
  AuthoritySwitchReview,
  EstablishedLinkCorrection,
  IdentityDecision,
  PeopleReviewToken,
  PeopleSyncOperationCorrectionPreview,
  PeopleSyncOperationReview,
  PeopleSyncReview,
  PeopleSyncSelections,
  PeopleReviewOperationKind,
  SyncProvider,
} from './types';

const MATCH_REASON_COPY: Record<string, string> = {
  unique_name: 'Same full name',
  child_narrowing: 'Same full name and child status',
  family_corroboration: 'Same full name with a linked family member',
  duplicate_name: 'More than one person has this name',
  review_deferred: 'Previously left for review',
};

const providerLabel = (provider: SyncProvider) => provider === 'planning_center' ? 'Planning Center' : 'Elvanto';

export interface CandidateSearchRenderProps {
  action: AmbiguousPersonAction;
  selectCandidate: (candidateId: number) => void;
}

interface SyncReviewCommonProps {
  provider: SyncProvider;
  batchName?: string;
  gatherings?: ReviewGathering[];
  sourceName?: string;
  onRefresh: () => void | Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  applying: boolean;
  interactionDisabled?: boolean;
  applyBlocked?: boolean;
  renderCandidateSearch?: (props: CandidateSearchRenderProps) => React.ReactNode;
  renderCandidateLabel?: (action: AmbiguousPersonAction, candidateId: number) => React.ReactNode;
  resolveAmbiguousArchiveIndividualId?: (action: AmbiguousPersonAction) => number | undefined;
  initialIdentityFilter?: ReviewRowFilter;
}

export type SyncReviewProps =
  | SyncReviewCommonProps & {
    operationKind: 'people_sync';
    review: PeopleSyncOperationReview;
    onPreviewCorrections?: (
      baseReviewToken: PeopleReviewToken<'people_sync'>,
      corrections: Record<string, EstablishedLinkCorrection>,
    ) => Promise<PeopleSyncOperationCorrectionPreview>;
    onApply: (
      reviewToken: PeopleReviewToken<'people_sync'>,
      selections: PeopleSyncSelections,
    ) => void | Promise<void>;
  }
  | SyncReviewCommonProps & {
    operationKind: 'authority_switch';
    review: AuthoritySwitchReview;
    onPreviewCorrections?: never;
    onApply: (
      reviewToken: PeopleReviewToken<'authority_switch'>,
      selections: PeopleSyncSelections,
    ) => void | Promise<void>;
  }
  | SyncReviewCommonProps & {
    operationKind: 'people_import';
    review: PeopleImportReview;
    onPreviewCorrections?: never;
    onApply: (
      reviewToken: PeopleReviewToken<'people_import'>,
      selections: PeopleSyncSelections,
    ) => void | Promise<void>;
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function operationKindMatchesReview(
  operationKind: PeopleReviewOperationKind,
  review: PeopleSyncReview,
): boolean {
  const reviewOperationKind = (review as PeopleSyncReview & { operationKind?: unknown }).operationKind;
  const planOperationKind = (review.plan as PeopleSyncReview['plan'] & { operationKind?: unknown }).operationKind;
  return reviewOperationKind === operationKind && planOperationKind === operationKind;
}

function peopleImportRefreshErrorTitle(code: string | undefined): string {
  if (code === 'SYNC_REVIEW_EXPIRED') return 'This import review has expired.';
  if (code === 'SYNC_REVIEW_ALREADY_APPLIED') return 'This import review has already been applied.';
  return 'This import review is out of date.';
}

function isPositiveIntegerArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((id) => Number.isSafeInteger(id) && id > 0);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isValidEstablishedLinks(value: unknown): boolean {
  return value === undefined || (isRecord(value) && Object.values(value).every((link) =>
    isRecord(link) && isPositiveInteger(link.individualId)));
}

function hasExactlyFields(value: Record<string, unknown>, fields: string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function isValidEstablishedLinkCorrection(value: unknown): value is EstablishedLinkCorrection {
  if (!isRecord(value) || !isPositiveInteger(value.fromIndividualId)) return false;
  return value.outcome === 'unlink'
    ? hasExactlyFields(value, ['outcome', 'fromIndividualId'])
    : value.outcome === 'relink'
      && isPositiveInteger(value.individualId)
      && hasExactlyFields(value, ['outcome', 'fromIndividualId', 'individualId']);
}

function isValidLinkCorrections(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const externalIds = new Set<string>();
  return value.every((correction) => {
    if (!isRecord(correction)
      || typeof correction.externalPersonId !== 'string'
      || correction.externalPersonId.length === 0
      || !isPositiveInteger(correction.fromIndividualId)
      || externalIds.has(correction.externalPersonId)) return false;
    externalIds.add(correction.externalPersonId);
    const { externalPersonId: _externalPersonId, ...linkCorrection } = correction;
    return isValidEstablishedLinkCorrection(linkCorrection);
  });
}

function isValidCreatePerson(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.firstName === 'string'
    && typeof value.lastName === 'string'
    && (typeof value.isChild === 'boolean' || value.isChild === null)
    && (typeof value.externalFamilyId === 'string' || value.externalFamilyId === null)
    && typeof value.peopleType === 'string'
    && ['regular', 'local_visitor', 'traveller_visitor'].includes(value.peopleType);
}

function hasValidV2Context(review: PeopleSyncReview): boolean {
  const context = review.plan.reviewContext;
  if (review.decisionContractVersion !== 2
    || context?.version !== 2
    || !isPositiveIntegerArray(context.manualCandidateIndividualIds)
    || !isRecord(context.identities)
    || (context.correctionContractVersion !== undefined && context.correctionContractVersion !== 1)
    || !isValidEstablishedLinks(context.establishedLinks)
    || !isValidEstablishedLinks(context.projectedEstablishedLinks)
    || !isValidLinkCorrections(context.linkCorrections)) return false;

  return Object.values(context.identities).every((identity) => {
    if (!isRecord(identity)) return false;
    const suggestedId = identity.suggestedIndividualId;
    const validSuggestedId = suggestedId === null
      || (typeof suggestedId === 'number' && Number.isSafeInteger(suggestedId) && suggestedId > 0);
    const validCreatePerson = identity.createPerson === null || isValidCreatePerson(identity.createPerson);
    return validSuggestedId
      && isPositiveIntegerArray(identity.candidateIndividualIds)
      && isPositiveIntegerArray(identity.excludedIndividualIds)
      && typeof identity.held === 'boolean'
      && typeof identity.canCreate === 'boolean'
      && validCreatePerson
      && (identity.canCreate !== true || isValidCreatePerson(identity.createPerson));
  });
}

function correctionsForReview(review: PeopleSyncReview): Record<string, EstablishedLinkCorrection> {
  return Object.fromEntries((review.plan.reviewContext?.linkCorrections || []).map((correction) => {
    const { externalPersonId, ...value } = correction;
    return [externalPersonId, value];
  }));
}

function stateForReview(
  review: PeopleSyncReview,
  operationKind: PeopleReviewOperationKind,
): SyncSelectionState {
  const validV2Context = hasValidV2Context(review);
  return {
    identityDecisions: review.decisionContractVersion === 2
      ? (validV2Context ? initializeIdentityDecisions(review) : {})
      : undefined,
    linkCorrections: validV2Context && operationKind !== 'people_import'
      ? correctionsForReview(review)
      : {},
    ambiguousChoices: {},
    skippedExternalIds: new Set(),
    visitorChoices: {},
    acceptedArchiveIds: new Set(),
    notFoundDecisions: initialNotFoundDecisions(review),
    acceptedFamilyRenameIds: new Set(),
    acceptedFamilyResolutionIds: new Set(),
    acceptedGatheringRemovalIds: new Set(),
  };
}

function displayName(person: { firstName: string; lastName: string } | undefined): string {
  return `${person?.firstName || ''} ${person?.lastName || ''}`.trim();
}

function LegacySection({ title, count, children, open = false }: {
  title: string;
  count: number;
  children: React.ReactNode;
  open?: boolean;
}) {
  if (count === 0) return null;
  return (
    <details open={open} className="group overflow-hidden rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3">
        <span className="text-sm font-semibold text-gray-950 dark:text-white">{title}</span>
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">{count}</span>
      </summary>
      <div className="border-t border-gray-200 px-4 py-3 dark:border-gray-700">{children}</div>
    </details>
  );
}

function LegacyIdentityDecisions({
  review,
  state,
  setState,
  renderCandidateSearch,
  renderCandidateLabel,
  resolveAmbiguousArchiveIndividualId,
}: {
  review: PeopleSyncReview;
  state: SyncSelectionState;
  setState: React.Dispatch<React.SetStateAction<SyncSelectionState>>;
  renderCandidateSearch?: SyncReviewProps['renderCandidateSearch'];
  renderCandidateLabel?: SyncReviewProps['renderCandidateLabel'];
  resolveAmbiguousArchiveIndividualId?: SyncReviewProps['resolveAmbiguousArchiveIndividualId'];
}) {
  const { plan } = review;
  const externalPerson = (id: string) => displayName(plan.people?.external[id]) || 'External person';
  const localPerson = (id: number) => displayName(plan.people?.local[String(id)]) || 'Local person';
  const selectCandidate = (externalId: string, candidateId: number, archiveId?: number) => setState((previous) => {
    const acceptedArchiveIds = new Set(previous.acceptedArchiveIds);
    if (archiveId !== undefined) acceptedArchiveIds.delete(archiveId);
    return { ...previous, acceptedArchiveIds, ambiguousChoices: { ...previous.ambiguousChoices, [externalId]: candidateId } };
  });
  const chooseVisitor = (externalId: string, choice: VisitorChoice) => setState((previous) => ({
    ...previous,
    visitorChoices: { ...previous.visitorChoices, [externalId]: choice },
  }));
  const count = plan.ambiguousPeople.length
    + plan.promoteToRegular.filter((action) => action.reviewRequired).length;

  return (
    <LegacySection title="Decisions needed" count={count} open>
      <ul className="space-y-3">
        {plan.ambiguousPeople.map((action) => {
          const archiveId = resolveAmbiguousArchiveIndividualId?.(action);
          return (
            <li key={action.id} className="rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
              <p className="mb-2 font-medium">{externalPerson(action.externalPersonId)} — {MATCH_REASON_COPY[action.reason] || 'Needs review'}</p>
              <div className="space-y-2">
                {action.candidateIndividualIds.map((candidateId) => (
                  <label key={candidateId} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={`ambiguous-${action.id}`}
                      checked={state.ambiguousChoices[action.externalPersonId] === candidateId}
                      onChange={() => selectCandidate(action.externalPersonId, candidateId, archiveId)}
                    />
                    <span>{renderCandidateLabel
                      ? renderCandidateLabel(action, candidateId)
                      : `Use ${localPerson(candidateId)} for ${externalPerson(action.externalPersonId)}`}</span>
                  </label>
                ))}
                {archiveId !== undefined && (
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={`ambiguous-${action.id}`}
                      checked={state.acceptedArchiveIds.has(archiveId)}
                      onChange={() => setState((previous) => ({
                        ...previous,
                        ambiguousChoices: { ...previous.ambiguousChoices, [action.externalPersonId]: null },
                        acceptedArchiveIds: new Set(previous.acceptedArchiveIds).add(archiveId),
                      }))}
                    />
                    Archive this person
                  </label>
                )}
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name={`ambiguous-${action.id}`}
                    checked={state.ambiguousChoices[action.externalPersonId] === null
                      && (archiveId === undefined || !state.acceptedArchiveIds.has(archiveId))}
                    onChange={() => setState((previous) => {
                      const acceptedArchiveIds = new Set(previous.acceptedArchiveIds);
                      if (archiveId !== undefined) acceptedArchiveIds.delete(archiveId);
                      return {
                        ...previous,
                        acceptedArchiveIds,
                        ambiguousChoices: { ...previous.ambiguousChoices, [action.externalPersonId]: null },
                      };
                    })}
                  />
                  Decide later
                </label>
                {renderCandidateSearch?.({
                  action,
                  selectCandidate: (candidateId) => selectCandidate(action.externalPersonId, candidateId, archiveId),
                })}
              </div>
            </li>
          );
        })}
        {plan.promoteToRegular.filter((action) => action.reviewRequired).map((action) => (
          <li key={action.id} className="rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
            <p className="mb-2 font-medium">{localPerson(action.individualId)}</p>
            <label className="mr-4">
              <input type="radio" name={`visitor-${action.id}`} checked={state.visitorChoices[action.externalPersonId] === 'promote'} onChange={() => chooseVisitor(action.externalPersonId, 'promote')} /> Promote {localPerson(action.individualId)}
            </label>
            <label>
              <input type="radio" name={`visitor-${action.id}`} checked={state.visitorChoices[action.externalPersonId] === 'keep'} onChange={() => chooseVisitor(action.externalPersonId, 'keep')} /> Keep as visitor
            </label>
          </li>
        ))}
      </ul>
    </LegacySection>
  );
}

function LegacyIdentitySummary({
  review,
  state,
  setState,
}: {
  review: PeopleSyncReview;
  state: SyncSelectionState;
  setState: React.Dispatch<React.SetStateAction<SyncSelectionState>>;
}) {
  const automaticLinks = review.plan.linkPeople.filter((action) => !action.reviewRequired);
  const externalPerson = (id: string) => displayName(review.plan.people?.external[id]) || 'External person';
  const localPerson = (id: number) => displayName(review.plan.people?.local[String(id)]) || 'Local person';
  const toggleSkipped = (externalId: string) => setState((previous) => {
    const skippedExternalIds = new Set(previous.skippedExternalIds);
    if (skippedExternalIds.has(externalId)) skippedExternalIds.delete(externalId);
    else skippedExternalIds.add(externalId);
    return { ...previous, skippedExternalIds };
  });
  const count = automaticLinks.length + review.plan.addPeople.length;

  return (
    <LegacySection title="Legacy identity changes" count={count}>
      <ul className="space-y-2 text-sm">
        {automaticLinks.map((action) => (
          <li key={action.id}>Link {externalPerson(action.externalPersonId)} to {localPerson(action.individualId)}</li>
        ))}
        {review.plan.addPeople.map((action) => (
          <li key={action.id}>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={!state.skippedExternalIds.has(action.externalPersonId)}
                onChange={() => toggleSkipped(action.externalPersonId)}
              />
              Add {action.firstName} {action.lastName}
            </label>
          </li>
        ))}
      </ul>
    </LegacySection>
  );
}

function SummaryChip({ label, count, tone = 'neutral', onClick }: {
  label: string;
  count: number;
  tone?: 'neutral' | 'amber';
  onClick?: () => void;
}) {
  const className = `inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${tone === 'amber'
    ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-100'
    : 'border-gray-200 bg-stone-50 text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200'}`;
  if (onClick) {
    return <button type="button" onClick={onClick} className={`${className} focus:outline-none focus:ring-2 focus:ring-primary-500`}>{label} <span className="font-semibold tabular-nums">{count}</span></button>;
  }
  return <span className={className}>{label} <span className="font-semibold tabular-nums">{count}</span></span>;
}

function recordsMatch(
  left: Record<string, EstablishedLinkCorrection> | undefined,
  right: Record<string, EstablishedLinkCorrection> | undefined,
): boolean {
  const leftCorrections = left || {};
  const rightCorrections = right || {};
  if (Object.keys(leftCorrections).length !== Object.keys(rightCorrections).length) return false;

  return Object.entries(leftCorrections).every(([externalPersonId, leftCorrection]) => {
    if (!Object.prototype.hasOwnProperty.call(rightCorrections, externalPersonId)) return false;
    const rightCorrection = rightCorrections[externalPersonId];
    if (!isValidEstablishedLinkCorrection(leftCorrection)
      || !isValidEstablishedLinkCorrection(rightCorrection)) return false;
    if (leftCorrection.outcome !== rightCorrection.outcome
      || leftCorrection.fromIndividualId !== rightCorrection.fromIndividualId) return false;
    if (leftCorrection.outcome === 'unlink') return true;
    return rightCorrection.outcome === 'relink'
      && leftCorrection.individualId === rightCorrection.individualId;
  });
}

function ReviewOperationMismatch({
  onRefresh,
  applying,
  interactionDisabled = false,
}: Pick<SyncReviewCommonProps, 'onRefresh' | 'applying' | 'interactionDisabled'>) {
  const refresh = async () => {
    try {
      await onRefresh();
    } catch {
      // The review owner exposes endpoint-specific refresh failures.
    }
  };
  return (
    <div className="space-y-3">
      <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-200">
        This review could not be safely loaded. Refresh the plan and review again.
      </div>
      <button
        type="button"
        onClick={() => void refresh()}
        disabled={applying || interactionDisabled}
        className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
      >
        Refresh plan
      </button>
    </div>
  );
}

export default function SyncReview(props: SyncReviewProps) {
  if (!operationKindMatchesReview(props.operationKind, props.review)) {
    return <ReviewOperationMismatch {...props} />;
  }
  return <SafeSyncReview {...props} />;
}

function SafeSyncReview({
  operationKind,
  provider,
  review,
  batchName,
  sourceName,
  gatherings,
  onRefresh,
  onPreviewCorrections,
  onApply,
  onDirtyChange,
  applying,
  interactionDisabled = false,
  applyBlocked = false,
  renderCandidateSearch,
  renderCandidateLabel,
  resolveAmbiguousArchiveIndividualId,
  initialIdentityFilter,
}: SyncReviewProps) {
  const { formatInstant } = useChurchTime();
  const initialState = stateForReview(review, operationKind);
  const [effectiveReview, setEffectiveReview] = useState<PeopleSyncReview>(review);
  const [state, setState] = useState<SyncSelectionState>(initialState);
  const [confirmedDestructiveChanges, setConfirmedDestructiveChanges] = useState(false);
  const [applyError, setApplyError] = useState<unknown>(null);
  const [previewing, setPreviewing] = useState(false);
  const [gatheringFilter, setGatheringFilter] = useState('all');
  const [baselineVersion, setBaselineVersion] = useState(0);
  const baseReviewRef = useRef(review);
  const externalReviewKeyRef = useRef(`${review.runId}:${review.reviewToken}`);
  const baselineStateRef = useRef(initialState);
  const lastReportedDirtyRef = useRef<boolean | undefined>(undefined);
  const tableRef = useRef<IdentityReviewTableHandle>(null);
  const identityReviewRootRef = useRef<HTMLDivElement>(null);

  const externalReviewKey = `${review.runId}:${review.reviewToken}`;
  useEffect(() => {
    if (externalReviewKeyRef.current === externalReviewKey) return;
    externalReviewKeyRef.current = externalReviewKey;
    baseReviewRef.current = review;
    setEffectiveReview(review);
    const nextState = stateForReview(review, operationKind);
    baselineStateRef.current = nextState;
    setState(nextState);
    setBaselineVersion((version) => version + 1);
    setConfirmedDestructiveChanges(false);
    setApplyError(null);
    setPreviewing(false);
  }, [externalReviewKey, operationKind, review]);

  const dirty = useMemo(
    () => isReviewDirty(baselineStateRef.current, state),
    [baselineVersion, state],
  );
  useEffect(() => {
    if (lastReportedDirtyRef.current === dirty) return;
    lastReportedDirtyRef.current = dirty;
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const markClean = () => {
    baselineStateRef.current = state;
    setBaselineVersion((version) => version + 1);
  };

  const { plan } = effectiveReview;
  const setupReview = provider === 'planning_center' && (operationKind === 'authority_switch' || plan.reviewTrigger === 'setup_review');
  const notFound = notFoundReviewState(plan, state);
  const directory = plan.people || { external: {}, local: {} };
  const declaresV2 = effectiveReview.decisionContractVersion === 2;
  const validV2Context = hasValidV2Context(effectiveReview);
  const malformedV2 = declaresV2 && !validV2Context;
  const isPeopleImport = operationKind === 'people_import';
  const malformedImport = isPeopleImport && hasForbiddenImportMutations(effectiveReview);
  const unsafeReview = malformedV2 || malformedImport;
  const reviewContext = validV2Context ? plan.reviewContext : undefined;
  const isV2 = declaresV2 && validV2Context;
  const establishedLinksReadOnly = isV2 && !onPreviewCorrections;
  const hideEstablishedLinks = isPeopleImport || establishedLinksReadOnly;
  const identityTableReview = hideEstablishedLinks && reviewContext
    ? {
      ...effectiveReview,
      plan: {
        ...effectiveReview.plan,
        reviewContext: {
          ...reviewContext,
          establishedLinks: {},
          projectedEstablishedLinks: {},
          linkCorrections: [],
        },
      },
    }
    : effectiveReview;
  const externalPerson = (id: string) => {
    const outside = plan.archive.find((action) => action.reason === 'outside_all_sync_sources' && action.externalPersonId === id);
    return displayName(directory.external[id]) || displayName(outside ? { firstName: outside.externalFirstName || '', lastName: outside.externalLastName || '' } : undefined) || 'External person';
  };
  const localPerson = (id: number) => displayName(directory.local[String(id)]) || 'Local person';

  const decisionTarget = (externalId: string, decision: IdentityDecision | null | undefined): number | null => {
    if (decision?.outcome === 'accept') return reviewContext?.identities[externalId]?.suggestedIndividualId ?? null;
    if (decision?.outcome === 'link') return decision.individualId;
    return null;
  };
  const claims = useMemo(() => {
    const byIndividual = new Map<number, string[]>();
    const claim = (individualId: number | null, externalId: string) => {
      if (individualId === null) return;
      byIndividual.set(individualId, [...(byIndividual.get(individualId) || []), externalId]);
    };
    for (const [externalId, decision] of Object.entries(state.identityDecisions || {})) {
      claim(decisionTarget(externalId, decision), externalId);
    }
    for (const [externalId, established] of Object.entries(reviewContext?.establishedLinks || {})) {
      const correction = state.linkCorrections?.[externalId];
      const target = correction?.outcome === 'unlink'
        ? null
        : correction?.outcome === 'relink'
          ? correction.individualId
          : established.individualId;
      claim(target, externalId);
    }
    for (const action of plan.archive) {
      if (action.reason === 'outside_all_sync_sources' && action.linkRequired && state.acceptedArchiveIds.has(action.individualId)) {
        claim(action.individualId, action.externalPersonId);
      }
    }
    return byIndividual;
  }, [reviewContext, state.identityDecisions, state.linkCorrections, state.acceptedArchiveIds, plan.archive]);
  const collisions = [...claims.entries()].filter(([, externalIds]) => externalIds.length > 1);
  const incompleteExternalIds = incompleteIdentityExternalIds(state, reviewContext);
  const affectedExternalId = incompleteExternalIds[0] || collisions[0]?.[1][0];
  const planView = deriveSyncPlanView(effectiveReview, state);
  const reconciliationReview = { ...effectiveReview, plan: withoutCoveredHouseholdWarnings(effectiveReview.plan) };
  const displayedReview = filterGatheringReview(effectiveReview, gatheringFilter);
  const gatheringOptions = reviewGatherings(effectiveReview, gatherings);
  const reconciliation = reconciliationCounts(reconciliationReview, state);
  const unresolvedLinkCount = isV2 ? unresolvedLinkedPeople(effectiveReview).length : 0;
  const acceptAllArchives = () => setState((current) => ({
    ...current,
    acceptedArchiveIds: new Set([
      ...current.acceptedArchiveIds,
      ...planView.archive.filter((action) => !action.automatic).map((action) => action.individualId),
    ]),
  }));
  const signedCorrections = validV2Context && !isPeopleImport
    ? correctionsForReview(effectiveReview)
    : {};
  const correctionsReady = recordsMatch(state.linkCorrections, signedCorrections);
  const requiresConfirmation = !isPeopleImport && (
    planView.removeFromGathering.some((action) => !action.automatic && !action.reviewRequired)
    || state.acceptedFamilyRenameIds.size > 0
    || state.acceptedArchiveIds.size > 0
  );
  const automaticCount = Object.values(planView).flat().filter((action) =>
    typeof action === 'object' && action !== null && 'automatic' in action && action.automatic === true).length;

  const refreshOnlyError = isRefreshOnlyReviewError(applyError);
  const refreshOnlyCode = peopleSyncErrorCode(applyError);
  const reviewExpired = refreshOnlyCode === 'SYNC_REVIEW_EXPIRED';
  const reviewAlreadyApplied = refreshOnlyCode === 'SYNC_REVIEW_ALREADY_APPLIED';
  const applyDisabled = applying
    || applyBlocked
    || interactionDisabled
    || previewing
    || refreshOnlyError
    || unsafeReview
    || (setupReview && (notFound.pending || notFound.undecided || notFound.conflict))
    || !correctionsReady
    || collisions.length > 0
    || (requiresConfirmation && !confirmedDestructiveChanges);
  const householdChoiceCount = Object.keys(plan.householdChoices?.edits || {}).length;
  const sourceChangeCount = plan.sourceContext?.promotions?.length || 0;
  const notFoundCount = setupReview ? Object.values(notFound.decisions).filter(Boolean).length : 0;
  const selectedCount = notFoundCount + selectedChangeCount(effectiveReview, state) + householdChoiceCount + sourceChangeCount;
  const applyLabel = applying
    ? 'Applying…'
    : setupReview && !notFound.rows.length && !notFound.pending
      ? 'Confirm'
    : isPeopleImport
      ? 'Apply import'
    : automaticCount > 0
      ? 'Apply sync'
    : isV2
      ? `Apply ${selectedCount} selected ${selectedCount === 1 ? 'change' : 'changes'}`
      : 'Apply sync';

  const submit = async () => {
    if (applyDisabled) return;
    setApplyError(null);
    try {
      const selections = buildSyncSelections({ ...state, notFoundDecisions: setupReview ? notFound.decisions : undefined });
      if (operationKind === 'people_sync') {
        if (plan.householdChoices) selections.householdChoices = plan.householdChoices.edits;
        await (onApply as Extract<SyncReviewProps, { operationKind: 'people_sync' }>['onApply'])(
          effectiveReview.reviewToken as PeopleReviewToken<'people_sync'>,
          selections,
        );
      } else if (operationKind === 'authority_switch') {
        await (onApply as Extract<SyncReviewProps, { operationKind: 'authority_switch' }>['onApply'])(
          effectiveReview.reviewToken as PeopleReviewToken<'authority_switch'>,
          selections,
        );
      } else {
        await (onApply as Extract<SyncReviewProps, { operationKind: 'people_import' }>['onApply'])(
          effectiveReview.reviewToken as PeopleReviewToken<'people_import'>,
          selections,
        );
      }
      markClean();
    } catch (error) {
      setApplyError(error);
    }
  };

  const guardedRefresh = async () => {
    try {
      await onRefresh();
    } catch {
      // Refresh owners already expose their own provider-specific error state.
    }
  };

  const previewCorrections = async (
    corrections: Record<string, EstablishedLinkCorrection>,
    request: CorrectionPreviewRequestContext,
  ): Promise<PeopleSyncReview> => {
    if (!onPreviewCorrections) throw new Error('Correction previews are unavailable in this review.');
    const requestBase = baseReviewRef.current;
    setPreviewing(true);
    try {
      const preview = await onPreviewCorrections(
        requestBase.reviewToken as PeopleReviewToken<'people_sync'>,
        corrections,
      );
      const nextReview: PeopleSyncReview = { ...preview, runId: requestBase.runId };
      if (request.isCurrent()
        && baseReviewRef.current.reviewToken === requestBase.reviewToken
        && baseReviewRef.current.runId === requestBase.runId) {
        setEffectiveReview(nextReview);
      }
      return nextReview;
    } catch (error) {
      if (request.isCurrent()
        && baseReviewRef.current.reviewToken === requestBase.reviewToken
        && baseReviewRef.current.runId === requestBase.runId
        && isRefreshOnlyReviewError(error)) {
        setApplyError(error);
      }
      throw error;
    } finally {
      if (request.isCurrent()
        && baseReviewRef.current.reviewToken === requestBase.reviewToken
        && baseReviewRef.current.runId === requestBase.runId) {
        setPreviewing(false);
      }
    }
  };

  const manualChoices = Object.entries(state.identityDecisions || {})
    .filter(([, decision]) => decision?.outcome === 'link')
    .map(([externalId, decision]) => ({
      external: externalPerson(externalId),
      local: decision?.outcome === 'link' ? localPerson(decision.individualId) : '',
    }));
  const managedCount = planView.updateManagedFields.length
    + planView.promoteToRegular.length
    + planView.demoteToLocalVisitor.length;
  const familyCount = planView.linkFamilies.length
    + planView.addFamilies.length
    + planView.moveFamily.length
    + planView.renameFamily.length
    + planView.automaticFamilies.length
    + reconciliation.selectedFamilies;
  const gatheringCount = planView.addToGathering.length + planView.removeFromGathering.length;
  const outsideSourceArchives = plan.archive.filter((action) => action.reason === 'outside_all_sync_sources' && !action.automatic);
  const destructiveCount = outsideSourceArchives.filter((action) => state.acceptedArchiveIds.has(action.individualId)).length + planView.archive.length
    + planView.removeFromGathering.length
    + planView.renameFamily.length;
  const fetchedAt = effectiveReview.snapshot?.fetchedAt || plan.snapshot?.fetchedAt || null;
  const allClear = sourceChangeCount === 0 && householdChoiceCount === 0 && Object.keys(reviewContext?.identities || {}).length === 0
    && Object.keys(reviewContext?.establishedLinks || {}).length === 0
    && Object.entries(plan).every(([key, value]) => [
      'provider', 'authoritative', 'snapshot', 'people', 'reviewContext', 'keptReconciliations',
    ].includes(key) || !Array.isArray(value) || value.length === 0);

  const focusVisibleIdentityRow = (externalId: string) => {
    const root = identityReviewRootRef.current;
    if (!root) return;
    const targetTestIds = new Set([
      `desktop-identity-row-${externalId}`,
      `mobile-identity-row-${externalId}`,
    ]);
    const row = [...root.querySelectorAll<HTMLElement>('[data-testid]')]
      .find((element) => targetTestIds.has(element.dataset.testid || '')
        && !element.closest('[aria-hidden="true"]'));
    row?.querySelector<HTMLButtonElement>('button[data-identity-picker]')?.focus();
  };

  const focusAffected = (externalId = affectedExternalId) => {
    if (!externalId) return;
    if (incompleteExternalIds.includes(externalId)) {
      const filter = [...(identityReviewRootRef.current?.querySelectorAll<HTMLButtonElement>('button[aria-pressed]') || [])]
        .find((button) => button.textContent?.trim().startsWith('Needs attention'));
      if (filter) {
        filter.click();
        queueMicrotask(() => focusVisibleIdentityRow(externalId));
        return;
      }
    }
    tableRef.current?.focusExternalId(externalId);
  };

  return (
    <div className="space-y-5 text-gray-900 dark:text-gray-100">
      <fieldset disabled={applying || interactionDisabled} className="contents">
        <header className="rounded-xl border border-stone-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-950 dark:text-white">
                {isPeopleImport ? 'Import people' : `${providerLabel(provider)} sync review`}
              </h3>
              {(batchName || sourceName) && (
                <p className="mt-1 text-sm text-gray-700 dark:text-gray-200">
                  {batchName && <span className="font-medium">{batchName}</span>}
                  {batchName && sourceName && <span aria-hidden="true"> · </span>}
                  {sourceName && <span>{sourceName}</span>}
                </p>
              )}
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Source snapshot: {fetchedAt ? <time dateTime={fetchedAt}>{formatInstant(fetchedAt, { dateStyle: 'medium', timeStyle: 'short' }) || 'Unavailable'}</time> : 'Unavailable'}
              </p>
              {!isPeopleImport && <p className="mt-3 text-sm text-gray-600 dark:text-gray-300">
                {setupReview ? 'Review the suggested matches, then choose what to do with each remaining unmatched regular.'
                  : provider === 'planning_center'
                  ? 'Clear updates for linked people are included automatically. Review uncertain matches and household differences; anything left undecided stays unchanged.'
                  : 'Match people, review household differences, then tidy attendance lists. Choose what to apply; anything left undecided stays unchanged.'}
              </p>}
            </div>
            <button
              type="button"
              onClick={() => void guardedRefresh()}
              disabled={applying || previewing}
              className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
            >
              Refresh plan
            </button>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {Object.keys(reviewContext?.identities || {}).length > 0 && <SummaryChip label="Identity decisions" count={Object.keys(reviewContext?.identities || {}).length} />}
            <SummaryChip
              label="Needs attention"
              count={incompleteExternalIds.length + collisions.length + unresolvedLinkCount + (isPeopleImport ? 0 : reconciliation.pending)}
              tone={affectedExternalId || unresolvedLinkCount || (!isPeopleImport && reconciliation.pending) ? 'amber' : 'neutral'}
              onClick={affectedExternalId ? () => focusAffected() : undefined}
            />
            {!isPeopleImport && managedCount > 0 && <SummaryChip label="Managed updates" count={managedCount} />}
            {!isPeopleImport && familyCount > 0 && <SummaryChip label="Family changes" count={familyCount} />}
            {!isPeopleImport && reconciliationReview.plan.familyConflicts.some((action) => !action.automatic) && <SummaryChip label="Households to review" count={reconciliationReview.plan.familyConflicts.filter((action) => !action.automatic).length} tone="amber" />}
            {!isPeopleImport && householdChoiceCount > 0 && <SummaryChip label="Household choices to save" count={householdChoiceCount} />}
            {!isPeopleImport && gatheringCount > 0 && <SummaryChip label="Gathering changes" count={gatheringCount} />}
            {!isPeopleImport && destructiveCount > 0 && <SummaryChip label="Destructive changes" count={destructiveCount} tone="amber" />}
          </div>
          {!isPeopleImport && automaticCount > 0 && <p className="mt-3 text-sm text-gray-600 dark:text-gray-300">
            {automaticCount} automatic {automaticCount === 1 ? 'change' : 'changes'} included
          </p>}
        </header>
        {!isPeopleImport && isV2 && <UnresolvedLinkWarnings review={effectiveReview} />}

        {gatherings && <GatheringReviewFilter gatherings={gatheringOptions} value={gatheringFilter}
          onChange={setGatheringFilter} disabled={applying || previewing} />}

        {allClear && (
          <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800 dark:border-green-800 dark:bg-green-950/30 dark:text-green-200">
            No roster changes are planned in this review.
          </p>
        )}

        {unsafeReview && (
          <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-200">
            {isPeopleImport
              ? 'This import review could not be safely loaded. Refresh the plan before applying it.'
              : 'This sync review could not be safely loaded. Refresh the plan before applying it.'}
          </div>
        )}

        {isV2 && reviewContext && !unsafeReview && (
          <div ref={identityReviewRootRef}>
            <IdentityReviewTable
              ref={tableRef}
              review={identityTableReview}
              state={state}
              onStateChange={setState}
              onPreviewCorrections={previewCorrections}
              onRefreshReview={guardedRefresh}
              onPreviewCancelled={() => setPreviewing(false)}
              previewing={previewing}
              initialDecisionFilter={initialIdentityFilter}
            />
          </div>
        )}

        {setupReview && !unsafeReview && <NotFoundRegularsStep rows={notFound.rows} decisions={notFound.decisions}
          people={directory} reservedIds={notFound.reservedIds} pending={notFound.pending}
          onChange={(id, decision) => setState((previous) => ({
            ...previous, notFoundDecisions: { ...previous.notFoundDecisions, [id]: decision },
          }))} />}
        {setupReview && notFound.conflict && <p role="alert">The same Planning Center person is selected more than once. Change one of the links before applying.</p>}
        {setupReview && !unsafeReview && <LinkedOffListPreview rows={plan.linkedOffListPreview || []} people={directory} />}

        {!isPeopleImport && establishedLinksReadOnly && reviewContext && Object.keys(reviewContext.establishedLinks || {}).length > 0 && (
          <LegacySection title="Already linked (read-only)" count={Object.keys(reviewContext.establishedLinks || {}).length}>
            <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-200">
              {Object.entries(reviewContext.establishedLinks || {}).map(([externalId, established]) => {
                const correction = state.linkCorrections?.[externalId];
                const projected = reviewContext.projectedEstablishedLinks?.[externalId];
                const targetId = correction?.outcome === 'unlink'
                  ? null
                  : correction?.outcome === 'relink'
                    ? correction.individualId
                    : projected?.individualId ?? established.individualId;
                return (
                  <li key={externalId}>
                    {externalPerson(externalId)} → {targetId === null ? 'Skipped for now' : localPerson(targetId)}
                  </li>
                );
              })}
            </ul>
          </LegacySection>
        )}

        {!declaresV2 && (
          <>
            <LegacyIdentityDecisions
              review={effectiveReview}
              state={state}
              setState={setState}
              renderCandidateSearch={renderCandidateSearch}
              renderCandidateLabel={renderCandidateLabel}
              resolveAmbiguousArchiveIndividualId={resolveAmbiguousArchiveIndividualId}
            />
            <LegacyIdentitySummary review={effectiveReview} state={state} setState={setState} />
          </>
        )}

        {!isPeopleImport && !unsafeReview && <ReconciliationDecisions
          review={filterGatheringReview(reconciliationReview, gatheringFilter)}
          state={state}
          onStateChange={setState}
        />}

        {!isPeopleImport && !unsafeReview && <OutsideSourceArchiveDecisions
          actions={outsideSourceArchives}
          people={directory}
          acceptedIds={state.acceptedArchiveIds}
          onChange={(individualId, accepted) => setState((current) => {
            const acceptedArchiveIds = new Set(current.acceptedArchiveIds);
            if (accepted) acceptedArchiveIds.add(individualId); else acceptedArchiveIds.delete(individualId);
            return { ...current, acceptedArchiveIds };
          })}
        />}

        <SyncPlanSections
          operationKind={operationKind}
          review={displayedReview}
          gatherings={gatheringOptions}
          state={state}
          archiveActions={planView.archive}
          onStateChange={setState}
          onAcceptAllArchives={acceptAllArchives}
        />

        {requiresConfirmation && (
          <label className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-100">
            <input
              type="checkbox"
              checked={confirmedDestructiveChanges}
              onChange={(event) => setConfirmedDestructiveChanges(event.target.checked)}
              className="mt-0.5"
            />
            I understand that this sync will archive people, remove gathering assignments, or rename families.
          </label>
        )}

        {(incompleteExternalIds.length > 0 || collisions.length > 0 || !correctionsReady) && (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-100">
            {incompleteExternalIds.map((externalId) => (
              <p key={externalId}>
                {externalPerson(externalId)} will remain pending after this {isPeopleImport ? 'import' : 'sync'}.{' '}
                <button type="button" className="font-semibold underline underline-offset-2" onClick={() => focusAffected(externalId)}>
                  Review {externalPerson(externalId)}
                </button>
              </p>
            ))}
            {collisions.map(([individualId, externalIds]) => (
              <p key={individualId}>
                {externalIds.map(externalPerson).join(' and ')} both select {localPerson(individualId)}. Choose a different person for one of them.{' '}
                <button type="button" className="font-semibold underline underline-offset-2" onClick={() => focusAffected(externalIds[0])}>Review collision</button>
              </p>
            ))}
            {!correctionsReady && <p>The latest established-link correction needs a successful signed preview before you can apply.</p>}
          </div>
        )}

        {applyError && (
          <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-200">
            {isPeopleImport && refreshOnlyError ? (
              <>
                <p className="font-medium">{peopleImportRefreshErrorTitle(refreshOnlyCode)}</p>
                <p className="mt-1">Refresh the plan and review your choices again.</p>
                <button type="button" className="mt-3 font-semibold underline underline-offset-2" onClick={() => void guardedRefresh()}>Refresh plan</button>
              </>
            ) : refreshOnlyError ? (
              <>
                <p className="font-medium">
                  {reviewExpired
                    ? 'This review has expired.'
                    : reviewAlreadyApplied
                      ? 'This review has already been applied.'
                      : 'This review is out of date.'}
                </p>
                <p className="mt-1">At least one choice may no longer be available. Refresh the plan and review the affected people again.</p>
                <p className="mt-1">{peopleSyncErrorMessage(applyError, 'Refresh the plan before applying.')}</p>
                {manualChoices.length > 0 && (
                  <ul className="mt-2 list-disc pl-5">
                    {manualChoices.map((choice) => <li key={`${choice.external}-${choice.local}`}>{choice.external} → {choice.local}</li>)}
                  </ul>
                )}
                <button type="button" className="mt-3 font-semibold underline underline-offset-2" onClick={() => void guardedRefresh()}>Refresh plan</button>
              </>
            ) : isPeopleImport
              ? 'The import could not be applied. Try again.'
              : peopleSyncErrorMessage(applyError, 'Failed to apply sync.')}
          </div>
        )}

        <footer className="flex flex-col gap-3 border-t border-gray-200 pt-5 dark:border-gray-700 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-xs text-gray-500 dark:text-gray-400">
            <p>Nothing is changed until you apply this review.</p>
            {sourceChangeCount > 0 && <p className="mt-1">Save {sourceChangeCount} list source {sourceChangeCount === 1 ? 'change' : 'changes'} reviewed above.</p>}
            {householdChoiceCount > 0 && <p className="mt-1">Save {householdChoiceCount} household {householdChoiceCount === 1 ? 'choice' : 'choices'} and any reviewed display names.</p>}
            {applyBlocked && <p className="mt-1 font-medium text-amber-800 dark:text-amber-200">Preview the latest household choices before applying.</p>}
            {!isPeopleImport && reconciliation.pending > 0 && <p className="mt-1 font-medium text-amber-800 dark:text-amber-200">
              {reconciliation.pending} household or attendance-list {reconciliation.pending === 1 ? 'decision remains' : 'decisions remain'} for later.
            </p>}
          </div>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={applyDisabled}
            className="inline-flex items-center justify-center rounded-md bg-green-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:focus:ring-offset-gray-900"
          >
            {applyLabel}
          </button>
        </footer>
      </fieldset>
    </div>
  );
}
