import { describe, expect, it } from 'vitest';
import {
  buildSyncSelections,
  initializeSyncSelectionState,
  incompleteIdentityExternalIds,
  initializeIdentityDecisions,
  notFoundReviewState,
} from './syncSelections';
import type { PeopleSyncPlan, PeopleSyncPlanSummary, PeopleSyncReview } from './types';

function stateWith(overrides: Partial<Parameters<typeof buildSyncSelections>[0]> = {}) {
  return {
    identityDecisions: {},
    ambiguousChoices: {},
    skippedExternalIds: new Set<string>(),
    visitorChoices: {},
    acceptedArchiveIds: new Set<number>(),
    acceptedFamilyRenameIds: new Set<string>(),
    ...overrides,
  };
}

function reviewWithIdentityContext(): PeopleSyncReview {
  const plan: PeopleSyncPlan = {
    provider: 'elvanto',
    authoritative: false,
    snapshot: { fetchedAt: null, mode: 'full' },
    reviewContext: {
      version: 2,
      manualCandidateIndividualIds: [11, 12],
      identities: {
        'ext-accept': {
          suggestedIndividualId: 10,
          candidateIndividualIds: [10],
          excludedIndividualIds: [],
          held: false,
          canCreate: true,
          createPerson: null,
        },
        'ext-create': {
          suggestedIndividualId: null,
          candidateIndividualIds: [],
          excludedIndividualIds: [],
          held: false,
          canCreate: true,
          createPerson: null,
        },
        'ext-held': {
          suggestedIndividualId: 11,
          candidateIndividualIds: [11],
          excludedIndividualIds: [],
          held: true,
          canCreate: true,
          createPerson: null,
        },
        'ext-ambiguous': {
          suggestedIndividualId: null,
          candidateIndividualIds: [11, 12],
          excludedIndividualIds: [],
          held: false,
          canCreate: true,
          createPerson: null,
        },
      },
    },
    linkPeople: [],
    linkFamilies: [],
    addPeople: [{
      id: 'addPeople:ext-create',
      externalPersonId: 'ext-create',
      firstName: 'New',
      lastName: 'Person',
      isChild: null,
      familyId: null,
      peopleType: 'regular',
      reason: 'unmatched',
      reviewRequired: true,
    }],
    addFamilies: [],
    updateManagedFields: [],
    promoteToRegular: [],
    demoteToLocalVisitor: [],
    archive: [],
    reactivate: [],
    moveFamily: [],
    renameFamily: [],
    addToGathering: [],
    removeFromGathering: [],
    ambiguousPeople: [],
    familyConflicts: [],
    unmatchedLocalRegulars: [],
    skipped: [],
  };
  const summary: PeopleSyncPlanSummary = {
    linkPeople: 0,
    linkFamilies: 0,
    addPeople: 1,
    addFamilies: 0,
    updateManagedFields: 0,
    promoteToRegular: 0,
    demoteToLocalVisitor: 0,
    archive: 0,
    reactivate: 0,
    moveFamily: 0,
    renameFamily: 0,
    addToGathering: 0,
    removeFromGathering: 0,
    ambiguousPeople: 0,
    familyConflicts: 0,
    unmatchedLocalRegulars: 0,
    skipped: 0,
  };
  return {
    runId: 1,
    reviewToken: 'review-token',
    decisionContractVersion: 2,
    summary,
    plan,
    snapshot: plan.snapshot,
  };
}

describe('buildSyncSelections', () => {
  it('counts accepted identities once and requires a choice if every suggestion for a regular is rejected', () => {
    const review = reviewWithIdentityContext();
    review.plan.conditionalNotFoundRegulars = [
      { id: 'maybe-10', group: 'not_in_pco', individualId: 10, externalPersonId: null, pendingExternalIds: ['ext-accept', 'ext-ambiguous'] },
    ];
    review.plan.unmatchedLocalRegulars = [{ id: 'row-12', group: 'not_in_pco', individualId: 12, externalPersonId: null }];
    const state = initializeSyncSelectionState(review);
    state.identityDecisions['ext-create'] = { outcome: 'link', individualId: 12 };
    expect(notFoundReviewState(review.plan, state)).toMatchObject({ rows: [], pending: false, decisions: {} });
    state.identityDecisions['ext-accept'] = { outcome: 'defer' };
    expect(notFoundReviewState(review.plan, state)).toMatchObject({ rows: [], pending: true });
    state.identityDecisions['ext-ambiguous'] = { outcome: 'link', individualId: 11 };
    expect(notFoundReviewState(review.plan, state)).toMatchObject({ rows: [{ individualId: 10 }], pending: false, undecided: true });
    state.notFoundDecisions['10'] = { action: 'keep_visitor' };
    expect(notFoundReviewState(review.plan, state)).toMatchObject({ decisions: { '10': { action: 'keep_visitor' } }, undecided: false });
  });

  it('initializes empty link corrections for each refreshed review state', () => {
    const review = reviewWithIdentityContext();
    const first = initializeSyncSelectionState(review);
    const refreshed = initializeSyncSelectionState({ ...review, reviewToken: 'fresh-review-token' });

    expect(first.linkCorrections).toEqual({});
    expect(refreshed.linkCorrections).toEqual({});
  });

  it('serializes canonical link corrections with V2 identity decisions', () => {
    const state = stateWith({
      linkCorrections: {
        'ext-b': { outcome: 'unlink', fromIndividualId: 20 },
        'ext-a': { outcome: 'relink', fromIndividualId: 10, individualId: 30 },
      },
    });

    expect(buildSyncSelections(state).linkCorrections).toEqual({
      'ext-a': { outcome: 'relink', fromIndividualId: 10, individualId: 30 },
      'ext-b': { outcome: 'unlink', fromIndividualId: 20 },
    });
  });

  it('serializes each v2 identity outcome and destructive selections in stable order', () => {
    expect(buildSyncSelections({
      identityDecisions: {
        'ext-4': { outcome: 'defer' },
        'ext-2': { outcome: 'link', individualId: 12, excludeIndividualId: 11 },
        'ext-3': { outcome: 'create' },
        'ext-1': { outcome: 'accept' },
      },
      ambiguousChoices: {},
      skippedExternalIds: new Set(),
      visitorChoices: {},
      acceptedArchiveIds: new Set([9]),
      acceptedFamilyRenameIds: new Set(['renameFamily:4']),
    })).toEqual({
      decisionContractVersion: 2,
      identityDecisions: {
        'ext-1': { outcome: 'accept' },
        'ext-2': { outcome: 'link', individualId: 12, excludeIndividualId: 11 },
        'ext-3': { outcome: 'create' },
        'ext-4': { outcome: 'defer' },
      },
      acceptArchiveIndividualIds: [9],
      acceptFamilyRenameIds: ['renameFamily:4'],
    });
  });

  it('defaults deterministic suggestions and unmatched additions without deciding held or ambiguous identities', () => {
    const review = reviewWithIdentityContext();
    const decisions = initializeIdentityDecisions(review);

    expect(decisions).toEqual({
      'ext-accept': { outcome: 'accept' },
      'ext-ambiguous': null,
      'ext-create': { outcome: 'create' },
      'ext-held': null,
    });
    expect(incompleteIdentityExternalIds({
      identityDecisions: decisions,
      ambiguousChoices: {},
      skippedExternalIds: new Set(),
      visitorChoices: {},
      acceptedArchiveIds: new Set(),
      acceptedFamilyRenameIds: new Set(),
    }, review.plan.reviewContext)).toEqual(['ext-ambiguous', 'ext-held']);
  });

  it('serializes only reviewer decisions into a deterministic apply payload', () => {
    expect(buildSyncSelections({
      ambiguousChoices: { ext2: null, ext1: 7 },
      skippedExternalIds: new Set(['ext3', 'ext0']),
      visitorChoices: { ext5: null, ext4: 'promote' },
      acceptedArchiveIds: new Set([10, 2]),
      acceptedFamilyRenameIds: new Set(['renameFamily:20', 'renameFamily:3']),
    })).toEqual({
      ambiguous: { ext1: 7 },
      skipExternalPersonIds: ['ext0', 'ext3'],
      visitorChoices: { ext4: 'promote' },
      acceptArchiveIndividualIds: [2, 10],
      acceptFamilyRenameIds: ['renameFamily:20', 'renameFamily:3'],
    });
  });
});
