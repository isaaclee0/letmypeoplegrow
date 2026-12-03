'use strict';

const linkRepository = require('./linkRepository');
const authority = require('./authority');
const reconciliationKeepRepository = require('./reconciliationKeepRepository');
const { reconciliationKeepFor } = require('./reconciliation');
const { exceedsArchiveThreshold, unconfirmedEmptyListIds } = require('./archiveGuardrails');
const { uniquePlanningCenterLinks } = require('./linkedPlanningCenter');

function stale(message) {
  const error = new Error(`${message} Refresh the signed review before applying.`);
  error.code = 'SYNC_PLAN_STALE';
  error.status = 409;
  return error;
}

function selectedFamilyResolutions(plan, accepted) {
  return (plan.familyConflicts || []).filter((action) => accepted.acceptedFamilyResolutionIds.has(action.id));
}

// Only fresh, complete reads supplied by the orchestrator can establish
// absence. The exact batch/source CAS in apply runs in this same transaction.
async function assertEstablishedMembership(conn, { churchId, provider, plan, accepted, unattended, reviewedApply,
  sourceExpectations, batchConfigurationExpectation, archiveEvidence }) {
  const actions = (plan.archive || []).filter(action => action.reason === 'outside_all_sync_sources' &&
    (action.automatic || (action.archiveHoldReason && accepted.acceptedArchiveIndividualIds.has(action.individualId))));
  const restores = archiveEvidence?.confirmedUnion ? (plan.reactivate || []).filter(
    action => action.automatic && action.reason === 'provider_reappearance') : [];
  if (!actions.length && !restores.length) return;
  if (provider !== 'planning_center' || !plan.authoritative || plan.snapshot?.mode !== 'full' ||
      !(unattended || reviewedApply?.operationKind === 'people_sync') || reviewedApply?.batchId != null ||
      !batchConfigurationExpectation?.requireExactSet || !sourceExpectations?.length ||
      !sourceExpectations.every(expectation => expectation.selectedSource === 'active' && !expectation.draftSourceDigest)) {
    throw stale('Off-list archiving requires a complete review of every active list.');
  }
  const [settings] = await conn.query(
    `SELECT authority_provider, sync_enabled, authoritative_rules_confirmed_at
       FROM people_sync_settings WHERE church_id = ?`, [churchId]);
  if (settings?.authority_provider !== provider || (actions.length && !settings.sync_enabled) || !settings.authoritative_rules_confirmed_at) {
    throw stale('Planning Center must still manage people with its list rules confirmed and sync enabled.');
  }
  const batches = await conn.query(
    `SELECT id, source_status, source_revision, membership_source_revision, membership_read_token, empty_read_pending_since
       FROM people_sync_batches
      WHERE church_id = ? AND provider = ? AND enabled = 1`, [churchId, provider]);
  const reads = archiveEvidence?.memberIdsByBatch;
  if (!(reads instanceof Map) || reads.size !== batches.length || !reads.size ||
      batches.some(batch => batch.source_status !== 'available' || batch.membership_source_revision !== batch.source_revision ||
        !batch.membership_read_token || archiveEvidence.readTokens?.get(batch.id) !== batch.membership_read_token ||
        !(reads.get(batch.id) instanceof Set))) {
    throw stale('One or more active Planning Center lists no longer have a complete healthy read.');
  }
  // Another complete read may have landed after this run fetched the lists,
  // without changing the batch configuration or local identity digest.
  const recorded = await conn.query(
    `SELECT m.batch_id, m.external_person_id FROM people_sync_source_members m
       JOIN people_sync_batches b ON b.church_id = m.church_id AND b.provider = m.provider AND b.id = m.batch_id
      WHERE m.church_id = ? AND m.provider = ? AND b.enabled = 1`, [churchId, provider]);
  const expectedMembers = [...reads.values()].reduce((count, ids) => count + ids.size, 0);
  if (recorded.length !== expectedMembers || recorded.some(row => !reads.get(row.batch_id)?.has(row.external_person_id))) {
    throw stale('The membership of an active Planning Center list changed.');
  }
  const lists = [...reads.values()];
  const members = new Set(lists.flatMap(ids => [...ids]));
  if (restores.some(action => !members.has(action.externalPersonId) || archiveEvidence.lifecycleStates?.get(action.externalPersonId) !== 'active')) {
    throw stale('A Planning Center regular being restored is no longer active on an enabled list.');
  }
  for (const action of actions) {
    if (action.linkRequired !== false || archiveEvidence.lifecycleStates?.get(action.externalPersonId) !== 'active' ||
        members.has(action.externalPersonId) || (unattended && !action.automatic)) {
      throw stale('The provider status or list membership of an off-list regular changed.');
    }
  }
  // This run's read recorded the flag (the read-token check above proves it),
  // so the stored value is the one planning used.
  const emptyReadPending = new Map(batches.map(batch => [batch.id, batch.empty_read_pending_since != null]));
  if (actions.some(action => action.automatic) && unconfirmedEmptyListIds(reads, emptyReadPending).length) {
    throw stale('A Planning Center list is empty. These archives require review.');
  }
}

// An admin approving every held off-list archive in a signed review, while an
// enabled list reads empty, confirms that list is meant to be empty. Leaving
// any of them for now keeps the suspicion: while a list's empty read is
// pending, every off-list archive is held, and the ones left could be that
// list's former members. (Those members can't be told apart here: the empty
// read already replaced the list's recorded membership.)
// assertEstablishedMembership has already verified this run's reads for every
// approved held archive.
async function confirmApprovedEmptyLists(conn, { churchId, provider, plan, accepted, unattended, reviewedApply, archiveEvidence }) {
  if (unattended || !reviewedApply || provider !== 'planning_center') return;
  const held = (plan.archive || []).filter(action => action.reason === 'outside_all_sync_sources' && !action.automatic &&
    action.archiveHoldReason);
  const reads = archiveEvidence?.memberIdsByBatch;
  if (!held.length || held.some(action => !accepted.acceptedArchiveIndividualIds.has(action.individualId)) ||
      !(reads instanceof Map)) return;
  for (const [batchId, memberIds] of reads) {
    if (memberIds?.size) continue;
    await conn.query(
      `UPDATE people_sync_batches SET empty_read_pending_since = NULL
        WHERE church_id = ? AND provider = ? AND id = ? AND enabled = 1 AND empty_read_pending_since IS NOT NULL`,
      [churchId, provider, batchId]);
  }
}

// These flags come exclusively from the freshly rebuilt server plan. Manual
// selections still need the signed review path even in a mixed plan.
async function acceptAutomaticActions(conn, { churchId, provider, plan, accepted, unattended, reviewedApply, activateAuthority }) {
  const byBucket = [
    ['archive', 'acceptedArchiveIndividualIds'], ['familyConflicts', 'acceptedFamilyResolutionIds'],
    ['removeFromGathering', 'acceptedGatheringRemovalIds'], ['renameFamily', 'acceptedFamilyRenameIds'],
    ['updateManagedFields', null], ['linkFamilies', null], ['reactivate', null],
  ];
  if (unattended && byBucket.some(([, key]) => key && accepted[key].size)) throw stale('Manual selections require a signed review.');
  const actions = byBucket.flatMap(([bucket, key]) => (plan[bucket] || [])
    .filter(action => action.automatic === true).map(action => ({ bucket, key, action })));
  if (!actions.length) return false;
  if ((!reviewedApply && !unattended) || provider !== 'planning_center' || !plan.authoritative ||
      plan.operationKind === 'people_import' || plan.snapshot?.mode !== 'full') throw stale('Automatic changes require an authoritative Planning Center sync.');
  const state = await authority.getAuthorityWithConnection(conn, churchId);
  if (state.active !== provider && !(activateAuthority && reviewedApply && state.pending === provider)) throw stale('The people-sync authority changed.');
  const locals = await conn.query(
    'SELECT id, planning_center_id AS planningCenterId, is_active, people_type FROM individuals WHERE church_id = ?', [churchId]);
  const links = await conn.query('SELECT external_person_id AS externalPersonId, individual_id AS individualId FROM external_person_links WHERE church_id = ? AND provider = ?', [churchId, provider]);
  const pairs = uniquePlanningCenterLinks({ churchId, individuals: locals, personLinks: links });
  const offListCount = actions.filter(({ action }) => action.reason === 'outside_all_sync_sources').length;
  if (offListCount) {
    const linkedIds = new Set(pairs.values());
    const regulars = locals.filter(local => linkedIds.has(local.id) && local.is_active && (local.people_type ?? 'regular') === 'regular');
    if (exceedsArchiveThreshold(offListCount, regulars.length)) throw stale('These archives now require individual review.');
  }
  for (const { bucket, key, action } of actions) {
    const members = action.members || action.resolution?.moves || [action];
    if (!members.length || members.some(member => !pairs.has(member.externalPersonId) || pairs.get(member.externalPersonId) !== member.individualId)) {
      throw stale('An established Planning Center person link changed.');
    }
    if (bucket === 'archive' && !['provider_state_archived', 'provider_state_deceased', 'outside_all_sync_sources'].includes(action.reason)) {
      throw stale('The automatic archive reason changed.');
    }
    if (accepted.keptReconciliationIds.has(action.id)) throw stale('An automatic change conflicts with a keep selection.');
    if (action.externalFamilyId) {
      const owners = await conn.query('SELECT id FROM families WHERE church_id = ? AND planning_center_id = ?', [churchId, action.externalFamilyId]);
      const destinationId = action.familyId ?? action.resolution?.destination?.familyId;
      if (owners.some(owner => owner.id !== destinationId)) throw stale('The provider household has a conflicting local owner.');
      if (bucket === 'linkFamilies') {
        const existing = await conn.query('SELECT family_id FROM external_family_links WHERE church_id = ? AND provider = ? AND external_family_id = ?', [churchId, provider, action.externalFamilyId]);
        const residents = await conn.query('SELECT id FROM individuals WHERE church_id = ? AND family_id = ?', [churchId, destinationId]);
        const expectedResidents = new Set(members.map(member => member.individualId));
        if (existing.length || residents.length !== expectedResidents.size || residents.some(person => !expectedResidents.has(person.id))) {
          throw stale('The residents or provider link of the matched family changed.');
        }
      }
    }
    for (const ownership of action.familyOwnership || []) {
      const [family] = await conn.query('SELECT planning_center_id FROM families WHERE church_id = ? AND id = ?', [churchId, ownership.familyId]);
      const owners = await conn.query('SELECT external_family_id FROM external_family_links WHERE church_id = ? AND provider = ? AND family_id = ?', [churchId, provider, ownership.familyId]);
      if (!family || (family.planning_center_id || null) !== ownership.compatibilityId ||
          JSON.stringify(owners.map(row => row.external_family_id).sort()) !== JSON.stringify(ownership.externalIds)) throw stale('The local household ownership changed.');
    }
    const keep = reconciliationKeepFor(bucket, action);
    if (keep) {
      const existing = await conn.query('SELECT fingerprint FROM people_sync_reconciliation_keeps WHERE church_id = ? AND provider = ? AND kind = ? AND subject_key = ?', [churchId, provider, keep.kind, keep.subjectKey]);
      if (existing.some(row => row.fingerprint === keep.fingerprint)) throw stale('An administrator kept this local arrangement.');
    }
    if (key) accepted[key].add(bucket === 'archive' ? action.individualId : action.id);
  }
  return true;
}

async function assertReconciliationAuthority(conn, { churchId, provider, plan, accepted, reviewedApply, activateAuthority, unattended }) {
  if (!accepted.acceptedFamilyResolutionIds.size && !accepted.acceptedGatheringRemovalIds.size) return;
  if ((!reviewedApply && !unattended) || !plan.authoritative || plan.snapshot?.mode !== 'full' || plan.operationKind === 'people_import') {
    throw stale('Reconciliation requires an authoritative, complete signed review.');
  }
  const state = await authority.getAuthorityWithConnection(conn, churchId);
  if (state.active !== provider && !(activateAuthority && state.pending === provider)) {
    throw stale('The people-sync authority changed.');
  }
}

async function applyReviewedFamilies(conn, { churchId, provider, plan, accepted, userId, result, markLinksSeen }) {
  const actions = selectedFamilyResolutions(plan, accepted);
  const claimed = new Set();
  // Check all participants before any move; selected proposals cannot overlap.
  for (const action of actions) {
    const { resolution } = action;
    if (!Array.isArray(resolution.moves) || !resolution.moves.length ||
        !['household', 'detach', 'single_person'].includes(resolution.kind) ||
        (resolution.kind === 'detach' && (action.externalFamilyId !== null || resolution.destination?.kind !== 'none')) ||
        (resolution.kind === 'single_person' && (provider !== 'planning_center' || action.externalFamilyId !== null ||
          resolution.destination?.kind !== 'create' || resolution.moves.length !== 1)) ||
        (resolution.kind === 'household' && (!action.externalFamilyId || !['create', 'existing'].includes(resolution.destination?.kind)))) {
      throw stale('The household proposal is invalid.');
    }
    for (const move of resolution.moves) {
      if (claimed.has(move.individualId) || accepted.acceptedArchiveIndividualIds.has(move.individualId)) {
        throw stale('Household selections conflict with another selected action.');
      }
      claimed.add(move.individualId);
      const rows = await conn.query(
        `SELECT i.family_id FROM individuals i
          JOIN external_person_links l ON l.church_id = i.church_id AND l.individual_id = i.id
         WHERE i.church_id = ? AND i.id = ? AND l.provider = ? AND l.external_person_id = ?`,
        [churchId, move.individualId, provider, move.externalPersonId]
      );
      if (rows.length !== 1 || (rows[0].family_id ?? null) !== move.fromFamilyId) {
        throw stale('A household member or their provider link changed.');
      }
    }
    if (resolution.kind === 'household') {
      const linked = await conn.query(
        `SELECT family_id FROM external_family_links WHERE church_id = ? AND provider = ? AND external_family_id = ?`,
        [churchId, provider, action.externalFamilyId]
      );
      const destination = resolution.destination;
      if (destination.kind === 'create' && linked.length) throw stale('The provider household already has a local family link.');
      if (destination.kind === 'existing') {
        const families = await conn.query(`SELECT planning_center_id FROM families WHERE church_id = ? AND id = ?`, [churchId, destination.familyId]);
        const owners = await conn.query(`SELECT external_family_id FROM external_family_links WHERE church_id = ? AND provider = ? AND family_id = ?`, [churchId, provider, destination.familyId]);
        if (families.length !== 1 || linked.some((row) => row.family_id !== destination.familyId) ||
            owners.some((row) => row.external_family_id !== action.externalFamilyId) ||
            (provider === 'planning_center' && families[0].planning_center_id && families[0].planning_center_id !== action.externalFamilyId)) {
          throw stale('The destination family or its provider ownership changed.');
        }
      }
    }
  }

  for (const action of actions) {
    const { resolution } = action;
    let familyId = null;
    if (resolution.destination.kind === 'existing') familyId = resolution.destination.familyId;
    else if (resolution.destination.kind === 'create') {
      const familyName = typeof resolution.destination.familyName === 'string' ? resolution.destination.familyName.trim() : '';
      if (!familyName) throw stale('The new household is missing its reviewed family name.');
      const inserted = await conn.query(`INSERT INTO families (church_id, family_name, created_by) VALUES (?, ?, ?)`, [churchId, familyName, userId || null]);
      familyId = inserted.insertId;
      result.addFamilies++;
    }
    if (resolution.kind === 'household') {
      await linkRepository.upsertFamilyLinkWithConnection(conn, {
        churchId, provider, externalFamilyId: action.externalFamilyId, familyId,
        linkSource: 'manual', markSeen: markLinksSeen,
      });
      if (provider === 'planning_center') await conn.query(
        `UPDATE families SET planning_center_id = ?, updated_at = datetime('now') WHERE church_id = ? AND id = ?`,
        [action.externalFamilyId, churchId, familyId]
      );
      result.linkFamilies++;
    }
    for (const move of resolution.moves) {
      const updated = await conn.query(
        `UPDATE individuals SET family_id = ?, updated_at = datetime('now')
          WHERE church_id = ? AND id = ? AND family_id IS ?`,
        [familyId, churchId, move.individualId, move.fromFamilyId]
      );
      if (updated.affectedRows !== 1) throw stale('A household member changed.');
      result.moveFamily++;
    }
    result.familyConflicts++;
  }
}

async function removeReviewedLegacyMembership(conn, { churchId, provider, action }) {
  const links = await conn.query(
    `SELECT individual_id FROM external_person_links WHERE church_id = ? AND provider = ? AND external_person_id = ?`,
    [churchId, provider, action.externalPersonId]
  );
  if (links.length !== 1 || links[0].individual_id !== action.individualId) throw stale('The attendance-list member identity changed.');
  const sources = await conn.query(
    `SELECT id, enabled, provider, gathering_auto_remove_enabled FROM people_sync_batches WHERE church_id = ? AND gathering_type_id = ? ORDER BY id`,
    [churchId, action.gatheringTypeId]
  );
  if (!sources.length || sources.some((source) => !source.enabled || source.provider !== provider ||
      (action.automatic && !source.gathering_auto_remove_enabled)) ||
      JSON.stringify(sources.map(({ id }) => id)) !== JSON.stringify(action.sourceBatchIds)) {
    throw stale('The attendance-list sync sources changed.');
  }
  const deleted = await conn.query(
    `DELETE FROM gathering_lists WHERE church_id = ? AND gathering_type_id = ? AND individual_id = ?
       AND added_by_sync_batch_id IS NULL AND added_by_pco_batch_id IS NULL
       AND (? = 0 OR added_by IS ?)`,
    [churchId, action.gatheringTypeId, action.individualId, action.automatic || Object.hasOwn(action, 'addedBy') ? 1 : 0, action.addedBy ?? null]
  );
  if (deleted.affectedRows !== 1) throw stale('The attendance-list membership or its ownership changed.');
  return deleted;
}

// Remember "keep LMPG as it is" choices, and forget any older keep on a
// subject the reviewer has now accepted. Keys come from the signed plan
// actions, never from client-supplied facts.
async function persistReconciliationKeeps(conn, { churchId, provider, plan, accepted, reviewedApply, userId }) {
  const kept = accepted.keptReconciliationIds || new Set();
  const acceptedIds = [...(accepted.acceptedFamilyResolutionIds || []), ...(accepted.acceptedGatheringRemovalIds || [])];
  if (!kept.size && !acceptedIds.length) return;
  if (kept.size && (!reviewedApply || !plan.authoritative || plan.operationKind === 'people_import')) {
    throw stale('Keeping a difference requires an authoritative, signed review.');
  }
  const byId = new Map([
    ...(plan.familyConflicts || []).map((action) => [action.id, ['familyConflicts', action]]),
    ...(plan.removeFromGathering || []).map((action) => [action.id, ['removeFromGathering', action]]),
  ]);
  for (const id of kept) {
    const [bucket, action] = byId.get(id) || [];
    const key = action ? reconciliationKeepFor(bucket, action) : null;
    if (!key) throw stale('A kept difference is no longer part of this review.');
    await reconciliationKeepRepository.upsertKeepWithConnection(conn, { churchId, provider, ...key, userId });
  }
  for (const id of acceptedIds) {
    const [bucket, action] = byId.get(id) || [];
    const key = action ? reconciliationKeepFor(bucket, action) : null;
    if (key) {
      await reconciliationKeepRepository.deleteKeepBySubjectWithConnection(conn, {
        churchId, provider, kind: key.kind, subjectKey: key.subjectKey,
      });
    }
  }
}

module.exports = { assertEstablishedMembership, confirmApprovedEmptyLists, acceptAutomaticActions, assertReconciliationAuthority, applyReviewedFamilies, removeReviewedLegacyMembership, persistReconciliationKeeps };
