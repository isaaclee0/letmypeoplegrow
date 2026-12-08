'use strict';

const Database = require('../../config/database');
const { normalizeProviderSource } = require('./sourceModel');
const { recordActiveSourceHealthWithConnection } = require('./batchRepository');
const { assertConnectionGenerationWithConnection } = require('./connectionStore');

const PROVIDER_LABELS = Object.freeze({ planning_center: 'Planning Center', elvanto: 'Elvanto' });
const SAFE_FAILURE_CODES = new Set([
  'SYNC_SOURCE_AUTH',
  'SYNC_SOURCE_INCOMPLETE',
  'SYNC_SOURCE_RATE_LIMIT',
]);

function invalidHealthUpdate() {
  const error = new Error('Invalid active source health update');
  error.code = 'SYNC_SOURCE_CHECK_INVALID';
  return error;
}

function normalizeSource(provider, source) {
  try {
    return normalizeProviderSource(provider, {
      kind: source?.kind,
      externalId: source?.externalId,
      name: source?.name,
    });
  } catch (_) {
    throw invalidHealthUpdate();
  }
}

function checkedTime(checkedAt) {
  if (typeof checkedAt !== 'string' || !checkedAt.trim()) throw invalidHealthUpdate();
  return checkedAt;
}

function sameIdentity(left, right) {
  return left.kind === right.kind && left.externalId === right.externalId;
}

function safeFailureCode(code) {
  if (code === 'SYNC_SOURCE_UNAVAILABLE') return code;
  return SAFE_FAILURE_CODES.has(code) ? code : 'SYNC_SOURCE_CHECK_FAILED';
}

function missingNotification(provider, sourceName, batchName) {
  const label = PROVIDER_LABELS[provider];
  if (!label) throw invalidHealthUpdate();
  return {
    title: `${label} sync source missing`,
    message: `The source “${sourceName}” for batch “${batchName}” is no longer available. Select a replacement in Settings → Integrations.`,
  };
}

async function query(conn, sql, params) {
  if (typeof conn.query === 'function') return conn.query(sql, params);
  return conn.prepare(sql).all(...params);
}

async function write(conn, sql, params) {
  if (typeof conn.query === 'function') return conn.query(sql, params);
  return conn.prepare(sql).run(...params);
}

function assertPreviewActive(signal) {
  if (!signal?.aborted) return;
  const error = new Error('The authority preview was cancelled before source health could be committed.');
  error.code = 'SYNC_ROUTE_TIMEOUT';
  error.status = 503;
  throw error;
}

function createSourceHealth(overrides = {}) {
  const transactionForChurch = overrides.transactionForChurch ||
    ((churchId, callback) => Database.transactionForChurch(churchId, callback));
  const recordHealth = overrides.recordActiveSourceHealthWithConnection ||
    recordActiveSourceHealthWithConnection;
  const assertConnectionGeneration = overrides.assertConnectionGenerationWithConnection ||
    assertConnectionGenerationWithConnection;

  async function recordActiveSourceAvailable({
    churchId, provider, batchId, expectedSource, observedSource, checkedAt, readToken,
    connectionExpectation = null, signal = null,
  }) {
    const expected = normalizeSource(provider, expectedSource);
    const observed = normalizeSource(provider, observedSource);
    if (!sameIdentity(expected, observed)) throw invalidHealthUpdate();
    const time = checkedTime(checkedAt);

    return transactionForChurch(churchId, async (conn) => {
      // The first check runs only after transactionForChurch acquires its
      // church lock. Every later check is still inside this transaction, so
      // an abort while a write is awaited throws before COMMIT and rolls back.
      assertPreviewActive(signal);
      if (connectionExpectation) {
        await assertConnectionGeneration(conn, {
          churchId, provider, expectedGeneration: connectionExpectation.generation,
        });
        assertPreviewActive(signal);
      }
      const result = await recordHealth(conn, {
        churchId, provider, batchId, expectedSource: expected, sourceName: observed.name,
        sourceStatus: 'available', checkedAt: time, errorCode: null, readToken,
      });
      assertPreviewActive(signal);
      const response = { updated: result.updated, notified: false, adminCount: 0 };
      assertPreviewActive(signal);
      return response;
    });
  }

  async function recordActiveSourceFailure({
    churchId, provider, batchId, expectedSource, code, checkedAt, notifyOnError = false, readToken,
    connectionExpectation = null, signal = null,
  }) {
    const expected = normalizeSource(provider, expectedSource);
    const time = checkedTime(checkedAt);
    const errorCode = safeFailureCode(code);
    const sourceStatus = errorCode === 'SYNC_SOURCE_UNAVAILABLE' ? 'missing' : 'error';

    return transactionForChurch(churchId, async (conn) => {
      assertPreviewActive(signal);
      if (connectionExpectation) {
        await assertConnectionGeneration(conn, {
          churchId, provider, expectedGeneration: connectionExpectation.generation,
        });
        assertPreviewActive(signal);
      }
      const result = await recordHealth(conn, {
        churchId, provider, batchId, expectedSource: expected, sourceName: null,
        sourceStatus, checkedAt: time, errorCode, readToken,
      });
      assertPreviewActive(signal);
      const shouldNotify = sourceStatus === 'missing' || (provider === 'planning_center' && notifyOnError);
      if (!result.updated || !shouldNotify || result.priorSourceStatus === sourceStatus) {
        const response = { updated: result.updated, notified: false, adminCount: 0 };
        assertPreviewActive(signal);
        return response;
      }

      const admins = await query(conn,
        `SELECT id FROM users WHERE church_id = ? AND role = 'admin' AND is_active = 1`, [churchId]);
      assertPreviewActive(signal);
      const notice = sourceStatus === 'missing' ? missingNotification(provider, result.sourceName, result.batchName) : {
        title: 'Planning Center list needs review',
        message: `Planning Center could not completely read “${result.sourceName}”. Check the list in Settings → Integrations. No people were archived by this run.`,
      };
      for (const admin of admins) {
        assertPreviewActive(signal);
        await write(conn, `INSERT INTO notifications (user_id, title, message, notification_type, church_id)
          VALUES (?, ?, ?, 'system', ?)`, [admin.id, notice.title, notice.message, churchId]);
        assertPreviewActive(signal);
      }
      const response = { updated: true, notified: true, adminCount: admins.length };
      assertPreviewActive(signal);
      return response;
    });
  }

  return { recordActiveSourceAvailable, recordActiveSourceFailure };
}

const sourceHealth = createSourceHealth();

module.exports = {
  ...sourceHealth,
  createSourceHealth,
};
