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

module.exports = { MASS_ARCHIVE_SHARE, MASS_ARCHIVE_MIN, exceedsArchiveThreshold, holdUnsafeArchives };
