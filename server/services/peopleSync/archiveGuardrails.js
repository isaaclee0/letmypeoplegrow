'use strict';

const MASS_ARCHIVE_SHARE = 0.10;
const MASS_ARCHIVE_MIN = 5;

function exceedsArchiveThreshold(count, activeLinkedRegularCount) {
  return count > MASS_ARCHIVE_MIN && count > activeLinkedRegularCount * MASS_ARCHIVE_SHARE;
}

function holdUnsafeArchives(plan, { activeLinkedRegularCount, allSourcesHealthy, syncEnabled }) {
  const candidates = plan.archive.filter(action => action.automatic && action.reason === 'outside_all_sync_sources');
  let held = null;
  if (candidates.length) {
    if (!syncEnabled) held = 'sync_paused';
    else if (!allSourcesHealthy) held = 'unhealthy_source';
    else if (exceedsArchiveThreshold(candidates.length, activeLinkedRegularCount)) held = 'mass_archive';
  }
  if (!held) return { plan, held };
  const heldIds = new Set(candidates.map(action => action.id));
  return { held, plan: { ...plan, archive: plan.archive.map(action => {
    if (!heldIds.has(action.id)) return action;
    const { automatic, ...reviewAction } = action;
    return { ...reviewAction, archiveHoldReason: held };
  }) } };
}

// Apply rejects a whole plan as stale when it carries an off-list archive or
// a list-based restore without this run's recorded list membership. When the
// orchestrator knows that evidence is missing, it holds those archives for
// review and defers those restores, so the rest of the run still applies. A
// reactivation without `automatic` would apply unchecked, so a restore is
// dropped for this run (listed in skipped) and proposed again by the next run
// that records membership. Restores need the evidence only for a confirmed
// complete-list union, matching apply's own check.
function holdActionsWithoutMembership(plan, { confirmedUnion }) {
  const isHeld = action => action.automatic && action.reason === 'outside_all_sync_sources';
  const isDeferred = action => confirmedUnion && action.automatic && action.reason === 'provider_reappearance';
  const deferred = (plan.reactivate || []).filter(isDeferred);
  if (!(plan.archive || []).some(isHeld) && !deferred.length) return plan;
  const skipped = [...(plan.skipped || []), ...deferred.map(({ externalPersonId, individualId }) => ({
    id: `skipped:${encodeURIComponent(externalPersonId)}:${individualId}:membership_unrecorded`,
    externalPersonId, individualId, reason: 'membership_unrecorded',
  }))].sort((left, right) => String(left.id).localeCompare(String(right.id), 'en'));
  return {
    ...plan,
    archive: (plan.archive || []).map(action => {
      if (!isHeld(action)) return action;
      const { automatic, ...reviewAction } = action;
      return { ...reviewAction, archiveHoldReason: 'unhealthy_source' };
    }),
    reactivate: (plan.reactivate || []).filter(action => !isDeferred(action)),
    skipped,
  };
}

module.exports = { MASS_ARCHIVE_SHARE, MASS_ARCHIVE_MIN, exceedsArchiveThreshold, holdUnsafeArchives, holdActionsWithoutMembership };
