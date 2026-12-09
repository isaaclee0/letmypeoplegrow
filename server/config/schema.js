const {
  ENGAGEMENT_SCHEMA_SQL,
  ENGAGEMENT_LOOKUP_INDEX_SQL,
} = require('./engagementSchema');

const REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS churches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL UNIQUE,
  church_name TEXT NOT NULL,
  is_approved INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_lookup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  email TEXT,
  mobile_number TEXT,
  church_id TEXT NOT NULL,
  person_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_lookup_email ON user_lookup(email);
CREATE INDEX IF NOT EXISTS idx_user_lookup_mobile ON user_lookup(mobile_number);
CREATE INDEX IF NOT EXISTS idx_user_lookup_church ON user_lookup(church_id);

CREATE TABLE IF NOT EXISTS organisation_referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  invited_by INTEGER NOT NULL,
  referrer_name TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  attempt_id TEXT NOT NULL,
  last_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  delivery_failed INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  expires_at TEXT,
  registered_church_id TEXT,
  redeemed_at TEXT,
  UNIQUE(church_id, email),
  FOREIGN KEY (church_id) REFERENCES churches(church_id) ON DELETE CASCADE,
  FOREIGN KEY (registered_church_id) REFERENCES churches(church_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_organisation_referrals_email ON organisation_referrals(email);

CREATE TABLE IF NOT EXISTS platform_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);
`;

function peopleSyncRunsTableSql(tableName, ifNotExists = true) {
  if (!/^[a-z_]+$/.test(tableName)) throw new Error('Invalid people-sync runs table name');
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  batch_id INTEGER,
  trigger TEXT NOT NULL CHECK(trigger IN ('onboarding', 'manual', 'run_now', 'scheduled', 'authority_switch', 'full_reconciliation', 'people_import', 'setup_review')),
  fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('full', 'incremental')),
  status TEXT NOT NULL CHECK(status IN ('running', 'review_required', 'applied', 'failed', 'cancelled')),
  counts TEXT NOT NULL DEFAULT '{}',
  review_notification_fingerprint TEXT,
  error_code TEXT,
  error_message TEXT,
  external_watermark TEXT,
  source_provenance TEXT,
  started_at TEXT DEFAULT (datetime('now')),
  completed_at TEXT,
  FOREIGN KEY (batch_id) REFERENCES people_sync_batches(id) ON DELETE SET NULL
);`;
}

const PROVIDER_NEUTRAL_SYNC_SCHEMA = `
CREATE TABLE IF NOT EXISTS integration_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  auth_type TEXT NOT NULL CHECK(auth_type IN ('oauth', 'api_key')),
  credential_ciphertext TEXT NOT NULL,
  credential_nonce TEXT NOT NULL,
  credential_auth_tag TEXT NOT NULL,
  credential_key_version INTEGER NOT NULL DEFAULT 1,
  connection_status TEXT NOT NULL DEFAULT 'connected'
    CHECK(connection_status IN ('connected', 'invalid', 'validation_unavailable')),
  connected_by INTEGER,
  connected_at TEXT DEFAULT (datetime('now')),
  last_validated_at TEXT,
  last_error_code TEXT,
  metadata TEXT,
  metadata_cached_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider),
  FOREIGN KEY (connected_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_integration_connections_church ON integration_connections(church_id);

-- Durable mutation generations preserve disconnect ordering even when no
-- credential row exists. This is intentionally separate from the encrypted
-- connection row so a no-op disconnect still leaves a cross-process CAS
-- tombstone for a provider validation that began earlier.
CREATE TABLE IF NOT EXISTS integration_connection_generations (
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (church_id, provider)
);

CREATE TABLE IF NOT EXISTS external_person_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_person_id TEXT NOT NULL,
  individual_id INTEGER NOT NULL,
  link_source TEXT NOT NULL CHECK(link_source IN ('matched', 'created', 'manual', 'legacy_backfill')),
  linked_at TEXT DEFAULT (datetime('now')),
  last_seen_at TEXT,
  missing_full_sync_count INTEGER NOT NULL DEFAULT 0,
  review_declined INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_person_id),
  UNIQUE(church_id, provider, individual_id),
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_external_person_links_church ON external_person_links(church_id);
CREATE INDEX IF NOT EXISTS idx_external_person_links_lookup ON external_person_links(church_id, provider, external_person_id);
CREATE INDEX IF NOT EXISTS idx_external_person_links_individual ON external_person_links(individual_id);

CREATE TABLE IF NOT EXISTS planning_center_directory (
  church_id TEXT NOT NULL,
  external_person_id TEXT NOT NULL,
  first_name TEXT,
  last_name TEXT,
  status TEXT,
  is_child INTEGER,
  household_ids TEXT,
  household_names TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (church_id, external_person_id)
);
CREATE INDEX IF NOT EXISTS idx_pco_directory_name ON planning_center_directory(church_id, last_name, first_name);

CREATE TABLE IF NOT EXISTS external_family_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_family_id TEXT NOT NULL,
  family_id INTEGER NOT NULL,
  link_source TEXT NOT NULL CHECK(link_source IN ('matched', 'created', 'manual', 'legacy_backfill')),
  linked_at TEXT DEFAULT (datetime('now')),
  last_seen_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_family_id),
  UNIQUE(church_id, provider, family_id),
  FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_external_family_links_church ON external_family_links(church_id);
CREATE INDEX IF NOT EXISTS idx_external_family_links_lookup ON external_family_links(church_id, provider, external_family_id);
CREATE INDEX IF NOT EXISTS idx_external_family_links_family ON external_family_links(family_id);

CREATE TABLE IF NOT EXISTS people_sync_match_exclusions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_person_id TEXT NOT NULL,
  individual_id INTEGER NOT NULL,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_person_id, individual_id),
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_match_exclusions_lookup
  ON people_sync_match_exclusions(church_id, provider, external_person_id);

CREATE TABLE IF NOT EXISTS people_sync_match_holds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_person_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('deferred', 'pair_rejected')),
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_person_id),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_match_holds_lookup
  ON people_sync_match_holds(church_id, provider, external_person_id);

-- A reviewer chose "keep LMPG as it is" for a household or attendance-list
-- difference. The planner hides that difference while its fingerprint (the
-- facts on both sides when it was kept) still matches; any change on either
-- side brings it back for review. Provider-wide, like holds/exclusions.
CREATE TABLE IF NOT EXISTS people_sync_reconciliation_keeps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  kind TEXT NOT NULL CHECK(kind IN ('household', 'gathering_removal')),
  subject_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, kind, subject_key),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_reconciliation_keeps_lookup
  ON people_sync_reconciliation_keeps(church_id, provider);

-- Reviewed household preferences are provider-wide and bound to an established
-- local person. They never replace or modify the provider's own memberships.
CREATE TABLE IF NOT EXISTS people_sync_household_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_person_id TEXT NOT NULL,
  individual_id INTEGER NOT NULL,
  household_id TEXT NOT NULL,
  display_name TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_person_id),
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_household_preferences_lookup
  ON people_sync_household_preferences(church_id, provider);

-- LMPG placement decisions do not select or claim a provider household.
-- Retain a deleted family's ID so the next review can flag the missing target
-- instead of silently turning a remembered household into "no family".
CREATE TABLE IF NOT EXISTS people_sync_local_households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  external_person_id TEXT NOT NULL,
  individual_id INTEGER NOT NULL,
  family_id INTEGER,
  group_id TEXT NOT NULL,
  source_fingerprint TEXT,
  selected_external_family_id TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, external_person_id),
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_local_households_lookup
  ON people_sync_local_households(church_id, provider);

CREATE TABLE IF NOT EXISTS people_sync_review_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  review_token_digest TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  applied_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, review_token_digest),
  FOREIGN KEY (applied_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_review_applications_lookup
  ON people_sync_review_applications(church_id, provider, created_at);

CREATE TABLE IF NOT EXISTS people_sync_authority_preview_intents (
  church_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  authority_preview_id TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, authority_preview_id)
);

CREATE TABLE IF NOT EXISTS people_sync_migration_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  entity_type TEXT NOT NULL CHECK(entity_type IN ('person', 'family')),
  external_id TEXT NOT NULL,
  local_entity_ids TEXT NOT NULL,
  reason_code TEXT NOT NULL CHECK(reason_code IN ('duplicate_legacy_external_id')),
  first_detected_at TEXT DEFAULT (datetime('now')),
  last_detected_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, entity_type, external_id, reason_code)
);
CREATE INDEX IF NOT EXISTS idx_people_sync_migration_issues_church
  ON people_sync_migration_issues(church_id, provider);

CREATE TABLE IF NOT EXISTS people_sync_settings (
  church_id TEXT PRIMARY KEY,
  authority_provider TEXT NOT NULL DEFAULT 'none'
    CHECK(authority_provider IN ('none', 'planning_center', 'elvanto')),
  pending_authority_provider TEXT
    CHECK(pending_authority_provider IS NULL OR pending_authority_provider IN ('planning_center', 'elvanto')),
  elvanto_include_contacts INTEGER NOT NULL DEFAULT 1,
  elvanto_align_people_type INTEGER NOT NULL DEFAULT 1,
  sync_enabled INTEGER NOT NULL DEFAULT 1,
  people_editing_locked INTEGER NOT NULL DEFAULT 1,
  authoritative_rules_confirmed_at TEXT,
  pending_list_removal_review TEXT,
  full_reconciliation_frequency TEXT NOT NULL DEFAULT 'weekly',
  full_reconciliation_day INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TRIGGER IF NOT EXISTS ensure_people_sync_settings
AFTER INSERT ON church_settings
BEGIN
  INSERT OR IGNORE INTO people_sync_settings (church_id, authority_provider)
  VALUES (
    NEW.church_id,
    CASE WHEN NEW.planning_center_sync_indicator = 1 THEN 'planning_center' ELSE 'none' END
  );
END;

CREATE TABLE IF NOT EXISTS people_sync_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  filter_schema_version INTEGER NOT NULL DEFAULT 1,
  filter_config TEXT NOT NULL DEFAULT '{}',
  filter_revision INTEGER NOT NULL DEFAULT 1,
  draft_filter_schema_version INTEGER,
  draft_filter_config TEXT,
  draft_filter_base_revision INTEGER,
  draft_filter_updated_at TEXT,
  source_kind TEXT,
  source_external_id TEXT,
  source_name TEXT,
  source_revision INTEGER NOT NULL DEFAULT 1,
  membership_source_revision INTEGER,
  membership_read_token TEXT,
  empty_read_pending_since TEXT,
  draft_source_kind TEXT,
  draft_source_external_id TEXT,
  draft_source_name TEXT,
  draft_source_base_revision INTEGER,
  draft_source_updated_at TEXT,
  source_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK(source_status IN ('unknown', 'available', 'missing', 'error')),
  source_status_checked_at TEXT,
  source_status_error_code TEXT,
  default_people_type TEXT NOT NULL DEFAULT 'regular'
    CHECK(default_people_type IN ('regular', 'local_visitor', 'traveller_visitor')),
  gathering_type_id INTEGER,
  gathering_auto_remove_enabled INTEGER NOT NULL DEFAULT 0,
  schedule_enabled INTEGER NOT NULL DEFAULT 0,
  schedule_frequency TEXT NOT NULL DEFAULT 'weekly',
  schedule_day INTEGER NOT NULL DEFAULT 1,
  legacy_provider_batch_id INTEGER,
  last_external_watermark TEXT,
  last_sync_at TEXT,
  last_sync_result TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, legacy_provider_batch_id),
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_people_sync_batches_church ON people_sync_batches(church_id);
CREATE INDEX IF NOT EXISTS idx_people_sync_batches_provider ON people_sync_batches(church_id, provider);

-- Observational, source-bound attribution for unresolved identities. Durable
-- holds/exclusions remain provider-wide authority; these rows only let batch
-- cards identify which current source memberships need attention.
CREATE TABLE IF NOT EXISTS people_sync_batch_identity_projection_states (
  batch_id INTEGER PRIMARY KEY,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  source_role TEXT NOT NULL CHECK(source_role IN ('active', 'draft')),
  source_identity_digest TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision >= 1),
  source_base_revision INTEGER,
  observed_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (batch_id) REFERENCES people_sync_batches(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_people_sync_batch_identity_projection_state_lookup
  ON people_sync_batch_identity_projection_states(church_id, provider, batch_id);

CREATE TABLE IF NOT EXISTS people_sync_batch_identity_projection_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('planning_center', 'elvanto')),
  batch_id INTEGER NOT NULL,
  external_person_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('identity_decision_required', 'deferred', 'pair_rejected')),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(church_id, provider, batch_id, external_person_id),
  FOREIGN KEY (batch_id) REFERENCES people_sync_batch_identity_projection_states(batch_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_people_sync_batch_identity_projection_item_lookup
  ON people_sync_batch_identity_projection_items(church_id, provider, batch_id);

${peopleSyncRunsTableSql('people_sync_runs')}
CREATE INDEX IF NOT EXISTS idx_people_sync_runs_church ON people_sync_runs(church_id);
CREATE INDEX IF NOT EXISTS idx_people_sync_runs_lookup ON people_sync_runs(church_id, provider, batch_id, started_at);

-- Which provider people were on each synced list at the last complete read.
-- Used to warn how many people a list removal would archive.
CREATE TABLE IF NOT EXISTS people_sync_source_members (
  church_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  batch_id INTEGER NOT NULL,
  external_person_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (church_id, provider, batch_id, external_person_id)
);
`;

const ONBOARDING_PROGRESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS onboarding_progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  current_step INTEGER DEFAULT 1,
  church_info TEXT,
  gatherings TEXT,
  csv_upload TEXT,
  completed_steps TEXT,
  guided_state TEXT,
  church_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_onboard_user ON onboarding_progress(user_id);
`;

const CHURCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  executed_at TEXT DEFAULT (datetime('now')),
  execution_time_ms INTEGER DEFAULT 0,
  status TEXT DEFAULT 'success' CHECK(status IN ('pending', 'success', 'failed')),
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_migrations_version ON migrations(version);
CREATE INDEX IF NOT EXISTS idx_migrations_status ON migrations(status);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL,
  email TEXT,
  mobile_number TEXT,
  primary_contact_method TEXT DEFAULT 'email' CHECK(primary_contact_method IN ('email', 'sms')),
  role TEXT NOT NULL DEFAULT 'attendance_taker' CHECK(role IN ('admin', 'coordinator', 'attendance_taker')),
  first_name TEXT,
  last_name TEXT,
  is_active INTEGER DEFAULT 1,
  is_invited INTEGER DEFAULT 0,
  first_login_completed INTEGER DEFAULT 0,
  default_gathering_id INTEGER,
  email_notifications INTEGER DEFAULT 1,
  sms_notifications INTEGER DEFAULT 1,
  notification_frequency TEXT DEFAULT 'instant' CHECK(notification_frequency IN ('instant', 'daily', 'weekly')),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  last_login_at TEXT,
  UNIQUE(email),
  UNIQUE(mobile_number)
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_mobile ON users(mobile_number);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);
CREATE INDEX IF NOT EXISTS idx_users_church ON users(church_id);

CREATE TABLE IF NOT EXISTS otc_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_identifier TEXT NOT NULL,
  contact_type TEXT NOT NULL CHECK(contact_type IN ('email', 'sms')),
  code TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER DEFAULT 0,
  church_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_otc_contact_code ON otc_codes(contact_identifier, code);
CREATE INDEX IF NOT EXISTS idx_otc_expires ON otc_codes(expires_at);

CREATE TABLE IF NOT EXISTS sms_send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT,
  contact_identifier TEXT NOT NULL,
  sent_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sms_send_log_contact ON sms_send_log(contact_identifier, sent_at);

CREATE TABLE IF NOT EXISTS church_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT,
  church_name TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT 'AU',
  timezone TEXT DEFAULT 'Australia/Sydney',
  default_gathering_duration INTEGER DEFAULT 90,
  email_from_name TEXT DEFAULT 'Let My People Grow',
  email_from_address TEXT DEFAULT 'noreply@letmypeoplegrow.com.au',
  brevo_api_key TEXT,
  onboarding_completed INTEGER DEFAULT 0,
  onboarding_version INTEGER NOT NULL DEFAULT 0,
  has_sample_data INTEGER DEFAULT 0,
  default_badge_text TEXT,
  default_child_badge_text TEXT,
  default_child_badge_color TEXT,
  default_child_badge_icon TEXT,
  child_flair_color TEXT,
  default_adult_badge_text TEXT,
  default_adult_badge_color TEXT,
  default_adult_badge_icon TEXT,
  location_name TEXT,
  location_lat REAL,
  location_lng REAL,
  weekly_review_email_enabled INTEGER DEFAULT 1,
  weekly_review_email_day TEXT DEFAULT NULL,
  weekly_review_email_include_insight INTEGER DEFAULT 1,
  weekly_review_email_last_sent TEXT,
  weekly_review_guidance TEXT,
  weekly_review_guidance_inputs TEXT,
  weekly_review_guidance_updated_at TEXT,
  caregiver_absence_threshold INTEGER DEFAULT 3,
  planning_center_sync_indicator INTEGER DEFAULT 0,
  planning_center_auto_archive INTEGER DEFAULT 0,
  planning_center_last_sync TEXT,
  planning_center_last_sync_archived INTEGER DEFAULT 0,
  planning_center_sync_enabled INTEGER DEFAULT 0,
  planning_center_sync_frequency TEXT DEFAULT 'weekly',
  planning_center_sync_day INTEGER DEFAULT 1,
  planning_center_membership_allowlist TEXT,
  planning_center_membership_filter_enabled INTEGER DEFAULT 1,
  planning_center_field_filter_enabled INTEGER DEFAULT 0,
  planning_center_field_filters TEXT,
  planning_center_last_sync_result TEXT,
  planning_center_checkin_import_state TEXT,
  planning_center_reconciliation_schedule_enabled INTEGER DEFAULT 0,
  planning_center_reconciliation_frequency TEXT DEFAULT 'weekly',
  planning_center_reconciliation_day INTEGER DEFAULT 1,
  planning_center_reconciliation_last_run_at TEXT,
  planning_center_reconciliation_last_result TEXT,
  planning_center_membership_cache TEXT,
  planning_center_field_definitions_cache TEXT,
  planning_center_last_notified_review TEXT,
  planning_center_track_background_checks INTEGER DEFAULT 0,
  planning_center_medical_notes_enabled INTEGER NOT NULL DEFAULT 0,
  planning_center_medical_notes_minimum_role TEXT NOT NULL DEFAULT 'admin',
  planning_center_medical_notes_badge_icon TEXT,
  planning_center_medical_notes_badge_color TEXT,
  planning_center_medical_notes_last_refreshed_at TEXT,
  planning_center_medical_notes_last_refresh_result TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gathering_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  day_of_week TEXT CHECK(day_of_week IN ('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday')),
  start_time TEXT,
  end_time TEXT,
  duration_minutes INTEGER DEFAULT 90,
  frequency TEXT DEFAULT 'weekly' CHECK(frequency IN ('weekly', 'biweekly', 'monthly')),
  attendance_type TEXT DEFAULT 'standard' CHECK(attendance_type IN ('standard', 'headcount')),
  custom_schedule TEXT,
  kiosk_enabled INTEGER DEFAULT 0,
  leader_checkin_enabled INTEGER DEFAULT 0,
  kiosk_message TEXT,
  kiosk_end_time TEXT,
  group_by_family INTEGER DEFAULT 1,
  regular_roster_deferred INTEGER NOT NULL DEFAULT 0,
  individual_mode INTEGER DEFAULT 0,
  requires_background_check INTEGER DEFAULT 0,
  engagement_role TEXT CHECK (engagement_role IN ('primary','community','other')),
  is_active INTEGER DEFAULT 1,
  created_by INTEGER,
  church_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_gatherings_name ON gathering_types(name);
CREATE INDEX IF NOT EXISTS idx_gatherings_active ON gathering_types(is_active);
CREATE INDEX IF NOT EXISTS idx_gatherings_day ON gathering_types(day_of_week);
CREATE INDEX IF NOT EXISTS idx_gatherings_type ON gathering_types(attendance_type);
CREATE INDEX IF NOT EXISTS idx_gatherings_church ON gathering_types(church_id);

CREATE TABLE IF NOT EXISTS planning_center_medical_note_gatherings (
  church_id TEXT NOT NULL,
  gathering_type_id INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (church_id, gathering_type_id),
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pco_medical_gatherings_church
  ON planning_center_medical_note_gatherings(church_id);

CREATE TABLE IF NOT EXISTS user_gathering_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  gathering_type_id INTEGER NOT NULL,
  assigned_by INTEGER,
  assigned_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE,
  FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE(user_id, gathering_type_id)
);
CREATE INDEX IF NOT EXISTS idx_uga_user ON user_gathering_assignments(user_id);
CREATE INDEX IF NOT EXISTS idx_uga_gathering ON user_gathering_assignments(gathering_type_id);
CREATE INDEX IF NOT EXISTS idx_uga_church ON user_gathering_assignments(church_id);

CREATE TABLE IF NOT EXISTS families (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_name TEXT NOT NULL,
  family_notes TEXT,
  family_identifier TEXT,
  planning_center_id TEXT,
  family_type TEXT DEFAULT 'regular',
  last_attended TEXT,
  created_by INTEGER,
  church_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_families_name ON families(family_name);
CREATE INDEX IF NOT EXISTS idx_families_church ON families(church_id);

CREATE TABLE IF NOT EXISTS individuals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  people_type TEXT DEFAULT 'regular' CHECK(people_type IN ('regular', 'local_visitor', 'traveller_visitor')),
  last_attendance_date TEXT,
  family_id INTEGER,
  is_child INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  is_visitor INTEGER DEFAULT 0,
  created_by INTEGER,
  church_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  badge_text TEXT,
  badge_color TEXT,
  badge_icon TEXT,
  planning_center_id TEXT,
  pco_link_declined INTEGER DEFAULT 0,
  pco_background_check_cleared INTEGER,
  pco_has_medical_notes INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_individuals_name ON individuals(last_name, first_name);
CREATE INDEX IF NOT EXISTS idx_individuals_family ON individuals(family_id);
CREATE INDEX IF NOT EXISTS idx_individuals_active ON individuals(is_active);
CREATE INDEX IF NOT EXISTS idx_individuals_church ON individuals(church_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_individuals_pco_id_unique
  ON individuals(church_id, planning_center_id) WHERE planning_center_id IS NOT NULL;

${PROVIDER_NEUTRAL_SYNC_SCHEMA}

CREATE TABLE IF NOT EXISTS gathering_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gathering_type_id INTEGER NOT NULL,
  individual_id INTEGER NOT NULL,
  added_by INTEGER,
  church_id TEXT,
  added_at TEXT DEFAULT (datetime('now')),
  added_by_pco_batch_id INTEGER,
  added_by_sync_batch_id INTEGER REFERENCES people_sync_batches(id) ON DELETE SET NULL,
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE,
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  FOREIGN KEY (added_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (added_by_pco_batch_id) REFERENCES planning_center_sync_batches(id) ON DELETE SET NULL,
  UNIQUE(gathering_type_id, individual_id)
);
CREATE INDEX IF NOT EXISTS idx_gl_gathering ON gathering_lists(gathering_type_id);
CREATE INDEX IF NOT EXISTS idx_gl_individual ON gathering_lists(individual_id);

CREATE TABLE IF NOT EXISTS planning_center_sync_batches (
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
);
CREATE INDEX IF NOT EXISTS idx_pcsb_church ON planning_center_sync_batches(church_id);

CREATE TABLE IF NOT EXISTS attendance_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gathering_type_id INTEGER NOT NULL,
  session_date TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  notes TEXT,
  headcount_mode TEXT DEFAULT 'separate',
  roster_snapshotted INTEGER DEFAULT 0,
  excluded_from_stats INTEGER DEFAULT 0,
  session_status TEXT NOT NULL DEFAULT 'open' CHECK (session_status IN ('open','held','cancelled')),
  roster_provenance_version INTEGER NOT NULL DEFAULT 0,
  cancelled_at TEXT,
  cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(gathering_type_id, session_date, church_id)
);
CREATE INDEX IF NOT EXISTS idx_as_gathering_date ON attendance_sessions(gathering_type_id, session_date);
CREATE INDEX IF NOT EXISTS idx_as_date ON attendance_sessions(session_date);
CREATE INDEX IF NOT EXISTS idx_as_church ON attendance_sessions(church_id);

CREATE TABLE IF NOT EXISTS attendance_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  individual_id INTEGER NOT NULL,
  present INTEGER DEFAULT 0,
  eligible_at_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (eligible_at_snapshot IN (0,1)),
  people_type_at_time TEXT CHECK(people_type_at_time IN ('regular', 'local_visitor', 'traveller_visitor')),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES attendance_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  UNIQUE(session_id, individual_id)
);
CREATE INDEX IF NOT EXISTS idx_ar_session ON attendance_records(session_id);
CREATE INDEX IF NOT EXISTS idx_ar_individual ON attendance_records(individual_id);
CREATE INDEX IF NOT EXISTS idx_ar_present ON attendance_records(present);
CREATE INDEX IF NOT EXISTS idx_ar_church ON attendance_records(church_id);

CREATE TABLE IF NOT EXISTS headcount_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  headcount INTEGER NOT NULL DEFAULT 0,
  updated_by INTEGER NOT NULL,
  updated_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES attendance_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(session_id, updated_by)
);
CREATE INDEX IF NOT EXISTS idx_hr_church ON headcount_records(church_id);
CREATE INDEX IF NOT EXISTS idx_hr_session ON headcount_records(session_id);

CREATE TABLE IF NOT EXISTS user_invitations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  mobile_number TEXT,
  primary_contact_method TEXT DEFAULT 'email' CHECK(primary_contact_method IN ('email', 'sms')),
  role TEXT NOT NULL CHECK(role IN ('admin', 'coordinator', 'attendance_taker')),
  first_name TEXT,
  last_name TEXT,
  invited_by INTEGER,
  invitation_token TEXT NOT NULL UNIQUE,
  gathering_assignments TEXT,
  expires_at TEXT,
  accepted INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_inv_token ON user_invitations(invitation_token);
CREATE INDEX IF NOT EXISTS idx_inv_email ON user_invitations(email);
CREATE INDEX IF NOT EXISTS idx_inv_church ON user_invitations(church_id);
CREATE INDEX IF NOT EXISTS idx_inv_user ON user_invitations(church_id, user_id);

CREATE TABLE IF NOT EXISTS notification_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_by INTEGER NOT NULL,
  gathering_type_id INTEGER,
  rule_name TEXT NOT NULL,
  target_group TEXT NOT NULL CHECK(target_group IN ('regular_attendees', 'potential_regular_visitors')),
  trigger_event TEXT NOT NULL CHECK(trigger_event IN ('attends', 'misses')),
  threshold_count INTEGER NOT NULL,
  timeframe_periods INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER DEFAULT 1,
  is_default INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  rule_id INTEGER,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  notification_type TEXT NOT NULL CHECK(notification_type IN ('attendance_pattern', 'visitor_pattern', 'system')),
  is_read INTEGER DEFAULT 0,
  email_sent INTEGER DEFAULT 0,
  reference_type TEXT CHECK(reference_type IN ('individual', 'visitor', 'family')),
  reference_id INTEGER,
  church_id TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (rule_id) REFERENCES notification_rules(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notif_read ON notifications(is_read);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  table_name TEXT,
  record_id INTEGER,
  old_values TEXT,
  new_values TEXT,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  church_id TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_church ON audit_log(church_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS ai_chat_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  church_id TEXT NOT NULL,
  title TEXT DEFAULT 'New Chat',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_aicc_user_church ON ai_chat_conversations(user_id, church_id);
CREATE INDEX IF NOT EXISTS idx_aicc_church ON ai_chat_conversations(church_id);

CREATE TABLE IF NOT EXISTS ai_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (conversation_id) REFERENCES ai_chat_conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_aicm_conversation ON ai_chat_messages(conversation_id);

CREATE TABLE IF NOT EXISTS kiosk_checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gathering_type_id INTEGER NOT NULL,
  session_date TEXT NOT NULL,
  individual_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('checkin', 'checkout')),
  signer_name TEXT,
  user_id INTEGER,
  church_id TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE,
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_kiosk_gathering_date ON kiosk_checkins(gathering_type_id, session_date);
CREATE INDEX IF NOT EXISTS idx_kiosk_individual ON kiosk_checkins(individual_id);
CREATE INDEX IF NOT EXISTS idx_kiosk_church ON kiosk_checkins(church_id);

${ONBOARDING_PROGRESS_SCHEMA}

CREATE TABLE IF NOT EXISTS visitor_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id TEXT NOT NULL UNIQUE,
  local_visitor_service_limit INTEGER DEFAULT 4,
  traveller_visitor_service_limit INTEGER DEFAULT 2,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  preference_key TEXT NOT NULL,
  preference_value TEXT,
  church_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, preference_key)
);
CREATE INDEX IF NOT EXISTS idx_uprefs_user ON user_preferences(user_id);
CREATE TABLE IF NOT EXISTS absence_dismissals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  individual_id INTEGER NOT NULL,
  gathering_type_id INTEGER NOT NULL,
  dismissed_at_streak INTEGER NOT NULL,
  dismissed_by INTEGER,
  church_id TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (individual_id) REFERENCES individuals(id) ON DELETE CASCADE,
  FOREIGN KEY (gathering_type_id) REFERENCES gathering_types(id) ON DELETE CASCADE,
  FOREIGN KEY (dismissed_by) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE(individual_id, gathering_type_id)
);
CREATE INDEX IF NOT EXISTS idx_absence_dismissals_individual ON absence_dismissals(individual_id, gathering_type_id);
CREATE INDEX IF NOT EXISTS idx_absence_dismissals_church ON absence_dismissals(church_id);

CREATE TABLE IF NOT EXISTS contacts (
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
);
CREATE INDEX IF NOT EXISTS idx_contacts_church ON contacts(church_id);
CREATE INDEX IF NOT EXISTS idx_contacts_active ON contacts(is_active);

CREATE TABLE IF NOT EXISTS family_caregivers (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fc_user ON family_caregivers(family_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fc_contact ON family_caregivers(family_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fc_family ON family_caregivers(family_id);
CREATE INDEX IF NOT EXISTS idx_fc_church ON family_caregivers(church_id);

${ENGAGEMENT_SCHEMA_SQL}
${ENGAGEMENT_LOOKUP_INDEX_SQL}

CREATE TABLE IF NOT EXISTS contact_notifications (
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
);
CREATE INDEX IF NOT EXISTS idx_cn_contact ON contact_notifications(contact_id);
CREATE INDEX IF NOT EXISTS idx_cn_church ON contact_notifications(church_id);
`;

const INDIVIDUALS_UPDATED_AT_TRIGGER = `
CREATE TRIGGER IF NOT EXISTS individuals_updated_at
AFTER UPDATE OF
  id, first_name, last_name, people_type, last_attendance_date, family_id,
  is_child, is_active, is_visitor, created_by, church_id, created_at,
  badge_text, badge_color, badge_icon, planning_center_id, pco_link_declined
ON individuals
BEGIN UPDATE individuals SET updated_at = datetime('now') WHERE id = NEW.id; END;
`;

function simpleUpdatedAtTrigger(name, table) {
  return `CREATE TRIGGER IF NOT EXISTS ${name} AFTER UPDATE ON ${table}
BEGIN UPDATE ${table} SET updated_at = datetime('now') WHERE id = NEW.id; END;`;
}

const UPDATED_AT_TRIGGER_DEFINITIONS = Object.freeze([
  { name: 'users_updated_at', table: 'users', sql: simpleUpdatedAtTrigger('users_updated_at', 'users') },
  { name: 'church_settings_updated_at', table: 'church_settings', sql: simpleUpdatedAtTrigger('church_settings_updated_at', 'church_settings') },
  { name: 'gathering_types_updated_at', table: 'gathering_types', sql: simpleUpdatedAtTrigger('gathering_types_updated_at', 'gathering_types') },
  { name: 'families_updated_at', table: 'families', sql: simpleUpdatedAtTrigger('families_updated_at', 'families') },
  { name: 'individuals_updated_at', table: 'individuals', sql: INDIVIDUALS_UPDATED_AT_TRIGGER },
  { name: 'attendance_sessions_updated_at', table: 'attendance_sessions', sql: simpleUpdatedAtTrigger('attendance_sessions_updated_at', 'attendance_sessions') },
  { name: 'attendance_records_updated_at', table: 'attendance_records', sql: simpleUpdatedAtTrigger('attendance_records_updated_at', 'attendance_records') },
  { name: 'headcount_records_updated_at', table: 'headcount_records', sql: simpleUpdatedAtTrigger('headcount_records_updated_at', 'headcount_records') },
  { name: 'notification_rules_updated_at', table: 'notification_rules', sql: simpleUpdatedAtTrigger('notification_rules_updated_at', 'notification_rules') },
  { name: 'onboarding_progress_updated_at', table: 'onboarding_progress', sql: simpleUpdatedAtTrigger('onboarding_progress_updated_at', 'onboarding_progress') },
  { name: 'visitor_config_updated_at', table: 'visitor_config', sql: simpleUpdatedAtTrigger('visitor_config_updated_at', 'visitor_config') },
  { name: 'user_preferences_updated_at', table: 'user_preferences', sql: simpleUpdatedAtTrigger('user_preferences_updated_at', 'user_preferences') },
  { name: 'contacts_updated_at', table: 'contacts', sql: simpleUpdatedAtTrigger('contacts_updated_at', 'contacts') },
]);

const UPDATED_AT_TRIGGERS = UPDATED_AT_TRIGGER_DEFINITIONS
  .map(({ sql }) => sql)
  .join('\n\n');

module.exports = {
  REGISTRY_SCHEMA,
  CHURCH_SCHEMA,
  ONBOARDING_PROGRESS_SCHEMA,
  PROVIDER_NEUTRAL_SYNC_SCHEMA,
  peopleSyncRunsTableSql,
  UPDATED_AT_TRIGGERS,
  UPDATED_AT_TRIGGER_DEFINITIONS,
  INDIVIDUALS_UPDATED_AT_TRIGGER,
};
