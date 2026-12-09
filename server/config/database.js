const BetterSqlite3 = require('better-sqlite3');
const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('path');
const fs = require('fs');
const {
  REGISTRY_SCHEMA,
  CHURCH_SCHEMA,
  ONBOARDING_PROGRESS_SCHEMA,
  PROVIDER_NEUTRAL_SYNC_SCHEMA,
  peopleSyncRunsTableSql,
  UPDATED_AT_TRIGGER_DEFINITIONS,
  INDIVIDUALS_UPDATED_AT_TRIGGER,
} = require('./schema');
const { randomUUID } = require('crypto');
const logger = require('./logger');
const { timeZoneFromCoordinates } = require('../utils/churchTime');
const { ensureEngagementSchema } = require('./engagementSchema');

const asyncLocalStorage = new AsyncLocalStorage();
const churchDbs = new Map();
const churchTxLocks = new Map(); // Mutex per church to prevent concurrent transactions on shared connection
let registryDb = null;
let dataDir = null;

const SCHEDULED_PCO_AUTHORITY_MIGRATION = Object.freeze({
  version: 'v2.2.0_scheduled_pco_authority',
  name: 'scheduled_pco_authority',
  description: 'Preserve scheduled Planning Center sync as the strict managed people authority',
});

const LEGACY_BATCH_AUTHORITY_MIGRATION = Object.freeze({
  version: 'v2.2.1_legacy_batch_authority',
  name: 'legacy_batch_authority',
  description: 'Treat a single provider with existing enabled sync batches as the people source',
});

const INDIVIDUALS_BACKGROUND_CHECK_TIMESTAMP_MIGRATION = Object.freeze({
  version: 'v2.2.0_individuals_background_check_timestamp',
  name: 'individuals_background_check_timestamp',
  description: 'Preserve person updated_at during supplementary PCO background-check projection',
});

const PEOPLE_IMPORT_RUN_TRIGGER_MIGRATION = Object.freeze({
  version: 'v2.2.0_people_import_run_trigger',
  name: 'people_import_run_trigger',
  description: 'Allow one-time provider people imports in the people-sync run audit log',
});

const SETUP_REVIEW_RUN_TRIGGER_MIGRATION = Object.freeze({
  version: 'v2.4.5_setup_review_run_trigger',
  name: 'setup_review_run_trigger',
  description: 'Allow the Planning Center setup review in the people-sync run audit log',
});

// Each run trigger added after the table first shipped, with the migration
// that records it. The CHECK constraint can only change by a table rebuild.
const RUN_TRIGGER_MIGRATIONS = Object.freeze([
  { trigger: 'people_import', migration: PEOPLE_IMPORT_RUN_TRIGGER_MIGRATION },
  { trigger: 'setup_review', migration: SETUP_REVIEW_RUN_TRIGGER_MIGRATION },
]);

const CHURCH_TIMEZONE_MIGRATION = Object.freeze({
  version: 'v2.2.5_church_timezone_from_location',
  name: 'church_timezone_from_location',
  description: 'Backfill church timezone from its saved location coordinates',
});

function ensureMigrationTrackingSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    executed_at TEXT DEFAULT (datetime('now')),
    execution_time_ms INTEGER DEFAULT 0,
    status TEXT DEFAULT 'success' CHECK(status IN ('pending', 'success', 'failed')),
    error_message TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_migrations_version ON migrations(version)');
}

function ensureChurchTimezoneColumns(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(church_settings)').all().map((column) => column.name));
  const additions = [
    ['timezone', "TEXT DEFAULT 'Australia/Sydney'"],
    ['location_name', 'TEXT'],
    ['location_lat', 'REAL'],
    ['location_lng', 'REAL'],
    ['updated_at', 'TEXT'],
  ];

  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE church_settings ADD COLUMN ${name} ${definition}`);
    }
  }
}

function migrateChurchTimezoneFromLocation(db, churchId) {
  ensureChurchTimezoneColumns(db);
  ensureMigrationTrackingSchema(db);
  db.transaction(() => {
    const applied = db.prepare(
      "SELECT 1 FROM migrations WHERE version = ? AND status = 'success'"
    ).get(CHURCH_TIMEZONE_MIGRATION.version);
    if (applied) return;

    const settings = db.prepare(`SELECT timezone, location_lat, location_lng
      FROM church_settings WHERE church_id = ? LIMIT 1`).get(churchId);
    if (!settings) return;

    try {
      const timezone = timeZoneFromCoordinates(Number(settings.location_lat), Number(settings.location_lng));
      if (settings.location_lat !== null && settings.location_lng !== null && timezone !== settings.timezone) {
        db.prepare(`UPDATE church_settings SET timezone = ?, updated_at = datetime('now')
          WHERE church_id = ?`).run(timezone, churchId);
      }
    } catch (error) {
      logger.warn(`Timezone backfill skipped for church ${churchId}: ${error.message}`);
    }

    db.prepare(`INSERT INTO migrations
      (version, name, description, execution_time_ms, status, executed_at)
      VALUES (?, ?, ?, 0, 'success', datetime('now'))`).run(
      CHURCH_TIMEZONE_MIGRATION.version,
      CHURCH_TIMEZONE_MIGRATION.name,
      CHURCH_TIMEZONE_MIGRATION.description,
    );
  })();
}

function markScheduledPcoAuthorityMigrationApplied(db) {
  ensureMigrationTrackingSchema(db);
  db.prepare(`INSERT INTO migrations
    (version, name, description, execution_time_ms, status, executed_at)
    VALUES (?, ?, ?, 0, 'success', datetime('now'))
    ON CONFLICT(version) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      execution_time_ms = excluded.execution_time_ms,
      status = excluded.status,
      executed_at = excluded.executed_at,
      error_message = NULL`).run(
    SCHEDULED_PCO_AUTHORITY_MIGRATION.version,
    SCHEDULED_PCO_AUTHORITY_MIGRATION.name,
    SCHEDULED_PCO_AUTHORITY_MIGRATION.description
  );
}

function markLegacyBatchAuthorityMigrationApplied(db) {
  ensureMigrationTrackingSchema(db);
  db.prepare(`INSERT INTO migrations
    (version, name, description, execution_time_ms, status, executed_at)
    VALUES (?, ?, ?, 0, 'success', datetime('now'))
    ON CONFLICT(version) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      execution_time_ms = excluded.execution_time_ms,
      status = excluded.status,
      executed_at = excluded.executed_at,
      error_message = NULL`).run(
    LEGACY_BATCH_AUTHORITY_MIGRATION.version,
    LEGACY_BATCH_AUTHORITY_MIGRATION.name,
    LEGACY_BATCH_AUTHORITY_MIGRATION.description
  );
}

function migrateScheduledPcoAuthority(db, churchId) {
  ensureMigrationTrackingSchema(db);
  db.transaction(() => {
    const alreadyApplied = db.prepare(
      "SELECT 1 FROM migrations WHERE version = ? AND status = 'success' LIMIT 1"
    ).get(SCHEDULED_PCO_AUTHORITY_MIGRATION.version);
    if (alreadyApplied) return;

    const scheduledPcoBatch = db.prepare(`SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM planning_center_sync_batches
        WHERE church_id = ? AND schedule_enabled = 1
      ) OR EXISTS (
        SELECT 1 FROM people_sync_batches
        WHERE church_id = ? AND provider = 'planning_center'
          AND enabled = 1 AND schedule_enabled = 1
      )`).get(churchId, churchId);

    if (scheduledPcoBatch) {
      db.prepare(`UPDATE people_sync_settings
        SET authority_provider = 'planning_center', updated_at = datetime('now')
        WHERE church_id = ? AND authority_provider = 'none'`).run(churchId);
    }

    markScheduledPcoAuthorityMigrationApplied(db);
  })();
}

function migrateLegacyBatchAuthority(db, churchId) {
  ensureMigrationTrackingSchema(db);
  db.transaction(() => {
    const alreadyApplied = db.prepare(
      "SELECT 1 FROM migrations WHERE version = ? AND status = 'success' LIMIT 1"
    ).get(LEGACY_BATCH_AUTHORITY_MIGRATION.version);
    if (alreadyApplied) return;

    const providers = db.prepare(`SELECT DISTINCT provider
      FROM people_sync_batches
      WHERE church_id = ? AND enabled = 1
      ORDER BY provider`).all(churchId).map((row) => row.provider);
    if (providers.length === 1) {
      db.prepare(`UPDATE people_sync_settings
        SET authority_provider = ?, sync_enabled = 1, people_editing_locked = 1,
            updated_at = datetime('now')
        WHERE church_id = ? AND authority_provider = 'none'`).run(providers[0], churchId);
    }

    db.prepare(`INSERT INTO migrations
      (version, name, description, execution_time_ms, status, executed_at)
      VALUES (?, ?, ?, 0, 'success', datetime('now'))
      ON CONFLICT(version) DO NOTHING`).run(
      LEGACY_BATCH_AUTHORITY_MIGRATION.version,
      LEGACY_BATCH_AUTHORITY_MIGRATION.name,
      LEGACY_BATCH_AUTHORITY_MIGRATION.description,
    );
  })();
}

function migrateIndividualsBackgroundCheckTimestamp(db) {
  const individualColumns = db.prepare('PRAGMA table_info(individuals)').all();
  if (!individualColumns.some((column) => column.name === 'updated_at')) {
    db.exec('DROP TRIGGER IF EXISTS individuals_updated_at');
    return;
  }

  ensureMigrationTrackingSchema(db);
  db.transaction(() => {
    const alreadyApplied = db.prepare(
      "SELECT 1 FROM migrations WHERE version = ? AND status = 'success' LIMIT 1"
    ).get(INDIVIDUALS_BACKGROUND_CHECK_TIMESTAMP_MIGRATION.version);
    if (alreadyApplied) return;

    db.exec('DROP TRIGGER IF EXISTS individuals_updated_at');
    db.exec(INDIVIDUALS_UPDATED_AT_TRIGGER);
    db.prepare(`INSERT INTO migrations
      (version, name, description, execution_time_ms, status, executed_at)
      VALUES (?, ?, ?, 0, 'success', datetime('now'))
      ON CONFLICT(version) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        execution_time_ms = excluded.execution_time_ms,
        status = excluded.status,
        executed_at = excluded.executed_at,
        error_message = NULL`).run(
      INDIVIDUALS_BACKGROUND_CHECK_TIMESTAMP_MIGRATION.version,
      INDIVIDUALS_BACKGROUND_CHECK_TIMESTAMP_MIGRATION.name,
      INDIVIDUALS_BACKGROUND_CHECK_TIMESTAMP_MIGRATION.description
    );
  })();
}

function markRunTriggerMigrationApplied(db, migration) {
  db.prepare(`INSERT INTO migrations
    (version, name, description, execution_time_ms, status, executed_at)
    VALUES (?, ?, ?, 0, 'success', datetime('now'))
    ON CONFLICT(version) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      execution_time_ms = excluded.execution_time_ms,
      status = excluded.status,
      executed_at = excluded.executed_at,
      error_message = NULL`).run(migration.version, migration.name, migration.description);
}

function migratePeopleSyncRunTriggers(db) {
  ensureMigrationTrackingSchema(db);
  const table = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'people_sync_runs' LIMIT 1"
  ).get();
  if (!table) return;

  if (RUN_TRIGGER_MIGRATIONS.every(({ trigger }) => table.sql.includes(`'${trigger}'`))) {
    const isApplied = db.prepare("SELECT 1 FROM migrations WHERE version = ? AND status = 'success' LIMIT 1");
    const unmarked = RUN_TRIGGER_MIGRATIONS.filter(({ migration }) => !isApplied.get(migration.version));
    if (unmarked.length) db.transaction(() => unmarked.forEach(({ migration }) => markRunTriggerMigrationApplied(db, migration)))();
    return;
  }

  const foreignKeysEnabled = db.pragma('foreign_keys', { simple: true }) === 1;
  if (foreignKeysEnabled) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS people_sync_runs_next');
      db.exec(peopleSyncRunsTableSql('people_sync_runs_next', false));
      db.exec(`INSERT INTO people_sync_runs_next
        (id, church_id, provider, batch_id, trigger, fetch_mode, status, counts,
         review_notification_fingerprint, error_code, error_message, external_watermark,
         source_provenance, started_at, completed_at)
        SELECT id, church_id, provider, batch_id, trigger, fetch_mode, status, counts,
         review_notification_fingerprint, error_code, error_message, external_watermark,
         source_provenance, started_at, completed_at
        FROM people_sync_runs`);
      db.exec('DROP TABLE people_sync_runs');
      db.exec('ALTER TABLE people_sync_runs_next RENAME TO people_sync_runs');
      db.exec('CREATE INDEX idx_people_sync_runs_church ON people_sync_runs(church_id)');
      db.exec(`CREATE INDEX idx_people_sync_runs_lookup
        ON people_sync_runs(church_id, provider, batch_id, started_at)`);
      for (const { migration } of RUN_TRIGGER_MIGRATIONS) markRunTriggerMigrationApplied(db, migration);
    })();
  } finally {
    if (foreignKeysEnabled) db.pragma('foreign_keys = ON');
  }
}

function ensureCompatibleUpdatedAtTriggers(db) {
  for (const definition of UPDATED_AT_TRIGGER_DEFINITIONS) {
    const tableExists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
    ).get(definition.table);
    const columns = tableExists
      ? db.prepare(`PRAGMA table_info("${definition.table}")`).all()
      : [];
    if (!columns.some((column) => column.name === 'updated_at')) {
      db.exec(`DROP TRIGGER IF EXISTS "${definition.name}"`);
      continue;
    }
    db.exec(definition.sql);
  }
}

function ensureProviderNeutralSyncSchema(db) {
  db.exec(PROVIDER_NEUTRAL_SYNC_SCHEMA);
  const localHouseholdColumns = db.prepare('PRAGMA table_info(people_sync_local_households)').all();
  if (!localHouseholdColumns.some((column) => column.name === 'selected_external_family_id')) {
    db.exec('ALTER TABLE people_sync_local_households ADD COLUMN selected_external_family_id TEXT');
  }
  if (!localHouseholdColumns.some((column) => column.name === 'source_fingerprint')) {
    db.exec('ALTER TABLE people_sync_local_households ADD COLUMN source_fingerprint TEXT');
  }

  const settingsColumns = db.prepare('PRAGMA table_info(people_sync_settings)').all();
  if (!settingsColumns.some((column) => column.name === 'sync_enabled')) {
    db.exec('ALTER TABLE people_sync_settings ADD COLUMN sync_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec(`UPDATE people_sync_settings
      SET sync_enabled = 0
      WHERE authority_provider = 'planning_center'
        AND church_id IN (
          SELECT church_id FROM church_settings WHERE planning_center_sync_enabled = 0
        )`);
  }
  if (!settingsColumns.some((column) => column.name === 'people_editing_locked')) {
    db.exec('ALTER TABLE people_sync_settings ADD COLUMN people_editing_locked INTEGER NOT NULL DEFAULT 1');
  }
  if (!settingsColumns.some((column) => column.name === 'authoritative_rules_confirmed_at')) {
    db.exec('ALTER TABLE people_sync_settings ADD COLUMN authoritative_rules_confirmed_at TEXT');
  }

  const batchColumns = db.prepare('PRAGMA table_info(people_sync_batches)').all();
  if (!settingsColumns.some((column) => column.name === 'pending_list_removal_review')) {
    db.exec('ALTER TABLE people_sync_settings ADD COLUMN pending_list_removal_review TEXT');
  }
  const missingBatchColumns = [
    ['membership_source_revision', 'INTEGER'],
    ['membership_read_token', 'TEXT'],
    ['empty_read_pending_since', 'TEXT'],
    ['filter_revision', 'INTEGER NOT NULL DEFAULT 1'],
    ['draft_filter_schema_version', 'INTEGER'],
    ['draft_filter_config', 'TEXT'],
    ['draft_filter_base_revision', 'INTEGER'],
    ['draft_filter_updated_at', 'TEXT'],
    ['source_kind', 'TEXT'],
    ['source_external_id', 'TEXT'],
    ['source_name', 'TEXT'],
    ['source_revision', 'INTEGER NOT NULL DEFAULT 1'],
    ['draft_source_kind', 'TEXT'],
    ['draft_source_external_id', 'TEXT'],
    ['draft_source_name', 'TEXT'],
    ['draft_source_base_revision', 'INTEGER'],
    ['draft_source_updated_at', 'TEXT'],
    ['source_status', "TEXT NOT NULL DEFAULT 'unknown'"],
    ['source_status_checked_at', 'TEXT'],
    ['source_status_error_code', 'TEXT'],
  ];
  for (const [name, definition] of missingBatchColumns) {
    if (!batchColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE people_sync_batches ADD COLUMN ${name} ${definition}`);
    }
  }

  const runColumns = db.prepare('PRAGMA table_info(people_sync_runs)').all();
  if (!runColumns.some((column) => column.name === 'source_provenance')) {
    db.exec('ALTER TABLE people_sync_runs ADD COLUMN source_provenance TEXT');
  }

  const gatheringListColumns = db.prepare('PRAGMA table_info(gathering_lists)').all();
  if (!gatheringListColumns.some((column) => column.name === 'added_by_sync_batch_id')) {
    db.exec('ALTER TABLE gathering_lists ADD COLUMN added_by_sync_batch_id INTEGER REFERENCES people_sync_batches(id) ON DELETE SET NULL');
  }
}

function parseLegacyFilterJson(value) {
  try {
    return JSON.parse(value || '[]');
  } catch (_) {
    return [];
  }
}

function backfillProviderNeutralSync(db, churchId) {
  db.prepare(`INSERT OR IGNORE INTO people_sync_settings
    (church_id, authority_provider)
    SELECT church_id,
      CASE WHEN planning_center_sync_indicator = 1 THEN 'planning_center' ELSE 'none' END
    FROM church_settings WHERE church_id = ?`).run(churchId);

  db.prepare(`INSERT INTO people_sync_migration_issues
    (church_id, provider, entity_type, external_id, local_entity_ids, reason_code)
    SELECT church_id, 'planning_center', 'person', planning_center_id,
      GROUP_CONCAT(id, ','), 'duplicate_legacy_external_id'
    FROM individuals
    WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
    GROUP BY church_id, planning_center_id
    HAVING COUNT(*) > 1
    ON CONFLICT(church_id, provider, entity_type, external_id, reason_code) DO UPDATE SET
      local_entity_ids = excluded.local_entity_ids,
      last_detected_at = datetime('now')`).run(churchId);

  db.prepare(`DELETE FROM external_person_links
    WHERE church_id = ? AND provider = 'planning_center' AND link_source = 'legacy_backfill'
      AND external_person_id IN (
        SELECT planning_center_id FROM individuals
        WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
        GROUP BY planning_center_id HAVING COUNT(*) > 1
      )`).run(churchId, churchId);

  db.prepare(`INSERT OR IGNORE INTO external_person_links
    (church_id, provider, external_person_id, individual_id, link_source, last_seen_at)
    SELECT church_id, 'planning_center', planning_center_id, id, 'legacy_backfill', datetime('now')
    FROM individuals
    WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
      AND planning_center_id IN (
        SELECT planning_center_id FROM individuals
        WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
        GROUP BY planning_center_id HAVING COUNT(*) = 1
      )`).run(churchId, churchId);

  db.prepare(`INSERT INTO people_sync_migration_issues
    (church_id, provider, entity_type, external_id, local_entity_ids, reason_code)
    SELECT church_id, 'planning_center', 'family', planning_center_id,
      GROUP_CONCAT(id, ','), 'duplicate_legacy_external_id'
    FROM families
    WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
    GROUP BY church_id, planning_center_id
    HAVING COUNT(*) > 1
    ON CONFLICT(church_id, provider, entity_type, external_id, reason_code) DO UPDATE SET
      local_entity_ids = excluded.local_entity_ids,
      last_detected_at = datetime('now')`).run(churchId);

  db.prepare(`DELETE FROM external_family_links
    WHERE church_id = ? AND provider = 'planning_center' AND link_source = 'legacy_backfill'
      AND external_family_id IN (
        SELECT planning_center_id FROM families
        WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
        GROUP BY planning_center_id HAVING COUNT(*) > 1
      )`).run(churchId, churchId);

  db.prepare(`INSERT OR IGNORE INTO external_family_links
    (church_id, provider, external_family_id, family_id, link_source, last_seen_at)
    SELECT church_id, 'planning_center', planning_center_id, id, 'legacy_backfill', datetime('now')
    FROM families
    WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
      AND planning_center_id IN (
        SELECT planning_center_id FROM families
        WHERE church_id = ? AND planning_center_id IS NOT NULL AND planning_center_id <> ''
        GROUP BY planning_center_id HAVING COUNT(*) = 1
      )`).run(churchId, churchId);

  const legacyBatches = db.prepare(
    `SELECT * FROM planning_center_sync_batches WHERE church_id = ?`
  ).all(churchId);
  const insertBatch = db.prepare(
    `INSERT OR IGNORE INTO people_sync_batches
      (church_id, provider, name, enabled, filter_schema_version, filter_config,
       default_people_type, gathering_type_id, gathering_auto_remove_enabled,
       schedule_enabled, schedule_frequency, schedule_day, legacy_provider_batch_id,
       last_sync_at, last_sync_result)
     VALUES (?, 'planning_center', ?, 0, 1, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
  );
  for (const row of legacyBatches) {
    const filterConfig = JSON.stringify({
      membershipFilterEnabled: !!row.membership_filter_enabled,
      membershipAllowlist: parseLegacyFilterJson(row.membership_allowlist),
      fieldFilterEnabled: !!row.field_filter_enabled,
      fieldFilters: parseLegacyFilterJson(row.field_filters)
    });
    insertBatch.run(
      churchId,
      row.name,
      filterConfig,
      row.default_people_type || 'regular',
      row.gathering_type_id,
      row.gathering_auto_remove_enabled || 0,
      row.schedule_frequency || 'weekly',
      row.schedule_day === null || row.schedule_day === undefined ? 1 : row.schedule_day,
      row.id,
      row.last_sync_at,
      row.last_sync_result
    );
  }

  db.prepare(`UPDATE people_sync_batches
    SET enabled = 0, schedule_enabled = 0, updated_at = datetime('now')
    WHERE church_id = ? AND provider = 'planning_center' AND legacy_provider_batch_id IS NOT NULL`
  ).run(churchId);

  db.prepare(`UPDATE people_sync_batches
    SET name = CASE
          WHEN source_external_id IS NOT NULL THEN source_name
          WHEN source_external_id IS NULL AND draft_source_external_id IS NOT NULL THEN draft_source_name
          ELSE name
        END,
        updated_at = CASE
          WHEN name <> CASE
            WHEN source_external_id IS NOT NULL THEN source_name
            WHEN source_external_id IS NULL AND draft_source_external_id IS NOT NULL THEN draft_source_name
            ELSE name
          END THEN datetime('now') ELSE updated_at END
    WHERE church_id = ? AND provider = 'elvanto'
      AND CASE
        WHEN source_external_id IS NOT NULL THEN source_name
        WHEN source_external_id IS NULL AND draft_source_external_id IS NOT NULL THEN draft_source_name
        ELSE name
      END IS NOT NULL`).run(churchId);

  // Existing PCO schedules ran unattended before provider-neutral authority
  // was introduced. Infer that authority once so a deployment cannot silently
  // halt them. The migration marker is essential: after this one-time upgrade,
  // a reviewed/explicit disable must remain disabled across future restarts.
  // The guarded UPDATE preserves either explicit non-none authority, including
  // Elvanto, so a church can never gain two active people authorities here.
  migrateScheduledPcoAuthority(db, churchId);
  migrateLegacyBatchAuthority(db, churchId);

  db.prepare(
    `UPDATE gathering_lists
     SET added_by_sync_batch_id = (
       SELECT people_sync_batches.id
       FROM people_sync_batches
       WHERE people_sync_batches.church_id = gathering_lists.church_id
         AND people_sync_batches.provider = 'planning_center'
         AND people_sync_batches.legacy_provider_batch_id = gathering_lists.added_by_pco_batch_id
     )
     WHERE church_id = ?
       AND added_by_pco_batch_id IS NOT NULL
       AND added_by_sync_batch_id IS NULL`
  ).run(churchId);
}

function migrateUserInvitations(db, churchId) {
  const columns = db.prepare('PRAGMA table_info(user_invitations)').all();
  if (!columns.length || columns.some(c => c.name === 'user_id')) return;
  db.prepare('ATTACH DATABASE ? AS login_registry').run(registryDb.name);
  try {
    db.transaction(() => {
      if (db.prepare('PRAGMA table_info(user_invitations)').all().some(c => c.name === 'user_id')) return;
      db.exec('ALTER TABLE user_invitations ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
      db.exec('CREATE INDEX IF NOT EXISTS idx_inv_user ON user_invitations(church_id, user_id)');
      // The old send route inserted the invitation, then created its account
      // in the same transaction. Never infer ownership from a shared contact alone.
      db.prepare(`
        UPDATE user_invitations AS i SET user_id = (
          SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.id) END FROM users u
          WHERE u.church_id = i.church_id AND u.is_invited = 1
            AND LOWER(NULLIF(u.email, '')) IS LOWER(NULLIF(i.email, ''))
            AND NULLIF(u.mobile_number, '') IS NULLIF(i.mobile_number, '')
            AND u.created_at BETWEEN i.created_at AND COALESCE(i.expires_at, i.created_at)
            AND u.first_name IS i.first_name AND u.last_name IS i.last_name AND u.role = i.role
        ) WHERE i.church_id = ? AND (NULLIF(i.email, '') IS NOT NULL OR NULLIF(i.mobile_number, '') IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM user_invitations other WHERE other.church_id = i.church_id AND other.id != i.id
              AND LOWER(NULLIF(other.email, '')) IS LOWER(NULLIF(i.email, ''))
              AND NULLIF(other.mobile_number, '') IS NULLIF(i.mobile_number, '')
          )
      `).run(churchId);
      db.prepare(`UPDATE user_invitations SET accepted = 1 WHERE church_id = ? AND user_id IN (
        SELECT id FROM users WHERE church_id = ? AND last_login_at IS NOT NULL
      )`).run(churchId, churchId);

      // Directly added users could be missing from the login registry.
      // Fill only missing, unambiguous routes and preserve existing links.
      db.prepare(`INSERT INTO login_registry.user_lookup (church_id, user_id, email, mobile_number)
        SELECT u.church_id, u.id, u.email, u.mobile_number FROM users u
        WHERE u.church_id = ? AND u.is_active = 1 AND u.is_invited = 1
          AND (NULLIF(u.email, '') IS NOT NULL OR NULLIF(u.mobile_number, '') IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM users other WHERE other.church_id = u.church_id AND other.id != u.id
            AND (LOWER(other.email) = LOWER(u.email) OR other.mobile_number = u.mobile_number))
          AND NOT EXISTS (SELECT 1 FROM login_registry.user_lookup r WHERE r.church_id = u.church_id
            AND (r.user_id = u.id OR LOWER(r.email) = LOWER(u.email) OR r.mobile_number = u.mobile_number))
      `).run(churchId);
    }).immediate();
  } finally {
    db.exec('DETACH DATABASE login_registry');
  }
}

function getChurchTxLock(churchId) {
  if (!churchTxLocks.has(churchId)) {
    churchTxLocks.set(churchId, { queue: Promise.resolve(), pending: 0 });
  }
  return churchTxLocks.get(churchId);
}

class Database {
  static initialize() {
    dataDir = process.env.CHURCH_DATA_DIR || process.env.DATA_DIR ||
      path.join(__dirname, '..', 'data');
    const churchDir = path.join(dataDir, 'churches');
    fs.mkdirSync(churchDir, { recursive: true });

    registryDb = new BetterSqlite3(path.join(dataDir, 'registry.sqlite'));
    registryDb.pragma('journal_mode = WAL');
    registryDb.pragma('foreign_keys = ON');
    registryDb.pragma('busy_timeout = 5000');
    registryDb.exec(REGISTRY_SCHEMA);

    console.log('✅ SQLite registry database initialized at', path.join(dataDir, 'registry.sqlite'));
  }

  static churchDatabasePath(churchId) {
    return path.join(dataDir, 'churches', `${churchId}.sqlite`);
  }

  static getChurchDb(churchId) {
    if (!churchId) throw new Error('No church ID provided');
    if (churchDbs.has(churchId)) return churchDbs.get(churchId);

    const dbPath = Database.churchDatabasePath(churchId);
    const isNew = !fs.existsSync(dbPath);
    const db = new BetterSqlite3(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    if (isNew) {
      db.exec(CHURCH_SCHEMA);
      // Fresh churches use the reviewed provider-neutral authority flow and
      // must never be auto-promoted merely because they later schedule a PCO
      // batch. Only databases that predate this marker receive the legacy
      // inference in backfillProviderNeutralSync().
      markScheduledPcoAuthorityMigrationApplied(db);
      markLegacyBatchAuthorityMigrationApplied(db);
      console.log(`✅ Created church database: ${churchId}`);
    }

    // Migrate existing church DBs
    if (!isNew) {
      const cols = db.prepare('PRAGMA table_info(church_settings)').all();
      if (!cols.some(c => c.name === 'has_sample_data')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN has_sample_data INTEGER DEFAULT 0');
      }
      if (!cols.some(c => c.name === 'onboarding_version')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN onboarding_version INTEGER NOT NULL DEFAULT 0');
      }
      const onboardingCols = db.prepare('PRAGMA table_info(onboarding_progress)').all();
      if (!onboardingCols.length) {
        db.exec(ONBOARDING_PROGRESS_SCHEMA);
      } else if (!onboardingCols.some(c => c.name === 'guided_state')) {
        db.transaction(() => {
          db.exec('ALTER TABLE onboarding_progress ADD COLUMN guided_state TEXT');
          db.prepare(`
            UPDATE onboarding_progress
            SET church_id = ?
            WHERE church_id IS NULL AND EXISTS (
              SELECT 1 FROM users
              WHERE users.id = onboarding_progress.user_id AND users.church_id = ?
            )
          `).run(churchId, churchId);
        })();
      }

      migrateUserInvitations(db, churchId);

      // Migrate gathering_types table
      const gatheringCols = db.prepare('PRAGMA table_info(gathering_types)').all();
      if (!gatheringCols.some(c => c.name === 'regular_roster_deferred')) {
        db.exec('ALTER TABLE gathering_types ADD COLUMN regular_roster_deferred INTEGER NOT NULL DEFAULT 0');
      }
      if (!gatheringCols.some(c => c.name === 'individual_mode')) {
        db.exec('ALTER TABLE gathering_types ADD COLUMN individual_mode INTEGER DEFAULT 0');
      }

      // Migrate caregiver tables
      const existingTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);

      if (!existingTables.includes('sms_send_log')) {
        db.exec(`CREATE TABLE IF NOT EXISTS sms_send_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          church_id TEXT,
          contact_identifier TEXT NOT NULL,
          sent_at TEXT DEFAULT (datetime('now'))
        )`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sms_send_log_contact ON sms_send_log(contact_identifier, sent_at)`);
      }

      if (!existingTables.includes('contacts')) {
        db.exec(`CREATE TABLE IF NOT EXISTS contacts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          church_id TEXT NOT NULL,
          first_name TEXT NOT NULL,
          last_name TEXT NOT NULL,
          email TEXT,
          mobile_number TEXT,
          primary_contact_method TEXT CHECK(primary_contact_method IN ('email', 'sms')) DEFAULT 'email',
          notes TEXT,
          is_active INTEGER DEFAULT 1,
          created_by INTEGER REFERENCES users(id),
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        )`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_church ON contacts(church_id)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_active ON contacts(is_active)`);
      }

      if (!existingTables.includes('family_caregivers')) {
        db.exec(`CREATE TABLE IF NOT EXISTS family_caregivers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          church_id TEXT NOT NULL,
          family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
          caregiver_type TEXT NOT NULL CHECK(caregiver_type IN ('user', 'contact')),
          user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
          created_at TEXT DEFAULT (datetime('now')),
          CHECK(
            (caregiver_type = 'user' AND user_id IS NOT NULL AND contact_id IS NULL) OR
            (caregiver_type = 'contact' AND contact_id IS NOT NULL AND user_id IS NULL)
          )
        )`);
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_fc_user ON family_caregivers(family_id, user_id) WHERE user_id IS NOT NULL`);
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_fc_contact ON family_caregivers(family_id, contact_id) WHERE contact_id IS NOT NULL`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_fc_family ON family_caregivers(family_id)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_fc_church ON family_caregivers(church_id)`);
      }

      if (!existingTables.includes('contact_notifications')) {
        db.exec(`CREATE TABLE IF NOT EXISTS contact_notifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          church_id TEXT NOT NULL,
          contact_id INTEGER NOT NULL REFERENCES contacts(id),
          family_id INTEGER REFERENCES families(id),
          individual_id INTEGER REFERENCES individuals(id),
          rule_id INTEGER REFERENCES notification_rules(id),
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          email_sent INTEGER DEFAULT 0,
          sms_sent INTEGER DEFAULT 0,
          created_at TEXT DEFAULT (datetime('now'))
        )`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_cn_contact ON contact_notifications(contact_id)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_cn_church ON contact_notifications(church_id)`);
      }

      // Migrate church_settings
      const settingsCols = db.prepare('PRAGMA table_info(church_settings)').all();
      if (!settingsCols.some(c => c.name === 'caregiver_absence_threshold')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN caregiver_absence_threshold INTEGER DEFAULT 3');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_sync_indicator')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_sync_indicator INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_auto_archive')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_auto_archive INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_last_sync')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_last_sync TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_last_sync_archived')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_last_sync_archived INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_sync_enabled')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_sync_enabled INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_sync_frequency')) {
        db.exec("ALTER TABLE church_settings ADD COLUMN planning_center_sync_frequency TEXT DEFAULT 'weekly'");
      }
      if (!settingsCols.some(c => c.name === 'planning_center_sync_day')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_sync_day INTEGER DEFAULT 1');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_membership_allowlist')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_membership_allowlist TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_membership_filter_enabled')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_membership_filter_enabled INTEGER DEFAULT 1');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_field_filter_enabled')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_field_filter_enabled INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_field_filters')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_field_filters TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_last_sync_result')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_last_sync_result TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_checkin_import_state')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_checkin_import_state TEXT');
      }
      if (!settingsCols.some(c => c.name === 'weekly_review_guidance')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN weekly_review_guidance TEXT');
      }
      if (!settingsCols.some(c => c.name === 'weekly_review_guidance_inputs')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN weekly_review_guidance_inputs TEXT');
      }
      if (!settingsCols.some(c => c.name === 'weekly_review_guidance_updated_at')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN weekly_review_guidance_updated_at TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_enabled')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_enabled INTEGER NOT NULL DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_minimum_role')) {
        db.exec("ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_minimum_role TEXT NOT NULL DEFAULT 'admin'");
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_badge_icon')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_badge_icon TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_badge_color')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_badge_color TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_last_refreshed_at')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_last_refreshed_at TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_medical_notes_last_refresh_result')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_medical_notes_last_refresh_result TEXT');
      }

      // Migrate families: add planning_center_id if missing
      const familiesCols = db.prepare('PRAGMA table_info(families)').all();
      if (!familiesCols.some(c => c.name === 'planning_center_id')) {
        db.exec('ALTER TABLE families ADD COLUMN planning_center_id TEXT');
      }

      // Migrate individuals: add planning_center_id if missing
      const individualsCols = db.prepare('PRAGMA table_info(individuals)').all();
      if (!individualsCols.some(c => c.name === 'planning_center_id')) {
        db.exec('ALTER TABLE individuals ADD COLUMN planning_center_id TEXT');
      }
      if (!individualsCols.some(c => c.name === 'pco_link_declined')) {
        db.exec('ALTER TABLE individuals ADD COLUMN pco_link_declined INTEGER DEFAULT 0');
      }
      if (!individualsCols.some(c => c.name === 'pco_has_medical_notes')) {
        db.exec('ALTER TABLE individuals ADD COLUMN pco_has_medical_notes INTEGER NOT NULL DEFAULT 0');
      }

      db.exec(`CREATE TABLE IF NOT EXISTS planning_center_medical_note_gatherings (
        church_id TEXT NOT NULL,
        gathering_type_id INTEGER NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (church_id, gathering_type_id),
        FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pco_medical_gatherings_church
        ON planning_center_medical_note_gatherings(church_id)`);

      // Migrate church_settings: reconciliation schedule columns
      if (!settingsCols.some(c => c.name === 'planning_center_reconciliation_schedule_enabled')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_reconciliation_schedule_enabled INTEGER DEFAULT 0');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_reconciliation_frequency')) {
        db.exec("ALTER TABLE church_settings ADD COLUMN planning_center_reconciliation_frequency TEXT DEFAULT 'weekly'");
      }
      if (!settingsCols.some(c => c.name === 'planning_center_reconciliation_day')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_reconciliation_day INTEGER DEFAULT 1');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_reconciliation_last_run_at')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_reconciliation_last_run_at TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_reconciliation_last_result')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_reconciliation_last_result TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_membership_cache')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_membership_cache TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_field_definitions_cache')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_field_definitions_cache TEXT');
      }
      if (!settingsCols.some(c => c.name === 'planning_center_last_notified_review')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_last_notified_review TEXT');
      }

      // Migrate church_settings, gathering_types, individuals: background-check status feature
      if (!settingsCols.some(c => c.name === 'planning_center_track_background_checks')) {
        db.exec('ALTER TABLE church_settings ADD COLUMN planning_center_track_background_checks INTEGER DEFAULT 0');
      }
      if (!gatheringCols.some(c => c.name === 'requires_background_check')) {
        db.exec('ALTER TABLE gathering_types ADD COLUMN requires_background_check INTEGER DEFAULT 0');
      }
      if (!individualsCols.some(c => c.name === 'pco_background_check_cleared')) {
        db.exec('ALTER TABLE individuals ADD COLUMN pco_background_check_cleared INTEGER');
      }

      // Create planning_center_sync_batches if missing, and seed exactly once from
      // the legacy single-filter columns (additive-only migration — the old columns
      // are left in place, unused, rather than dropped; this codebase's migrations
      // never DROP COLUMN).
      if (!existingTables.includes('planning_center_sync_batches')) {
        db.exec(`CREATE TABLE IF NOT EXISTS planning_center_sync_batches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          church_id TEXT NOT NULL,
          name TEXT NOT NULL,
          membership_filter_enabled INTEGER DEFAULT 0,
          membership_allowlist TEXT,
          field_filter_enabled INTEGER DEFAULT 0,
          field_filters TEXT,
          default_people_type TEXT DEFAULT 'regular' CHECK(default_people_type IN ('regular', 'local_visitor', 'traveller_visitor')),
          gathering_type_id INTEGER,
          gathering_auto_remove_enabled INTEGER DEFAULT 0,
          schedule_enabled INTEGER DEFAULT 0,
          schedule_frequency TEXT DEFAULT 'weekly',
          schedule_day INTEGER DEFAULT 1,
          last_sync_at TEXT,
          last_sync_result TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE SET NULL
        )`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_pcsb_church ON planning_center_sync_batches(church_id)`);

        const legacy = db.prepare(
          `SELECT planning_center_membership_filter_enabled AS membershipFilterEnabled,
                  planning_center_membership_allowlist AS membershipAllowlist,
                  planning_center_field_filter_enabled AS fieldFilterEnabled,
                  planning_center_field_filters AS fieldFilters,
                  planning_center_sync_frequency AS syncFrequency,
                  planning_center_sync_day AS syncDay
             FROM church_settings WHERE church_id = ?`
        ).get(churchId);
        if (legacy) {
          let allowlistArr = [];
          try { allowlistArr = JSON.parse(legacy.membershipAllowlist || '[]'); } catch (_) {}
          let fieldFiltersArr = [];
          try { fieldFiltersArr = JSON.parse(legacy.fieldFilters || '[]'); } catch (_) {}
          const hasMembershipFilter = !!legacy.membershipFilterEnabled && allowlistArr.length > 0;
          const hasFieldFilter = !!legacy.fieldFilterEnabled && fieldFiltersArr.length > 0;
          // Only seed a batch when there was an actual configured filter — a church
          // that never touched PCO sync shouldn't get a dead "Main Sync" batch just
          // because membership_filter_enabled defaults to 1 with an empty allowlist.
          if (hasMembershipFilter || hasFieldFilter) {
            db.prepare(
              `INSERT INTO planning_center_sync_batches
                 (church_id, name, membership_filter_enabled, membership_allowlist, field_filter_enabled, field_filters,
                  default_people_type, gathering_type_id, schedule_enabled, schedule_frequency, schedule_day)
               VALUES (?, 'Main Sync', ?, ?, ?, ?, 'regular', NULL, 1, ?, ?)`
            ).run(
              churchId,
              legacy.membershipFilterEnabled ? 1 : 0,
              legacy.membershipAllowlist || '[]',
              legacy.fieldFilterEnabled ? 1 : 0,
              legacy.fieldFilters || '[]',
              legacy.syncFrequency || 'weekly',
              typeof legacy.syncDay === 'number' ? legacy.syncDay : 1
            );
          }
        }
      }

      // Migrate planning_center_sync_batches: gathering auto-remove toggle
      const pcsbCols = db.prepare('PRAGMA table_info(planning_center_sync_batches)').all();
      if (!pcsbCols.some(c => c.name === 'gathering_auto_remove_enabled')) {
        db.exec('ALTER TABLE planning_center_sync_batches ADD COLUMN gathering_auto_remove_enabled INTEGER DEFAULT 0');
      }

      // Migrate gathering_lists: batch-ownership tracking for auto-remove
      const glCols = db.prepare('PRAGMA table_info(gathering_lists)').all();
      if (!glCols.some(c => c.name === 'added_by_pco_batch_id')) {
        db.exec('ALTER TABLE gathering_lists ADD COLUMN added_by_pco_batch_id INTEGER REFERENCES planning_center_sync_batches(id) ON DELETE SET NULL');
      }

      ensureProviderNeutralSyncSchema(db);
      backfillProviderNeutralSync(db, churchId);
    }

    ensureEngagementSchema(db, churchId);

    migrateChurchTimezoneFromLocation(db, churchId);
    migratePeopleSyncRunTriggers(db);

    // Existing SQLite triggers are not replaced by CREATE TRIGGER IF NOT
    // EXISTS. Recreate this one transactionally once per church so deployed
    // databases gain the background-only timestamp exception too.
    migrateIndividualsBackgroundCheckTimestamp(db);
    ensureCompatibleUpdatedAtTriggers(db);

    churchDbs.set(churchId, db);
    return db;
  }

  static ensureChurchSchema(churchId) {
    const db = Database.getChurchDb(churchId);
    ensureProviderNeutralSyncSchema(db);
    ensureEngagementSchema(db, churchId);
    migratePeopleSyncRunTriggers(db);
    ensureCompatibleUpdatedAtTriggers(db);
    backfillProviderNeutralSync(db, churchId);
  }

  static backfillProviderNeutralSync(db, churchId) {
    return backfillProviderNeutralSync(db, churchId);
  }

  static migrateLegacyBatchAuthority(db, churchId) {
    return migrateLegacyBatchAuthority(db, churchId);
  }

  static setChurchContext(churchId, callback) {
    return asyncLocalStorage.run({ churchId }, callback);
  }

  static getCurrentChurchId() {
    const store = asyncLocalStorage.getStore();
    return store?.churchId;
  }

  static _getCurrentDb() {
    const churchId = Database.getCurrentChurchId();
    if (!churchId) {
      throw new Error(
        'No church context set. Use Database.setChurchContext() or Database.queryForChurch().'
      );
    }
    return Database.getChurchDb(churchId);
  }

  static async query(sql, params = []) {
    const db = Database._getCurrentDb();
    return Database._executeQuery(db, sql, params);
  }

  static async registryQuery(sql, params = []) {
    if (!registryDb) throw new Error('Registry database not initialized. Call Database.initialize() first.');
    return Database._executeQuery(registryDb, sql, params);
  }

  static async queryForChurch(churchId, sql, params = []) {
    const db = Database.getChurchDb(churchId);
    return Database._executeQuery(db, sql, params);
  }

  static async transaction(callback) {
    const db = Database._getCurrentDb();
    const churchId = Database.getCurrentChurchId();
    return Database._runTransaction(db, callback, churchId);
  }

  static async transactionForChurch(churchId, callback, { immediate = false, withRegistry = false } = {}) {
    const db = Database.getChurchDb(churchId);
    return Database.setChurchContext(churchId, () =>
      Database._runTransaction(db, callback, churchId, immediate, withRegistry)
    );
  }

  static async _runTransaction(db, callback, churchId, immediate = false, withRegistry = false) {
    const lock = churchId ? getChurchTxLock(churchId) : null;

    const run = async () => {
      const conn = {
        query: (sql, params = []) => Database._executeQuery(db, sql, params),
        queryReturning: (sql, params = []) => Database._executeReturningQuery(db, sql, params),
        beginTransaction: () => {},
        commit: () => {},
        rollback: () => {}
      };

      // Keep login routing and church account changes in one commit. Attach
      // only while holding this church's transaction lock.
      if (withRegistry) db.prepare('ATTACH DATABASE ? AS login_registry').run(registryDb.name);
      try {
        db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          const result = callback(conn);
          // Commit synchronous writes before yielding: another church may
          // need SQLite's registry write lock on the same event loop.
          const value = typeof result?.then === 'function' ? await result : result;
          db.exec('COMMIT');
          return value;
        } catch (err) {
          if (db.inTransaction) db.exec('ROLLBACK');
          if (!err.status) console.error('Database transaction error:', err);
          throw err;
        }
      } finally {
        if (withRegistry) db.exec('DETACH DATABASE login_registry');
      }
    };

    if (lock) {
      const prev = lock.queue;
      let release;
      lock.queue = new Promise((resolve) => { release = resolve; });
      lock.pending++;
      try {
        await prev;
        return await run();
      } finally {
        lock.pending--;
        release();
      }
    }
    return run();
  }

  static async testConnection() {
    try {
      if (!registryDb) {
        Database.initialize();
      }
      const result = registryDb.prepare('SELECT 1 as test').get();
      console.log('✅ Database connected successfully');
      return !!result;
    } catch (err) {
      console.error('❌ Database connection failed:', err.message);
      return false;
    }
  }

  static async executeMultipleStatements(sqlContent) {
    const db = Database._getCurrentDb();
    try {
      db.exec(sqlContent);
      return { success: true };
    } catch (err) {
      console.error('Database executeMultipleStatements error:', err);
      throw err;
    }
  }

  static _executeQuery(db, sql, params = []) {
    params = Database._normalizeParams(params);

    const expanded = Database._expandArrayParams(sql, params);
    sql = expanded.sql;
    params = expanded.params;

    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();
    const isRead = upper.startsWith('SELECT') ||
                   upper.startsWith('PRAGMA') ||
                   upper.startsWith('WITH') ||
                   upper.startsWith('EXPLAIN');

    try {
      if (isRead) {
        const stmt = db.prepare(sql);
        return stmt.all(...params);
      } else {
        const stmt = db.prepare(sql);
        const result = stmt.run(...params);
        return {
          insertId: Number(result.lastInsertRowid),
          affectedRows: result.changes
        };
      }
    } catch (err) {
      if (err.message && err.message.includes('no such table')) {
        console.error(`Table not found. SQL: ${sql.substring(0, 200)}`);
      }
      throw err;
    }
  }

  static _executeReturningQuery(db, sql, params = []) {
    params = Database._normalizeParams(params);
    const expanded = Database._expandArrayParams(sql, params);
    return db.prepare(expanded.sql).all(...expanded.params);
  }

  static _expandArrayParams(sql, params) {
    if (!params.some(p => Array.isArray(p))) return { sql, params };

    const newParams = [];
    let paramIdx = 0;
    const newSql = sql.replace(/\?/g, () => {
      const p = params[paramIdx++];
      if (Array.isArray(p)) {
        newParams.push(...p);
        return p.map(() => '?').join(', ');
      }
      newParams.push(p);
      return '?';
    });

    return { sql: newSql, params: newParams };
  }

  static _normalizeParams(params) {
    return params.map(p => {
      if (p === undefined) return null;
      if (typeof p === 'boolean') return p ? 1 : 0;
      return p;
    });
  }

  // --- Registry helpers ---

  static ensureChurch(churchId, churchName) {
    if (!registryDb) throw new Error('Registry not initialized');
    registryDb.prepare(
      'INSERT OR IGNORE INTO churches (church_id, church_name) VALUES (?, ?)'
    ).run(churchId, churchName || churchId);
    Database.getChurchDb(churchId);
  }

  static registerUserLookup(userId, email, mobileNumber, churchId) {
    if (!registryDb) throw new Error('Registry not initialized');
    const existing = registryDb.prepare(
      'SELECT person_id FROM user_lookup WHERE user_id = ? AND church_id = ?'
    ).get(userId, churchId);
    registryDb.prepare(
      'DELETE FROM user_lookup WHERE user_id = ? AND church_id = ?'
    ).run(userId, churchId);
    registryDb.prepare(
      'INSERT OR REPLACE INTO user_lookup (user_id, email, mobile_number, church_id, person_id) VALUES (?, ?, ?, ?, ?)'
    ).run(userId, email || null, mobileNumber || null, churchId, existing ? existing.person_id : null);
  }

  static lookupLinkedChurches(userId, churchId, email, mobileNumber) {
    if (!registryDb) return [];
    const selfRow = registryDb.prepare(
      'SELECT person_id FROM user_lookup WHERE user_id = ? AND church_id = ?'
    ).get(userId, churchId);
    const personId = selfRow ? selfRow.person_id : null;
    const emailParam = email || null;
    const mobileParam = mobileNumber || null;

    return registryDb.prepare(
      `SELECT DISTINCT ul.church_id, ul.user_id, c.church_name
       FROM user_lookup ul
       JOIN churches c ON c.church_id = ul.church_id
       WHERE ul.church_id != ?
         AND (
           (? IS NOT NULL AND LOWER(ul.email) = LOWER(?)) OR
           (? IS NOT NULL AND ul.mobile_number = ?) OR
           (? IS NOT NULL AND ul.person_id = ?)
         )`
    ).all(churchId, emailParam, emailParam, mobileParam, mobileParam, personId, personId);
  }

  static async resolveChurchSwitch(userId, churchId, email, mobileNumber, targetChurchId) {
    const linked = Database.lookupLinkedChurches(userId, churchId, email, mobileNumber);
    const target = linked.find(l => l.church_id === targetChurchId);
    if (!target) {
      return { ok: false, status: 403, error: 'That church is not linked to your account.' };
    }
    if (!Database.isChurchApproved(targetChurchId)) {
      return { ok: false, status: 403, error: 'That church is pending approval.' };
    }

    const targetUsers = await Database.queryForChurch(
      targetChurchId,
      'SELECT id, email, mobile_number, primary_contact_method, role, first_name, last_name, is_active, first_login_completed, default_gathering_id, church_id FROM users WHERE id = ?',
      [target.user_id]
    );
    if (targetUsers.length === 0 || !targetUsers[0].is_active) {
      return { ok: false, status: 401, error: 'That account is no longer active.' };
    }

    return { ok: true, targetUser: targetUsers[0] };
  }

  static linkUserLookups(churchIdA, userIdA, churchIdB, userIdB) {
    if (!registryDb) throw new Error('Registry not initialized');
    const rowA = registryDb.prepare(
      'SELECT person_id FROM user_lookup WHERE user_id = ? AND church_id = ?'
    ).get(userIdA, churchIdA);
    const rowB = registryDb.prepare(
      'SELECT person_id FROM user_lookup WHERE user_id = ? AND church_id = ?'
    ).get(userIdB, churchIdB);
    if (!rowA || !rowB) throw new Error('No registry entry found for one or both users');

    if (rowA.person_id && rowB.person_id && rowA.person_id !== rowB.person_id) {
      // Both already belong to different groups: merge B's whole group into A's.
      registryDb.prepare('UPDATE user_lookup SET person_id = ? WHERE person_id = ?')
        .run(rowA.person_id, rowB.person_id);
      return rowA.person_id;
    }

    const personId = rowA.person_id || rowB.person_id || randomUUID();
    registryDb.prepare('UPDATE user_lookup SET person_id = ? WHERE user_id = ? AND church_id = ?')
      .run(personId, userIdA, churchIdA);
    registryDb.prepare('UPDATE user_lookup SET person_id = ? WHERE user_id = ? AND church_id = ?')
      .run(personId, userIdB, churchIdB);
    return personId;
  }

  static unlinkUserLookup(churchId, userId) {
    if (!registryDb) throw new Error('Registry not initialized');
    const result = registryDb.prepare('UPDATE user_lookup SET person_id = NULL WHERE user_id = ? AND church_id = ?')
      .run(userId, churchId);
    return result.changes > 0;
  }

  static resyncUserLookup(userId) {
    const churchId = Database.getCurrentChurchId();
    if (!churchId) throw new Error('resyncUserLookup requires an active church context');
    const rows = Database.getChurchDb(churchId)
      .prepare('SELECT email, mobile_number FROM users WHERE id = ?')
      .get(userId);
    if (!rows) return;
    Database.registerUserLookup(userId, rows.email, rows.mobile_number, churchId);
  }

  static lookupChurchByEmail(email) {
    if (!registryDb) return null;
    return registryDb.prepare(
      'SELECT church_id, user_id FROM user_lookup WHERE LOWER(email) = LOWER(?)'
    ).get(email) || null;
  }

  static lookupChurchByMobile(mobile) {
    if (!registryDb) return null;
    return registryDb.prepare(
      'SELECT church_id, user_id FROM user_lookup WHERE mobile_number = ?'
    ).get(mobile) || null;
  }

  static lookupAllChurchesByMobile(mobile) {
    if (!registryDb) return [];
    return registryDb.prepare(
      `SELECT ul.church_id, ul.user_id, c.church_name
       FROM user_lookup ul
       JOIN churches c ON c.church_id = ul.church_id
       WHERE ul.mobile_number = ?`
    ).all(mobile);
  }

  static lookupAllChurchesByEmail(email) {
    if (!registryDb) return [];
    return registryDb.prepare(
      `SELECT ul.church_id, ul.user_id, c.church_name
       FROM user_lookup ul
       JOIN churches c ON c.church_id = ul.church_id
       WHERE LOWER(ul.email) = LOWER(?)`
    ).all(email);
  }

  static listChurches() {
    if (!registryDb) return [];
    return registryDb.prepare('SELECT * FROM churches ORDER BY church_name').all();
  }

  static isChurchApproved(churchId) {
    if (!registryDb) return false;
    const row = registryDb.prepare('SELECT is_approved FROM churches WHERE church_id = ?').get(churchId);
    return row ? !!row.is_approved : false;
  }

  static getRegistrationAutoApproval() {
    const row = registryDb.prepare(
      "SELECT setting_value FROM platform_settings WHERE setting_key = 'auto_approve_new_organisations'"
    ).get();
    return row?.setting_value === '1';
  }

  static setRegistrationAutoApproval(enabled) {
    registryDb.prepare(`
      INSERT INTO platform_settings (setting_key, setting_value) VALUES ('auto_approve_new_organisations', ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = datetime('now')
    `).run(enabled === true ? '1' : '0');
  }

  static getChurchName(churchId) {
    if (!registryDb) return null;
    const row = registryDb.prepare('SELECT church_name FROM churches WHERE church_id = ?').get(churchId);
    return row ? row.church_name : null;
  }

  static approveChurch(churchId, approved) {
    if (!registryDb) throw new Error('Registry not initialized');
    registryDb.prepare('UPDATE churches SET is_approved = ? WHERE church_id = ?').run(approved ? 1 : 0, churchId);
  }

  static migrateRegistry(db = registryDb) {
    if (!db) return;
    const cols = db.prepare('PRAGMA table_info(churches)').all();
    if (!cols.some(c => c.name === 'is_approved')) {
      db.exec('ALTER TABLE churches ADD COLUMN is_approved INTEGER DEFAULT 0');
      // Approve all existing churches so they aren't locked out
      db.exec('UPDATE churches SET is_approved = 1');
      console.log('✅ Registry migration: added is_approved column, approved all existing churches');
    }

    const lookupCols = db.prepare('PRAGMA table_info(user_lookup)').all();
    if (!lookupCols.some(c => c.name === 'person_id')) {
      db.exec('ALTER TABLE user_lookup ADD COLUMN person_id TEXT');
      console.log('✅ Registry migration: added person_id column to user_lookup');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_user_lookup_person ON user_lookup(person_id)');
  }

  static getRegistryDb() {
    return registryDb;
  }

  static closeChurchDb(churchId) {
    const db = churchDbs.get(churchId);
    if (db) {
      try { db.close(); } catch (_) {}
      churchDbs.delete(churchId);
    }
    churchTxLocks.delete(churchId);
  }

  static closeAll() {
    for (const [, db] of churchDbs) {
      try { db.close(); } catch (_) {}
    }
    churchDbs.clear();
    if (registryDb) {
      try { registryDb.close(); } catch (_) {}
      registryDb = null;
    }
  }
}

module.exports = Database;
