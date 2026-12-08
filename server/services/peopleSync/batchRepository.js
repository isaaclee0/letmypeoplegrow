const crypto = require('node:crypto');
const Database = require('../../config/database');
const { assertSourceForProvider, normalizeProviderSource, digestSourceIdentity } = require('./sourceModel');
const { assertPlanningCenterBatchOperational } = require('./legacyBatch');
const { listCurrentUnresolvedIdentityCounts } = require('./pendingIdentityProjection');

const PROVIDERS = new Set(['planning_center', 'elvanto']);
const PEOPLE_TYPES = new Set(['regular', 'local_visitor', 'traveller_visitor']);
const RUN_STATUSES = new Set(['review_required', 'applied', 'failed', 'cancelled']);

function assertProvider(provider) {
  if (!PROVIDERS.has(provider)) throw new Error(`Unsupported people-sync provider: ${provider}`);
}

function sourceFromColumns(row, prefix = '') {
  const externalId = row[`${prefix}source_external_id`];
  return externalId ? {
    kind: row[`${prefix}source_kind`],
    externalId,
    name: row[`${prefix}source_name`],
  } : null;
}

function toBatch(row) {
  if (!row) return null;
  const source = sourceFromColumns(row);
  const draftSource = sourceFromColumns(row, 'draft_');
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    enabled: Boolean(row.enabled),
    source,
    sourceRevision: Number(row.source_revision),
    draftSource,
    draftSourceBaseRevision: row.draft_source_base_revision === null ? null : Number(row.draft_source_base_revision),
    draftSourceUpdatedAt: row.draft_source_updated_at,
    needsSourceReview: row.draft_source_external_id !== null,
    initialSourceReviewPending: row.source_external_id === null,
    sourceStatus: row.source_status,
    sourceStatusCheckedAt: row.source_status_checked_at,
    sourceStatusErrorCode: row.source_status_error_code,
    defaultPeopleType: row.default_people_type,
    gatheringTypeId: row.gathering_type_id,
    gatheringAutoRemoveEnabled: Boolean(row.gathering_auto_remove_enabled),
    scheduleEnabled: Boolean(row.schedule_enabled),
    scheduleFrequency: row.schedule_frequency,
    scheduleDay: Number(row.schedule_day),
    legacyProviderBatchId: row.legacy_provider_batch_id,
    lastExternalWatermark: row.last_external_watermark,
    lastSyncAt: row.last_sync_at,
    lastSyncResult: row.last_sync_result,
  };
}

function staleSourceExpectation(message = 'A sync source changed after this reconciliation started. Refresh and try again.') {
  const error = new Error(message);
  error.code = 'SYNC_PLAN_STALE';
  error.status = 409;
  return error;
}

function planAffectingBatchConfiguration(batch) {
  const batchId = Number(batch?.id);
  const gatheringTypeId = batch?.gatheringTypeId === null || batch?.gatheringTypeId === undefined
    ? null
    : Number(batch.gatheringTypeId);
  const legacyProviderBatchId = batch?.provider !== 'planning_center' ||
    batch?.legacyProviderBatchId === null || batch?.legacyProviderBatchId === undefined
    ? null
    : Number(batch.legacyProviderBatchId);
  if (!Number.isSafeInteger(batchId) || batchId <= 0 ||
      !PEOPLE_TYPES.has(batch?.defaultPeopleType) ||
      (gatheringTypeId !== null && (!Number.isSafeInteger(gatheringTypeId) || gatheringTypeId <= 0)) ||
      (legacyProviderBatchId !== null && (!Number.isSafeInteger(legacyProviderBatchId) || legacyProviderBatchId <= 0))) {
    throw new Error('Invalid plan-affecting batch configuration');
  }
  return {
    batchId,
    enabled: Boolean(batch.enabled),
    defaultPeopleType: batch.defaultPeopleType,
    gatheringTypeId,
    gatheringAutoRemoveEnabled: Boolean(batch.gatheringAutoRemoveEnabled),
    legacyProviderBatchId,
  };
}

function buildPlanAffectingBatchConfigurationExpectation(batches, { requireExactSet = false } = {}) {
  if (!Array.isArray(batches) || batches.length === 0 || typeof requireExactSet !== 'boolean') {
    throw new Error('At least one plan-affecting batch configuration is required');
  }
  const configurations = batches
    .map(planAffectingBatchConfiguration)
    .sort((left, right) => left.batchId - right.batchId);
  const batchIds = configurations.map(({ batchId }) => batchId);
  if (new Set(batchIds).size !== batchIds.length) {
    throw new Error('Plan-affecting batch configurations must have unique batch IDs');
  }
  const configurationDigest = crypto.createHash('sha256')
    .update(JSON.stringify({ requireExactSet, configurations }))
    .digest('hex');
  return { version: 1, batchIds, configurationDigest, requireExactSet };
}

async function assertPlanAffectingBatchConfigurationWithConnection(conn, {
  churchId, provider, expectation,
}) {
  assertProvider(provider);
  if (expectation?.version !== 1 || !Array.isArray(expectation.batchIds) || expectation.batchIds.length === 0 ||
      typeof expectation.configurationDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectation.configurationDigest) ||
      typeof expectation.requireExactSet !== 'boolean') {
    throw new Error('Invalid plan-affecting batch configuration expectation');
  }
  const rows = await conn.query(
    `SELECT * FROM people_sync_batches
      WHERE church_id = ? AND provider = ?
      ORDER BY id`,
    [churchId, provider]
  );
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]));
  const expectedIds = expectation.batchIds.map(Number);
  if (expectedIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(expectedIds).size !== expectedIds.length) {
    throw new Error('Invalid plan-affecting batch configuration expectation IDs');
  }
  const currentBatches = expectedIds.map((batchId) => toBatch(rowsById.get(batchId))).filter(Boolean);
  if (currentBatches.length !== expectedIds.length) throw staleSourceExpectation('Sync batch configuration changed after this reconciliation started. Refresh and try again.');

  if (expectation.requireExactSet) {
    const currentEnabledIds = rows.filter((row) => Boolean(row.enabled)).map((row) => Number(row.id));
    const sortedExpectedIds = [...expectedIds].sort((a, b) => a - b);
    if (currentEnabledIds.length !== expectedIds.length ||
        currentEnabledIds.some((batchId, index) => batchId !== sortedExpectedIds[index])) {
      throw staleSourceExpectation('Sync batch configuration changed after this reconciliation started. Refresh and try again.');
    }
  }

  const currentExpectation = buildPlanAffectingBatchConfigurationExpectation(currentBatches, {
    requireExactSet: expectation.requireExactSet,
  });
  if (currentExpectation.configurationDigest !== expectation.configurationDigest) {
    throw staleSourceExpectation('Sync batch configuration changed after this reconciliation started. Refresh and try again.');
  }
}

async function assertSourceExpectationsWithConnection(conn, {
  churchId, provider, expectations, requireExactSet = false,
}) {
  assertProvider(provider);
  if (!Array.isArray(expectations) || expectations.length === 0) {
    throw new Error('At least one source expectation is required');
  }
  if (typeof requireExactSet !== 'boolean') {
    throw new Error('requireExactSet must be a boolean');
  }
  const rows = await conn.query(
    `SELECT * FROM people_sync_batches
      WHERE church_id = ? AND provider = ? AND enabled = 1
      ORDER BY id`,
    [churchId, provider]
  );
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]));
  const seenBatchIds = new Set();
  for (const expectation of expectations) {
    const batchId = Number(expectation?.batchId);
    if (!Number.isSafeInteger(batchId) || batchId <= 0 || seenBatchIds.has(batchId)) {
      throw new Error('Source expectations must contain unique positive batch IDs');
    }
    seenBatchIds.add(batchId);
    if (!Number.isSafeInteger(expectation.sourceRevision) || expectation.sourceRevision < 1 ||
        !['active', 'draft'].includes(expectation.selectedSource)) {
      throw new Error('Invalid source expectation');
    }

    const row = rowsById.get(batchId);
    const current = toBatch(row);
    const currentActiveDigest = current?.source ? digestSourceIdentity(current.source) : null;
    const currentDraftDigest = current?.draftSource ? digestSourceIdentity(current.draftSource) : null;
    if (!current || !current.enabled ||
        current.sourceRevision !== expectation.sourceRevision ||
        currentActiveDigest !== (expectation.activeSourceDigest ?? null) ||
        currentDraftDigest !== (expectation.draftSourceDigest ?? null) ||
        current.draftSourceBaseRevision !== (expectation.draftSourceBaseRevision ?? null) ||
        (expectation.selectedSource === 'active' && !current.source) ||
        (expectation.selectedSource === 'draft' && !current.draftSource)) {
      throw staleSourceExpectation();
    }
  }
  if (requireExactSet && (rows.length !== seenBatchIds.size || rows.some((row) => !seenBatchIds.has(Number(row.id))))) {
    throw staleSourceExpectation();
  }
}

async function getBatch(churchId, provider, batchId) {
  assertProvider(provider);
  const rows = await Database.queryForChurch(churchId, `SELECT * FROM people_sync_batches
    WHERE id = ? AND church_id = ? AND provider = ?`, [batchId, churchId, provider]);
  return withUnresolvedIdentityCounts(churchId, provider, rows.map(toBatch)).then(([batch]) => batch || null);
}

async function withUnresolvedIdentityCounts(churchId, provider, batches) {
  if (batches.length === 0) return [];
  const counts = await listCurrentUnresolvedIdentityCounts(churchId, provider, batches);
  return batches.map((batch) => ({
    ...batch,
    unresolvedIdentityCount: counts.get(Number(batch.id)) ?? null,
  }));
}

async function listBatches(churchId, provider) {
  assertProvider(provider);
  const rows = await Database.queryForChurch(churchId, `SELECT * FROM people_sync_batches
    WHERE church_id = ? AND provider = ? ORDER BY id`, [churchId, provider]);
  return withUnresolvedIdentityCounts(churchId, provider, rows.map(toBatch));
}

async function listEnabledBatches(churchId, provider) {
  assertProvider(provider);
  const rows = await Database.queryForChurch(churchId, `SELECT * FROM people_sync_batches
    WHERE church_id = ? AND provider = ? AND enabled = 1 ORDER BY id`, [churchId, provider]);
  return withUnresolvedIdentityCounts(churchId, provider, rows.map(toBatch));
}

function normaliseBatchInput(input) {
  const {
    churchId, provider, name, enabled = true, defaultPeopleType = 'regular', gatheringTypeId = null,
    gatheringAutoRemoveEnabled = false, scheduleEnabled = false, scheduleFrequency = 'weekly', scheduleDay = 1,
    legacyProviderBatchId = null, initialDraftSource,
  } = input || {};
  assertProvider(provider);
  if (!churchId || typeof name !== 'string' || !name.trim()) throw new Error('A batch name is required');
  if (!PEOPLE_TYPES.has(defaultPeopleType)) throw new Error('Invalid default people type');
  if (initialDraftSource !== undefined) assertSourceForProvider(provider, initialDraftSource);
  return {
    churchId, provider, name: name.trim(), enabled: Boolean(enabled), defaultPeopleType, gatheringTypeId,
    gatheringAutoRemoveEnabled: Boolean(gatheringAutoRemoveEnabled), scheduleEnabled: Boolean(scheduleEnabled),
    scheduleFrequency, scheduleDay, legacyProviderBatchId,
    initialDraftSource: initialDraftSource === undefined ? undefined : normalizeProviderSource(provider, initialDraftSource),
  };
}

async function createBatch(input) {
  const batch = normaliseBatchInput(input);
  const draft = batch.initialDraftSource;
  const result = await Database.queryForChurch(batch.churchId, `INSERT INTO people_sync_batches
    (church_id, provider, name, enabled, default_people_type, gathering_type_id, gathering_auto_remove_enabled,
     schedule_enabled, schedule_frequency, schedule_day, legacy_provider_batch_id, draft_source_kind,
     draft_source_external_id, draft_source_name, draft_source_base_revision, draft_source_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END)`, [
    batch.churchId, batch.provider, batch.name, batch.enabled, batch.defaultPeopleType, batch.gatheringTypeId,
    batch.gatheringAutoRemoveEnabled, batch.scheduleEnabled, batch.scheduleFrequency, batch.scheduleDay,
    batch.legacyProviderBatchId, draft?.kind ?? null, draft?.externalId ?? null, draft?.name ?? null,
    draft ? 1 : null, draft ? 1 : 0,
  ]);
  return getBatch(batch.churchId, batch.provider, result.insertId);
}

async function saveSourceDraft({ churchId, provider, batchId, source }) {
  assertProvider(provider);
  const normalized = normalizeProviderSource(provider, source);
  assertPlanningCenterBatchOperational(await getBatch(churchId, provider, batchId));
  const result = await Database.queryForChurch(churchId, `UPDATE people_sync_batches
    SET draft_source_kind = ?, draft_source_external_id = ?, draft_source_name = ?,
      name = CASE
        WHEN provider = 'elvanto' AND source_external_id IS NULL THEN ?
        ELSE name
      END,
      draft_source_base_revision = source_revision, draft_source_updated_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND church_id = ? AND provider = ?`, [
    normalized.kind, normalized.externalId, normalized.name, normalized.name, batchId, churchId, provider,
  ]);
  return result.affectedRows > 0 ? getBatch(churchId, provider, batchId) : null;
}

async function discardSourceDraft(churchId, provider, batchId) {
  assertProvider(provider);
  const current = await getBatch(churchId, provider, batchId);
  assertPlanningCenterBatchOperational(current);
  if (current?.initialSourceReviewPending) {
    const error = new Error('The initial source must be reviewed before this batch can run.');
    error.code = 'SYNC_SOURCE_INITIAL_REVIEW_REQUIRED';
    throw error;
  }
  const result = await Database.queryForChurch(churchId, `UPDATE people_sync_batches
    SET draft_source_kind = NULL, draft_source_external_id = NULL, draft_source_name = NULL,
      draft_source_base_revision = NULL, draft_source_updated_at = NULL, updated_at = datetime('now')
    WHERE id = ? AND church_id = ? AND provider = ?`, [batchId, churchId, provider]);
  return result.affectedRows > 0 ? getBatch(churchId, provider, batchId) : null;
}

async function promoteSourceDraftWithConnection(conn, {
  churchId, provider, batchId, expectedBaseRevision, expectedDraftDigest,
}) {
  assertProvider(provider);
  const readOne = async (sql, params) => typeof conn.query === 'function'
    ? (await conn.query(sql, params))[0]
    : conn.prepare(sql).get(...params);
  const write = async (sql, params) => typeof conn.query === 'function'
    ? await conn.query(sql, params)
    : conn.prepare(sql).run(...params);
  const row = await readOne(`SELECT * FROM people_sync_batches
    WHERE id = ? AND church_id = ? AND provider = ?`, [batchId, churchId, provider]);
  assertPlanningCenterBatchOperational(toBatch(row));
  const draft = row ? sourceFromColumns(row, 'draft_') : null;
  if (!row || !draft || row.source_revision !== expectedBaseRevision ||
      row.draft_source_base_revision !== expectedBaseRevision ||
      digestSourceIdentity(draft) !== expectedDraftDigest) {
    const error = new Error('Sync source draft is stale');
    error.code = 'SYNC_SOURCE_DRAFT_STALE';
    throw error;
  }
  const result = await write(`UPDATE people_sync_batches
    SET source_kind = draft_source_kind, source_external_id = draft_source_external_id, source_name = draft_source_name,
        name = CASE
          WHEN provider IN ('planning_center', 'elvanto') THEN draft_source_name
          ELSE name
        END,
        source_revision = source_revision + 1, draft_source_kind = NULL, draft_source_external_id = NULL,
        draft_source_name = NULL, draft_source_base_revision = NULL, draft_source_updated_at = NULL,
        source_status = 'unknown', source_status_checked_at = NULL, source_status_error_code = NULL,
        updated_at = datetime('now')
    WHERE id = ? AND church_id = ? AND provider = ? AND source_revision = ? AND draft_source_base_revision = ?
      AND draft_source_kind = ? AND draft_source_external_id = ?`, [
    batchId, churchId, provider, expectedBaseRevision, expectedBaseRevision, draft.kind, draft.externalId,
  ]);
  if ((result.affectedRows ?? result.changes) !== 1) {
    const error = new Error('Sync source draft is stale');
    error.code = 'SYNC_SOURCE_DRAFT_STALE';
    throw error;
  }
  if (provider === 'planning_center') {
    await write('UPDATE people_sync_settings SET pending_list_removal_review = NULL WHERE church_id = ?', [churchId]);
  }
  return toBatch(await readOne(`SELECT * FROM people_sync_batches
    WHERE id = ? AND church_id = ? AND provider = ?`, [batchId, churchId, provider]));
}

function normalizeSourcePromotions(promotions) {
  if (!Array.isArray(promotions)) throw new Error('Source promotions must be an array');
  const seenBatchIds = new Set();
  const normalized = promotions.map((promotion) => {
    if (!promotion || typeof promotion !== 'object' || Array.isArray(promotion) ||
        !Number.isSafeInteger(promotion.batchId) || promotion.batchId <= 0 ||
        !Number.isSafeInteger(promotion.expectedBaseRevision) || promotion.expectedBaseRevision < 0 ||
        typeof promotion.expectedDraftDigest !== 'string' || !/^[a-f0-9]{64}$/.test(promotion.expectedDraftDigest)) {
      throw new Error('Invalid source promotion batch, revision, or digest');
    }
    if (seenBatchIds.has(promotion.batchId)) throw new Error('Duplicate source promotion batch ID');
    seenBatchIds.add(promotion.batchId);
    return {
      batchId: promotion.batchId,
      expectedBaseRevision: promotion.expectedBaseRevision,
      expectedDraftDigest: promotion.expectedDraftDigest,
    };
  });
  return normalized.sort((left, right) => left.batchId - right.batchId);
}

async function promoteSourceDraftsWithConnection(conn, { churchId, provider, promotions }) {
  assertProvider(provider);
  const normalized = normalizeSourcePromotions(promotions);
  const readOne = async (sql, params) => typeof conn.query === 'function'
    ? (await conn.query(sql, params))[0]
    : conn.prepare(sql).get(...params);

  // Validate the entire set before the first compare-and-swap write. The
  // caller owns the surrounding transaction, so a later CAS race still rolls
  // back every promotion and all people-sync mutations with it.
  for (const promotion of normalized) {
    const row = await readOne(`SELECT * FROM people_sync_batches
      WHERE id = ? AND church_id = ? AND provider = ?`, [promotion.batchId, churchId, provider]);
    assertPlanningCenterBatchOperational(toBatch(row));
    const draft = row ? sourceFromColumns(row, 'draft_') : null;
    if (!row || !draft || row.source_revision !== promotion.expectedBaseRevision ||
        row.draft_source_base_revision !== promotion.expectedBaseRevision ||
        digestSourceIdentity(draft) !== promotion.expectedDraftDigest) {
      const error = new Error('Sync source draft is stale');
      error.code = 'SYNC_SOURCE_DRAFT_STALE';
      throw error;
    }
  }

  const promoted = [];
  for (const promotion of normalized) {
    promoted.push(await promoteSourceDraftWithConnection(conn, {
      churchId, provider, ...promotion,
    }));
  }
  return promoted;
}

async function updateBatch(input) {
  const { churchId, provider, batchId } = input || {};
  assertProvider(provider);
  const current = await getBatch(churchId, provider, batchId);
  if (!current) return null;
  const allowed = ['enabled', 'defaultPeopleType', 'gatheringTypeId', 'gatheringAutoRemoveEnabled',
    'scheduleEnabled', 'scheduleFrequency', 'scheduleDay', 'legacyProviderBatchId'];
  for (const key of Object.keys(input)) {
    if (!['churchId', 'provider', 'batchId', ...allowed].includes(key)) throw new Error(`Batch update field is not allowlisted: ${key}`);
  }
  const next = { ...current };
  for (const key of allowed) if (Object.hasOwn(input, key)) next[key] = input[key];
  const batch = normaliseBatchInput({ churchId, provider, ...next });
  await Database.queryForChurch(churchId, `UPDATE people_sync_batches SET name = ?, enabled = ?,
    default_people_type = ?, gathering_type_id = ?, gathering_auto_remove_enabled = ?, schedule_enabled = ?,
    schedule_frequency = ?, schedule_day = ?, legacy_provider_batch_id = ?, updated_at = datetime('now')
    WHERE id = ? AND church_id = ? AND provider = ?`, [
    batch.name, batch.enabled, batch.defaultPeopleType, batch.gatheringTypeId, batch.gatheringAutoRemoveEnabled,
    batch.scheduleEnabled, batch.scheduleFrequency, batch.scheduleDay, batch.legacyProviderBatchId,
    batchId, churchId, provider,
  ]);
  return getBatch(churchId, provider, batchId);
}

async function deleteBatch(churchId, provider, batchId) {
  assertProvider(provider);
  const result = await Database.queryForChurch(churchId,
    'DELETE FROM people_sync_batches WHERE id = ? AND church_id = ? AND provider = ?', [batchId, churchId, provider]);
  if (result.affectedRows > 0) {
    // Recorded list membership has no meaning once its list is gone.
    await Database.queryForChurch(churchId,
      'DELETE FROM people_sync_source_members WHERE church_id = ? AND provider = ? AND batch_id = ?',
      [churchId, provider, batchId]);
  }
  return result.affectedRows > 0;
}

async function recordActiveSourceHealthWithConnection(conn, {
  churchId, provider, batchId, expectedSource, sourceName, sourceStatus, checkedAt, errorCode, readToken,
}) {
  assertProvider(provider);
  if (!expectedSource || !expectedSource.kind || !expectedSource.externalId ||
      !['available', 'missing', 'error'].includes(sourceStatus)) {
    throw new Error('Invalid active source health update');
  }
  const readOne = async (sql, params) => typeof conn.query === 'function'
    ? (await conn.query(sql, params))[0]
    : conn.prepare(sql).get(...params);
  const write = async (sql, params) => typeof conn.query === 'function'
    ? await conn.query(sql, params)
    : conn.prepare(sql).run(...params);
  const row = await readOne(`SELECT id, name, legacy_provider_batch_id, source_kind, source_external_id, source_name, source_status
    FROM people_sync_batches WHERE id = ? AND church_id = ? AND provider = ?`, [batchId, churchId, provider]);
  if (!row || row.source_kind !== expectedSource.kind || row.source_external_id !== expectedSource.externalId) {
    return { updated: false, priorSourceStatus: null, batchName: null, sourceName: null };
  }

  const nextSourceName = sourceName ?? row.source_name;
  const nextBatchName = provider === 'elvanto' ||
    (provider === 'planning_center' && row.legacy_provider_batch_id === null)
    ? nextSourceName
    : row.name;
  const result = await write(`UPDATE people_sync_batches
    SET name = CASE
          WHEN provider = 'elvanto'
            OR (provider = 'planning_center' AND legacy_provider_batch_id IS NULL)
          THEN ?
          ELSE name
        END,
        source_name = ?, source_status = ?, source_status_checked_at = ?, source_status_error_code = ?
    WHERE id = ? AND church_id = ? AND provider = ? AND source_kind = ? AND source_external_id = ?
      ${readToken !== undefined ? 'AND membership_read_token = ?' : ''}`, [
    nextSourceName, nextSourceName, sourceStatus, checkedAt, errorCode,
    batchId, churchId, provider, expectedSource.kind, expectedSource.externalId,
    ...(readToken !== undefined ? [readToken] : []),
  ]);
  if ((result.affectedRows ?? result.changes) !== 1) {
    return { updated: false, priorSourceStatus: null, batchName: null, sourceName: null };
  }
  return {
    updated: true,
    priorSourceStatus: row.source_status,
    batchName: nextBatchName,
    sourceName: nextSourceName,
  };
}

const DISPLAY_COUNT_KEYS = ['addPeople', 'updateManagedFields', 'linkPeople', 'archive', 'reactivate',
  'addFamilies', 'linkFamilies', 'familyNamesUpdated', 'gatheringAssigned', 'gatheringRemoved', 'pendingArchives'];

function batchResultSummary(provider, status, counts) {
  if (provider !== 'planning_center' || !counts) return status;
  const applied = {};
  for (const key of DISPLAY_COUNT_KEYS) {
    if (Number.isSafeInteger(counts[key]) && counts[key] >= 0) applied[key] = counts[key];
  }
  return JSON.stringify({ status, counts: applied });
}

async function recordBatchResult({ churchId, provider, batchId, trigger, fetchMode, complete, status, externalWatermark, counts }) {
  assertProvider(provider);
  if (!RUN_STATUSES.has(status)) throw new Error('Invalid batch result status');
  const shouldAdvanceWatermark = complete === true && typeof externalWatermark === 'string' &&
    (status === 'applied' || (status === 'review_required' && trigger === 'scheduled'));
  const result = await Database.queryForChurch(churchId, `UPDATE people_sync_batches
    SET last_sync_at = datetime('now'), last_sync_result = ?,
      last_external_watermark = CASE WHEN ? THEN ? ELSE last_external_watermark END,
      updated_at = datetime('now')
    WHERE id = ? AND church_id = ? AND provider = ?`, [
    batchResultSummary(provider, status, counts), shouldAdvanceWatermark ? 1 : 0, externalWatermark, batchId, churchId, provider,
  ]);
  return result.affectedRows > 0 ? getBatch(churchId, provider, batchId) : null;
}

module.exports = {
  batchResultSummary,
  listBatches, listEnabledBatches, getBatch, createBatch, updateBatch, deleteBatch, recordBatchResult,
  saveSourceDraft, discardSourceDraft, promoteSourceDraftWithConnection, promoteSourceDraftsWithConnection, recordActiveSourceHealthWithConnection,
  assertSourceExpectationsWithConnection, buildPlanAffectingBatchConfigurationExpectation,
  assertPlanAffectingBatchConfigurationWithConnection,
};
