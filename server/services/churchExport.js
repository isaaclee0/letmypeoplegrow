const Sqlite = require('better-sqlite3');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const Database = require('../config/database');
const { getChurchDate } = require('../utils/churchTime');

// Review new tables before exposing them in an admin download or email.
const exportTables = new Set(`
  users church_settings gathering_types user_gathering_assignments families individuals
  gathering_lists attendance_sessions attendance_records headcount_records kiosk_checkins
  notification_rules notifications visitor_config audit_log ai_chat_conversations ai_chat_messages
  user_preferences integration_connections contacts family_caregivers contact_notifications
  absence_dismissals user_invitations onboarding_progress planning_center_sync_batches
  planning_center_medical_note_gatherings pastoral_insight_states engagement_settings
  engagement_decline_events engagement_evaluation_state engagement_tier_state
  engagement_tier_transitions engagement_history_backfills engagement_decline_deliveries
  integration_connection_generations external_person_links external_family_links
  people_sync_match_exclusions people_sync_match_holds people_sync_reconciliation_keeps
  people_sync_household_preferences people_sync_local_households people_sync_review_applications
  people_sync_migration_issues people_sync_settings people_sync_batches people_sync_runs
  people_sync_batch_identity_projection_states people_sync_batch_identity_projection_items
`.trim().split(/\s+/));
// Not exported. The Planning Center directory and list-membership tables are
// rebuildable caches, and the directory names people who were never in this
// church's records. Deletion removes them with the rest of the database file.
const internalTables = new Set(['migrations', 'otc_codes', 'sms_send_log', 'people_sync_authority_preview_intents',
  'planning_center_directory', 'people_sync_source_members']);

function isSecret(name) {
  const key = name.replaceAll('_', '').toLowerCase();
  return /apikey|password|credential|token|secret|pinhash/.test(key) ||
    ['pin', 'kioskpin', 'authorization', 'authoritypreviewid'].includes(key);
}

function csvCell(value) {
  if (value == null) return '';
  let text = String(value);
  // Audit records, onboarding progress and user preferences can hold nested JSON.
  if (/^\s*[\[{]/.test(text)) {
    let redacted = false;
    let parsed;
    try {
      parsed = JSON.parse(text, (key, item) => {
        if (!isSecret(key)) return item;
        redacted = true;
        return undefined;
      });
    } catch { /* Free text may also start with a bracket. */ }
    if (redacted && parsed !== undefined) text = JSON.stringify(parsed);
  }
  // Keep spreadsheet apps from evaluating user-entered text as a formula.
  if (typeof value === 'string' && /^(?:[\t\r\n]|\s*[=+@-])/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function* csvLines(columns, rows) {
  const fields = columns.filter(name => !isSecret(name));
  yield fields.map(csvCell).join(',') + '\n';
  for (let row of rows) {
    const key = row.preference_key?.toLowerCase();
    if (key && (key.startsWith('elvanto') || isSecret(key))) continue;
    if (key === 'ai_config') {
      // This preference stores its credential alongside the public settings.
      let config;
      try { config = JSON.parse(row.preference_value); } catch { continue; }
      if (!config || typeof config !== 'object') continue;
      const { provider, model, connected_at } = config;
      row = { ...row, preference_value: JSON.stringify({ provider, model, connected_at }) };
    }
    yield fields.map(field => csvCell(row[field])).join(',') + '\n';
  }
}

function rowsToCsv(rows) {
  return rows.length ? Array.from(csvLines(Object.keys(rows[0]), rows)).join('') : '';
}

function exportFilename(timeZone, now = new Date()) {
  return `church-data-export-${getChurchDate(now, timeZone)}.zip`;
}

function getRegistryRecords(churchId) {
  const db = Database.getRegistryDb();
  return db.transaction(() => ({
    churches: db.prepare('SELECT * FROM churches WHERE church_id = ?').all(churchId),
    user_lookup: db.prepare('SELECT * FROM user_lookup WHERE church_id = ? ORDER BY id').all(churchId),
    organisation_referrals: db.prepare(`SELECT id, church_id, invited_by, referrer_name, email, sent_at,
      expires_at, last_attempt_at, delivery_failed, registered_church_id, redeemed_at
      FROM organisation_referrals WHERE church_id = ? ORDER BY id`).all(churchId),
  }))();
}

async function withChurchSnapshot(churchId, deleting, action) {
  const records = getRegistryRecords(churchId);
  if (!records.churches.length) throw Object.assign(new Error('Organisation not found.'), { status: 404 });
  // Use an independent connection. A slow download cannot see changes made
  // halfway through, and a missing file can never create an empty backup.
  const db = new Sqlite(Database.churchDatabasePath(churchId), { readonly: !deleting, fileMustExist: true, timeout: 0 });
  try {
    db.exec(deleting ? 'BEGIN IMMEDIATE' : 'BEGIN');
    return await action({ db, churchId, records, deleting });
  } finally {
    db.close();
  }
}

async function writeChurchExport({ db, churchId, records, deleting }, destination) {
  const { default: ZipStream } = await import('zip-stream');
  const archive = new ZipStream({ zlib: { level: 6 } });
  const add = promisify(archive.entry.bind(archive));
  let input;

  async function writeEntries() {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all();
    for (const table of tables) {
      if (internalTables.has(table)) continue;
      if (!exportTables.has(table)) throw new Error(`No church export policy for table ${table}`);
      const where = table === 'ai_chat_messages'
        ? 'conversation_id IN (SELECT id FROM ai_chat_conversations WHERE church_id = ?)'
        // Older records can have a null church_id in their per-church database.
        : 'church_id = ? OR church_id IS NULL';
      // Deletion removes the whole SQLite file. Abort if the scoped export
      // would leave any business records out (including orphaned messages).
      if (deleting && db.prepare(`SELECT 1 FROM "${table}" WHERE NOT (${where}) LIMIT 1`).get(churchId)) {
        throw Object.assign(new Error('The database contains records outside this organisation. Deletion was stopped.'), { status: 409 });
      }
      const statement = db.prepare(`SELECT * FROM "${table}" WHERE ${where}`);
      input = Readable.from(csvLines(statement.columns().map(c => c.name), statement.iterate(churchId)));
      input.on('error', err => archive.destroy(err));
      try {
        await add(input, { name: table + '.csv' });
      } finally {
        input.destroy();
        input = undefined;
      }
    }
    for (const [table, rows] of Object.entries(records)) {
      if (rows.length) await add(rowsToCsv(rows), { name: table + '.csv' });
    }
    await add('Each CSV contains one type of record. Match ID columns between files, for example attendance_records.individual_id to individuals.id. Dates and times are stored as recorded. Login codes, credentials and internal operational records are excluded.\n', { name: 'README.txt' });
    archive.finalize();
  }

  try {
    await Promise.all([pipeline(archive, destination), writeEntries()]);
  } finally {
    input?.destroy();
    archive.destroy();
  }
}

function streamChurchExport(churchId, destination) {
  return withChurchSnapshot(churchId, false, snapshot => writeChurchExport(snapshot, destination));
}

module.exports = { streamChurchExport, writeChurchExport, withChurchSnapshot, getRegistryRecords, rowsToCsv, exportFilename };
