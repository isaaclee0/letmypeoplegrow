// Provider-neutral review-required notifications (Task 15 of the
// provider-neutral people-sync project). Generalizes the established
// dedup-via-stored-marker pattern from server/services/planningCenter/
// reviewNotification.js (PCO-only, kept unmodified — that module's
// reviewNotificationDecision()/buildPcoReviewMessage() are the design
// precedent this file generalizes, not something this file calls) to work
// for any registered provider, and stores its dedup fingerprint on the
// audit trail itself (people_sync_runs.review_notification_fingerprint via
// runRepository) rather than a provider-specific church_settings column —
// per this task's own instruction, this must NOT reuse
// planning_center_last_notified_review or any other provider-specific
// settings column.
//
// Call exactly once per completed orchestrator run that classifies as
// review_required (see orchestrator.js's runUnattended) — never from a
// pure preview (buildReview/previewAuthoritySwitch) and never from an
// interactive applyReviewed (a human already reviewed that plan directly,
// so a follow-up notification would just be noise).
const crypto = require('node:crypto');
const Database = require('../../config/database');

const PROVIDER_LABELS = { planning_center: 'Planning Center', elvanto: 'Elvanto' };
const NOTIFIABLE_ROLES = ['admin', 'coordinator'];

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || provider;
}

// Only ever a small, fixed set of non-negative integer counts (see
// orchestrator.js's `heldCounts` — ambiguousPeople/familyConflicts/
// renameFamily/unmatchedLocalRegulars). Coerced defensively so a stray
// non-numeric value can never produce two different-looking fingerprints
// for what a human would consider the same counts object.
function stableCounts(counts) {
  const safe = {};
  for (const key of Object.keys(counts || {}).sort()) {
    const value = Number(counts[key]);
    safe[key] = Number.isFinite(value) && value > 0 ? value : 0;
  }
  return safe;
}

function hasAnyPending(counts) {
  return Object.values(counts).some((value) => value > 0);
}

// Include identities only for held off-list archives. Other providers and
// review buckets retain their existing count-based notification identity.
function fingerprintFor(provider, counts, heldArchiveIds) {
  const identities = provider === 'planning_center' && heldArchiveIds?.length
    ? { heldArchiveIds: [...new Set(heldArchiveIds)].sort() } : {};
  return crypto.createHash('sha256').update(JSON.stringify({ provider, counts, ...identities })).digest('hex');
}

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// Sanitized by construction: only the provider label and small integer
// counts ever feed into this string, plus a fixed link to Settings. No
// person names, external IDs, or raw provider payloads are ever in scope
// here to leak.
function buildReviewMessage(provider, counts) {
  const label = providerLabel(provider);
  const parts = [];
  if (counts.archive) parts.push(pluralize(counts.archive, 'proposed archive', 'proposed archives'));
  if (counts.ambiguousPeople) parts.push(pluralize(counts.ambiguousPeople, 'person match', 'person matches'));
  if (counts.familyConflicts) parts.push(pluralize(counts.familyConflicts, 'family conflict', 'family conflicts'));
  if (counts.unmatchedLocalRegulars) {
    parts.push(pluralize(counts.unmatchedLocalRegulars, 'unmatched local regular', 'unmatched local regulars'));
  }
  if (counts.renameFamily) parts.push(pluralize(counts.renameFamily, 'family rename', 'family renames'));

  const detail = parts.length > 0 ? `${parts.join(', ')} waiting for review` : 'items waiting for review';
  return `${label} sync has ${detail} in Settings → Integrations.`;
}

// Claim the fingerprint and insert every recipient's notification together.
async function notifyReviewRequired({ churchId, provider, runId, counts, heldArchiveIds }) {
  if (!churchId) throw new Error('notifyReviewRequired requires a churchId');
  if (!provider) throw new Error('notifyReviewRequired requires a provider');

  const safeCounts = stableCounts(counts);
  if (!hasAnyPending(safeCounts)) return { notified: false, adminCount: 0 };
  const fingerprint = fingerprintFor(provider, safeCounts, heldArchiveIds);
  return Database.transactionForChurch(churchId, async conn => {
    const [latest] = await conn.query(
      `SELECT review_notification_fingerprint FROM people_sync_runs
        WHERE church_id = ? AND provider = ? AND (review_notification_fingerprint IS NOT NULL
          OR (? = 1 AND trigger = 'scheduled' AND status = 'applied'))
        ORDER BY id DESC LIMIT 1`, [churchId, provider, provider === 'planning_center' && heldArchiveIds?.length ? 1 : 0]);
    if (runId) {
      const [run] = await conn.query(
        'SELECT review_notification_fingerprint FROM people_sync_runs WHERE church_id = ? AND provider = ? AND id = ?',
        [churchId, provider, runId]);
      if (!run) throw new Error('Run is not available for this church and provider');
      if (run.review_notification_fingerprint === fingerprint) return { notified: false, adminCount: 0 };
      await conn.query(
        'UPDATE people_sync_runs SET review_notification_fingerprint = ? WHERE church_id = ? AND provider = ? AND id = ?',
        [fingerprint, churchId, provider, runId]);
    }
    if (latest?.review_notification_fingerprint === fingerprint) return { notified: false, adminCount: 0 };

    const admins = await conn.query(
      `SELECT id FROM users WHERE role IN (${NOTIFIABLE_ROLES.map(() => '?').join(',')}) AND is_active = 1 AND church_id = ?`,
      [...NOTIFIABLE_ROLES, churchId]);
    const message = buildReviewMessage(provider, safeCounts);
    const title = `${providerLabel(provider)} sync needs your review`;
    for (const admin of admins) {
      await conn.query(
        `INSERT INTO notifications (user_id, title, message, notification_type, church_id)
         VALUES (?, ?, ?, 'system', ?)`, [admin.id, title, message, churchId]);
    }
    return { notified: true, adminCount: admins.length };
  });
}

module.exports = { notifyReviewRequired, buildReviewMessage };
