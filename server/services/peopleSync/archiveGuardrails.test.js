'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { holdUnsafeArchives, holdActionsWithoutMembership, emptyReadPendingAfter, unconfirmedEmptyListIds } = require('./archiveGuardrails');

for (const [count, regulars, healthy, enabled, expected] of [
  [6, 40, true, true, 'mass_archive'], [5, 20, true, true, null],
  [6, 60, true, true, null], [6, 100, true, true, null],
  [1, 20, false, true, 'unhealthy_source'], [1, 20, true, false, 'sync_paused'],
]) {
  test(`guard ${count} of ${regulars} linked regulars, healthy=${healthy}, enabled=${enabled}`, () => {
    const offList = Array.from({ length: count }, (_, i) => ({
      id: 'archive:' + i, individualId: i + 1, reason: 'outside_all_sync_sources', automatic: true,
    }));
    const terminal = { reason: 'provider_state_archived', automatic: true };
    const result = holdUnsafeArchives({ archive: [...offList, terminal] }, {
      activeLinkedRegularCount: regulars, allSourcesHealthy: healthy, syncEnabled: enabled,
    });
    assert.equal(result.held, expected);
    assert.equal(result.plan.archive.filter(a => a.automatic).length, expected ? 1 : count + 1);
    assert.deepEqual(result.plan.archive.at(-1), terminal);
  });
}

for (const confirmedUnion of [true, false]) {
  test(`missing membership evidence holds off-list archives and ${confirmedUnion ? 'defers' : 'keeps'} list-based restores`, () => {
    const offList = { id: 'archive:a', externalPersonId: 'a', individualId: 1, reason: 'outside_all_sync_sources', linkRequired: false, automatic: true };
    const terminal = { id: 'archive:b', externalPersonId: 'b', individualId: 2, reason: 'provider_state_archived', automatic: true };
    const restore = { id: 'reactivate:c', externalPersonId: 'c', individualId: 3, reason: 'provider_reappearance', automatic: true };
    const matched = { id: 'reactivate:d', externalPersonId: 'd', individualId: 4, reason: 'provider_reappearance' };
    const update = { id: 'update:e', reason: 'provider_managed_fields', automatic: true };
    const plan = { archive: [offList, terminal], reactivate: [restore, matched], updateManagedFields: [update], skipped: [] };
    const result = holdActionsWithoutMembership(plan, { confirmedUnion });
    const { automatic, ...held } = offList;
    void automatic;
    assert.deepEqual(result.archive, [{ ...held, archiveHoldReason: 'unhealthy_source' }, terminal]);
    assert.deepEqual(result.reactivate, confirmedUnion ? [matched] : [restore, matched]);
    assert.deepEqual(result.skipped, confirmedUnion
      ? [{ id: 'skipped:c:3:membership_unrecorded', externalPersonId: 'c', individualId: 3, reason: 'membership_unrecorded' }] : []);
    assert.deepEqual(result.updateManagedFields, [update]);
    assert.equal(plan.archive[0].automatic, true);
  });
}

test('missing membership evidence leaves a plan without dependent actions unchanged', () => {
  const plan = { archive: [{ reason: 'provider_state_deceased', automatic: true }], reactivate: [], skipped: [] };
  assert.equal(holdActionsWithoutMembership(plan, { confirmedUnion: true }), plan);
});

test('an empty read is suspect only after a populated or still-suspect read, or an unknown one', () => {
  assert.equal(emptyReadPendingAfter({ hadMembers: true, emptyReadPending: false }, 0), true);
  assert.equal(emptyReadPendingAfter({ hadMembers: false, emptyReadPending: true }, 0), true);
  assert.equal(emptyReadPendingAfter({ hadMembers: false, emptyReadPending: false }, 0), false);
  assert.equal(emptyReadPendingAfter(null, 0), true);
  assert.equal(emptyReadPendingAfter({ hadMembers: false, emptyReadPending: true }, 2), false);
});

test('only empty lists whose empty read is pending or unknown are unconfirmed', () => {
  const reads = new Map([[1, new Set()], [2, new Set()], [3, new Set(['a'])], [4, new Set()]]);
  assert.deepEqual(unconfirmedEmptyListIds(reads, new Map([[1, true], [2, false], [3, true]])), [1, 4]);
});
