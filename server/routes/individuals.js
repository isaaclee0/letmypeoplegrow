const express = require('express');
const Database = require('../config/database');
const { verifyToken, requireRole, auditLog } = require('../middleware/auth');
const { ensureChurchIsolation } = require('../middleware/churchIsolation');
const { requireIsVisitorColumn } = require('../utils/databaseSchema');
const { processApiResponse } = require('../utils/caseConverter');
const {
  getAuthority,
  getPeopleSyncPolicy,
  getManagedLinks,
  getManagedFamilyIds,
  isPersonLocked,
  lockedResponse,
} = require('../services/peopleSync/authority');
const { listPersonLinks } = require('../services/peopleSync/linkRepository');
const { getMedicalNotesVisibility } = require('../services/planningCenter/medicalNotesPolicy');
const { mergeIndividualReferencesWithConnection } = require('../services/mergeIndividuals');

const regularGuard = require('../services/peopleSync/regularGuard');

const router = express.Router();
router.use(verifyToken);
router.use(ensureChurchIsolation);

const PEOPLE_SYNC_PROVIDERS = ['planning_center', 'elvanto'];

async function addPeopleAuthorityMetadata(churchId, individuals) {
  const [{ active }, providerLinks] = await Promise.all([
    getAuthority(churchId),
    Promise.all(PEOPLE_SYNC_PROVIDERS.map((provider) => listPersonLinks(churchId, provider))),
  ]);
  const linksByIndividual = new Map();
  for (const link of providerLinks.flat()) {
    if (!linksByIndividual.has(link.individualId)) linksByIndividual.set(link.individualId, {});
    linksByIndividual.get(link.individualId)[link.provider] = link.externalPersonId;
  }
  return individuals.map((individual) => {
    const id = Number(individual.id);
    const externalLinks = { ...(linksByIndividual.get(id) || {}) };
    const legacyPlanningCenterId = individual.planning_center_id || individual.planningCenterId;
    if (!externalLinks.planning_center && legacyPlanningCenterId) {
      externalLinks.planning_center = legacyPlanningCenterId;
    }
    return {
      ...individual,
      ...(active === 'planning_center' && individual.peopleType === null ? { peopleType: 'regular' } : {}),
      externalLinks,
      managedBy: active !== 'none' && externalLinks[active] ? active : null,
    };
  });
}

async function getPersonAuthorityLock(churchId, individualIds) {
  const [{ active }, { peopleEditingLocked }] = await Promise.all([
    getAuthority(churchId), getPeopleSyncPolicy(churchId),
  ]);
  const links = await getManagedLinks(churchId, individualIds);
  return {
    active,
    isLocked: (id) => peopleEditingLocked && isPersonLocked(active, links.get(Number(id))),
  };
}

async function getFamilyMembershipAuthorityLock(churchId, familyIds, active) {
  const ids = [...new Set((familyIds || []).map(Number).filter(Number.isInteger))];
  const lockedFamilyIds = await getManagedFamilyIds(churchId, ids, active);
  return (familyId) => lockedFamilyIds.has(Number(familyId));
}

function restoreProviderLinkKeys(people) {
  for (const person of people) {
    if (person.externalLinks?.planningCenter) {
      person.externalLinks.planning_center = person.externalLinks.planningCenter;
      delete person.externalLinks.planningCenter;
    }
  }
  return people;
}

function normalizeFamilyId(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : value;
}

function hasManagedPersonChanges(current, submitted) {
  if (Object.hasOwn(submitted, 'firstName') && submitted.firstName !== current.first_name) return true;
  if (Object.hasOwn(submitted, 'lastName') && submitted.lastName !== current.last_name) return true;
  if (Object.hasOwn(submitted, 'familyId') &&
      normalizeFamilyId(submitted.familyId) !== normalizeFamilyId(current.family_id)) return true;
  if (Object.hasOwn(submitted, 'peopleType') && submitted.peopleType !== current.people_type) return true;
  if (Object.hasOwn(submitted, 'isChild') && Boolean(submitted.isChild) !== Boolean(current.is_child)) return true;
  return false;
}

// GROUP_CONCAT(DISTINCT gt.id) and GROUP_CONCAT(DISTINCT gt.name) as separate
// columns can desync: SQLite dedupes each independently, so two gatherings
// sharing a name collapse the names list to fewer entries than the ids list,
// shifting every pairing after that point. Concatenating "id<unit-sep>name"
// as a single expression (queried as `gt.id || char(31) || gt.name`) keeps
// each pair atomic regardless of duplicate names; char(31) (unit separator)
// is used instead of ':' so a name containing a colon can't confuse the split.
const parseGatheringPairs = (pairsStr) => {
  if (!pairsStr) return [];
  return pairsStr.split(',').map((pair) => {
    const sepIndex = pair.indexOf('\x1f');
    return { id: Number(pair.slice(0, sepIndex)), name: pair.slice(sepIndex + 1) };
  });
};

const EVENT_INSIGHT_TYPES = new Set(['primary_decline', 're_engagement']);
const DELIVERY_STATE_RANK = Object.freeze({ cancelled: 0, pending: 1, delivered: 2 });
const WORKFLOW_STATE_RANK = Object.freeze({ open: 0, snoozed: 1, dismissed: 2, resolved: 3 });

function eventDedupeKey(event) {
  return [event.toTier, event.effectiveWeekEnd, event.rulesVersion].join(':');
}

function tierTransitionDedupeKey(transition) {
  return [
    transition.axis,
    transition.fromTier,
    transition.toTier,
    transition.confirmedWeekEnd,
    transition.rulesVersion,
  ].join(':');
}

function laterTimestamp(left, right) {
  if (!left) return right || null;
  if (!right) return left;
  return left >= right ? left : right;
}

function earlierTimestamp(left, right) {
  if (!left) return right || null;
  if (!right) return left;
  return left <= right ? left : right;
}

function crossChurchTierReferenceError() {
  return Object.assign(
    new Error('Tier state or transition history carries a different church ID.'),
    { statusCode: 409, code: 'CROSS_CHURCH_TIER_REFERENCE' },
  );
}

function deduplicationRequestError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

function normalizeDeduplicationParticipants(keepId, deleteIds) {
  const normalizeId = (value) => {
    if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') {
      return null;
    }
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
  };
  const survivorId = normalizeId(keepId);
  if (survivorId === null || !Array.isArray(deleteIds) || deleteIds.length === 0) {
    throw deduplicationRequestError(
      400,
      'INVALID_DEDUPLICATION_PARTICIPANTS',
      'A survivor and at least one source individual are required.',
    );
  }
  const sourceIds = deleteIds.map(normalizeId);
  if (sourceIds.some((id) => id === null)
      || new Set(sourceIds).size !== sourceIds.length
      || sourceIds.includes(survivorId)) {
    throw deduplicationRequestError(
      400,
      'INVALID_DEDUPLICATION_PARTICIPANTS',
      'Deduplication participants must be distinct positive integer IDs.',
    );
  }
  return { keepId: survivorId, deleteIds: sourceIds, involvedIds: [survivorId, ...sourceIds] };
}

async function assertDeduplicationParticipantsExist(conn, churchId, involvedIds) {
  const rows = await conn.query(
    `SELECT id FROM individuals WHERE church_id = ? AND id IN (?)`,
    [churchId, involvedIds],
  );
  if (rows.length !== involvedIds.length) {
    throw deduplicationRequestError(
      404,
      'DEDUPLICATION_PARTICIPANT_NOT_FOUND',
      'One or more deduplication participants were not found.',
    );
  }
}

async function assertNoCrossChurchTierReferences(conn, churchId, individualIds) {
  const ids = [...new Set(individualIds.map(Number).filter(Number.isInteger))];
  if (ids.length === 0) return;
  // This integrity guard intentionally searches for rows outside churchId because
  // the legacy foreign key references individuals(id) without church_id.
  const [result] = await conn.query(
    `SELECT EXISTS(
       SELECT 1 FROM engagement_tier_state
       WHERE individual_id IN (?) AND church_id <> ?
     ) OR EXISTS(
       SELECT 1 FROM engagement_tier_transitions
       WHERE individual_id IN (?) AND church_id <> ?
     ) AS hasForeignTierReferences`,
    [ids, churchId, ids, churchId],
  );
  if (Number(result.hasForeignTierReferences) === 1) {
    throw crossChurchTierReferenceError();
  }
}

async function mergeEventDeliveries(conn, churchId, duplicateEventId, canonicalEventId) {
  const deliveries = await conn.query(
    `SELECT id, recipient_type AS recipientType, recipient_id AS recipientId,
            family_caregiver_id AS familyCaregiverId, state, attempts,
            last_attempt_at AS lastAttemptAt, last_error AS lastError,
            cancellation_reason AS cancellationReason, delivered_at AS deliveredAt,
            created_at AS createdAt, updated_at AS updatedAt
     FROM engagement_decline_deliveries
     WHERE church_id = ? AND event_id = ? ORDER BY id`,
    [churchId, duplicateEventId],
  );
  for (const delivery of deliveries) {
    const [existing] = await conn.query(
      `SELECT id, family_caregiver_id AS familyCaregiverId, state, attempts,
              last_attempt_at AS lastAttemptAt, last_error AS lastError,
              cancellation_reason AS cancellationReason, delivered_at AS deliveredAt,
              created_at AS createdAt, updated_at AS updatedAt
       FROM engagement_decline_deliveries
       WHERE church_id = ? AND event_id = ?
         AND recipient_type = ? AND recipient_id = ? LIMIT 1`,
      [churchId, canonicalEventId, delivery.recipientType, delivery.recipientId],
    );
    if (!existing) {
      await conn.query(
        `UPDATE engagement_decline_deliveries
         SET event_id = ?, updated_at = datetime('now')
         WHERE church_id = ? AND id = ?`,
        [canonicalEventId, churchId, delivery.id],
      );
      continue;
    }
    const state = DELIVERY_STATE_RANK[delivery.state] > DELIVERY_STATE_RANK[existing.state]
      ? delivery.state : existing.state;
    const latestIsDuplicate = laterTimestamp(existing.lastAttemptAt, delivery.lastAttemptAt)
      === delivery.lastAttemptAt;
    await conn.query(
      `UPDATE engagement_decline_deliveries
       SET family_caregiver_id = ?, state = ?, attempts = ?,
           last_attempt_at = ?, last_error = ?, cancellation_reason = ?,
           delivered_at = ?, created_at = ?, updated_at = ?
       WHERE church_id = ? AND id = ?`,
      [
        existing.familyCaregiverId ?? delivery.familyCaregiverId,
        state,
        Number(existing.attempts) + Number(delivery.attempts),
        laterTimestamp(existing.lastAttemptAt, delivery.lastAttemptAt),
        latestIsDuplicate ? delivery.lastError : existing.lastError,
        state === 'cancelled'
          ? (existing.cancellationReason || delivery.cancellationReason)
          : null,
        earlierTimestamp(existing.deliveredAt, delivery.deliveredAt),
        earlierTimestamp(existing.createdAt, delivery.createdAt),
        laterTimestamp(existing.updatedAt, delivery.updatedAt),
        churchId,
        existing.id,
      ],
    );
    await conn.query(
      `DELETE FROM engagement_decline_deliveries WHERE church_id = ? AND id = ?`,
      [churchId, delivery.id],
    );
  }
}

async function rehomePastoralStates(conn, churchId, keepId, deleteIds, eventMappings) {
  const mappedEventIds = [...eventMappings.keys()];
  const rows = await conn.query(
    `SELECT id, insight_type AS insightType, subject_id AS subjectId,
            episode_key AS episodeKey, decline_event_id AS declineEventId,
            workflow_state AS workflowState, snoozed_until AS snoozedUntil,
            acted_by AS actedBy, resolved_at AS resolvedAt,
            created_at AS createdAt, updated_at AS updatedAt
     FROM pastoral_insight_states
     WHERE church_id = ?
       AND (subject_id IN (?)
         ${mappedEventIds.length > 0 ? 'OR decline_event_id IN (?)' : ''})
     ORDER BY id`,
    mappedEventIds.length > 0
      ? [churchId, deleteIds, mappedEventIds]
      : [churchId, deleteIds],
  );
  const deletedSubjects = new Set(deleteIds.map(Number));
  for (const row of rows) {
    const targetSubjectId = deletedSubjects.has(Number(row.subjectId)) ? keepId : row.subjectId;
    const targetEventId = row.declineEventId == null
      ? null
      : (eventMappings.get(Number(row.declineEventId)) || row.declineEventId);
    const targetEpisodeKey = targetEventId != null && EVENT_INSIGHT_TYPES.has(row.insightType)
      ? `${row.insightType}:event:${targetEventId}`
      : row.episodeKey;
    const [existing] = await conn.query(
      `SELECT id, decline_event_id AS declineEventId,
              workflow_state AS workflowState, snoozed_until AS snoozedUntil,
              acted_by AS actedBy, resolved_at AS resolvedAt,
              created_at AS createdAt, updated_at AS updatedAt
       FROM pastoral_insight_states
       WHERE church_id = ? AND insight_type = ? AND subject_id = ?
         AND episode_key = ? AND id <> ? LIMIT 1`,
      [churchId, row.insightType, targetSubjectId, targetEpisodeKey, row.id],
    );
    if (!existing) {
      await conn.query(
        `UPDATE pastoral_insight_states
         SET subject_id = ?, episode_key = ?, decline_event_id = ?, updated_at = datetime('now')
         WHERE church_id = ? AND id = ?`,
        [targetSubjectId, targetEpisodeKey, targetEventId, churchId, row.id],
      );
      continue;
    }
    const chooseRow = WORKFLOW_STATE_RANK[row.workflowState]
      > WORKFLOW_STATE_RANK[existing.workflowState];
    const workflowState = chooseRow ? row.workflowState : existing.workflowState;
    const chosen = chooseRow ? row : existing;
    await conn.query(
      `UPDATE pastoral_insight_states
       SET decline_event_id = ?, workflow_state = ?, snoozed_until = ?,
           acted_by = ?, resolved_at = ?, created_at = ?, updated_at = ?
       WHERE church_id = ? AND id = ?`,
      [
        targetEventId ?? existing.declineEventId,
        workflowState,
        workflowState === 'snoozed' ? chosen.snoozedUntil : null,
        chosen.actedBy ?? existing.actedBy ?? row.actedBy,
        workflowState === 'resolved' ? (existing.resolvedAt || row.resolvedAt) : null,
        earlierTimestamp(existing.createdAt, row.createdAt),
        laterTimestamp(existing.updatedAt, row.updatedAt),
        churchId,
        existing.id,
      ],
    );
    await conn.query(
      `DELETE FROM pastoral_insight_states WHERE church_id = ? AND id = ?`,
      [churchId, row.id],
    );
  }
}

async function rehomeTierTransitions(conn, churchId, keepId, deleteIds, eventMappings) {
  const transitions = await conn.query(
    `SELECT id, individual_id AS individualId, axis,
            from_tier AS fromTier, to_tier AS toTier,
            candidate_started_week_end AS candidateStartedWeekEnd,
            confirmed_week_end AS confirmedWeekEnd, rules_version AS rulesVersion,
            long_term_attended AS longTermAttended,
            long_term_opportunities AS longTermOpportunities,
            long_term_rate AS longTermRate,
            confirmation_attended AS confirmationAttended,
            confirmation_opportunities AS confirmationOpportunities,
            confirmation_rate AS confirmationRate,
            pastoral_processed_at AS pastoralProcessedAt,
            decline_event_id AS declineEventId, created_at AS createdAt
     FROM engagement_tier_transitions
     WHERE church_id = ? AND individual_id IN (?)
     ORDER BY id`,
    [churchId, [keepId, ...deleteIds]],
  );
  const mappedDeclineEventId = (transition) => transition.declineEventId == null
    ? null
    : (eventMappings.get(Number(transition.declineEventId)) || transition.declineEventId);
  const canonicalByKey = new Map();

  for (const transition of transitions.filter(
    (row) => Number(row.individualId) === Number(keepId),
  )) {
    const declineEventId = mappedDeclineEventId(transition);
    if (declineEventId !== transition.declineEventId) {
      await conn.query(
        `UPDATE engagement_tier_transitions SET decline_event_id = ?
         WHERE church_id = ? AND id = ?`,
        [declineEventId, churchId, transition.id],
      );
      transition.declineEventId = declineEventId;
    }
    canonicalByKey.set(tierTransitionDedupeKey(transition), transition);
  }

  for (const transition of transitions.filter(
    (row) => Number(row.individualId) !== Number(keepId),
  )) {
    transition.declineEventId = mappedDeclineEventId(transition);
    const key = tierTransitionDedupeKey(transition);
    const canonical = canonicalByKey.get(key);
    if (!canonical) {
      await conn.query(
        `UPDATE engagement_tier_transitions
         SET individual_id = ?, decline_event_id = ?
         WHERE church_id = ? AND id = ?`,
        [keepId, transition.declineEventId, churchId, transition.id],
      );
      canonicalByKey.set(key, { ...transition, individualId: keepId });
      continue;
    }

    const adoptLinkedEvidence = canonical.declineEventId == null
      && transition.declineEventId != null;
    const evidence = adoptLinkedEvidence ? transition : canonical;
    const declineEventId = canonical.declineEventId ?? transition.declineEventId;
    const pastoralProcessedAt = laterTimestamp(
      canonical.pastoralProcessedAt,
      transition.pastoralProcessedAt,
    );
    const createdAt = earlierTimestamp(canonical.createdAt, transition.createdAt);
    await conn.query(
      `UPDATE engagement_tier_transitions
       SET candidate_started_week_end = ?,
           long_term_attended = ?, long_term_opportunities = ?, long_term_rate = ?,
           confirmation_attended = ?, confirmation_opportunities = ?, confirmation_rate = ?,
           pastoral_processed_at = ?, decline_event_id = ?, created_at = ?
       WHERE church_id = ? AND id = ?`,
      [
        evidence.candidateStartedWeekEnd,
        evidence.longTermAttended,
        evidence.longTermOpportunities,
        evidence.longTermRate,
        evidence.confirmationAttended,
        evidence.confirmationOpportunities,
        evidence.confirmationRate,
        pastoralProcessedAt,
        declineEventId,
        createdAt,
        churchId,
        canonical.id,
      ],
    );
    Object.assign(canonical, {
      candidateStartedWeekEnd: evidence.candidateStartedWeekEnd,
      longTermAttended: evidence.longTermAttended,
      longTermOpportunities: evidence.longTermOpportunities,
      longTermRate: evidence.longTermRate,
      confirmationAttended: evidence.confirmationAttended,
      confirmationOpportunities: evidence.confirmationOpportunities,
      confirmationRate: evidence.confirmationRate,
      pastoralProcessedAt,
      declineEventId,
      createdAt,
    });
    await conn.query(
      `DELETE FROM engagement_tier_transitions WHERE church_id = ? AND id = ?`,
      [churchId, transition.id],
    );
  }
}

async function rehomeEngagementHistoryWithConnection(conn, {
  churchId,
  keepId,
  deleteIds,
}) {
  const events = await conn.query(
    `SELECT id, individual_id AS individualId, to_tier AS toTier,
            effective_week_end AS effectiveWeekEnd, rules_version AS rulesVersion,
            family_at_detection_id AS familyAtDetectionId,
            detected_at AS detectedAt, recovered_at AS recoveredAt,
            primary_attended_at_detection AS primaryAttended,
            primary_opportunities_at_detection AS primaryOpportunities,
            primary_rate_at_detection AS primaryRate,
            confirmation_attended_at_detection AS confirmationAttended,
            confirmation_opportunities_at_detection AS confirmationOpportunities,
            confirmation_rate_at_detection AS confirmationRate
     FROM engagement_decline_events
     WHERE church_id = ? AND individual_id IN (?) ORDER BY id`,
    [churchId, [keepId, ...deleteIds]],
  );
  const canonicalByKey = new Map();
  for (const event of events.filter((row) => Number(row.individualId) === Number(keepId))) {
    canonicalByKey.set(eventDedupeKey(event), event);
  }
  const eventMappings = new Map();
  for (const event of events.filter((row) => Number(row.individualId) !== Number(keepId))) {
    const key = eventDedupeKey(event);
    const canonical = canonicalByKey.get(key);
    if (canonical) {
      eventMappings.set(Number(event.id), Number(canonical.id));
      canonical.familyAtDetectionId ??= event.familyAtDetectionId;
      canonical.detectedAt = earlierTimestamp(canonical.detectedAt, event.detectedAt);
      canonical.recoveredAt = earlierTimestamp(canonical.recoveredAt, event.recoveredAt);
      const canonicalHasEvidence = canonical.primaryAttended != null
        && canonical.primaryOpportunities != null
        && canonical.primaryRate != null;
      const duplicateHasEvidence = event.primaryAttended != null
        && event.primaryOpportunities != null
        && event.primaryRate != null;
      if (!canonicalHasEvidence && duplicateHasEvidence) {
        canonical.primaryAttended = event.primaryAttended;
        canonical.primaryOpportunities = event.primaryOpportunities;
        canonical.primaryRate = event.primaryRate;
      }
      const canonicalHasConfirmationEvidence = canonical.confirmationAttended != null
        && canonical.confirmationOpportunities != null
        && canonical.confirmationRate != null;
      const duplicateHasConfirmationEvidence = event.confirmationAttended != null
        && event.confirmationOpportunities != null
        && event.confirmationRate != null;
      if (!canonicalHasConfirmationEvidence && duplicateHasConfirmationEvidence) {
        canonical.confirmationAttended = event.confirmationAttended;
        canonical.confirmationOpportunities = event.confirmationOpportunities;
        canonical.confirmationRate = event.confirmationRate;
      }
      await conn.query(
        `UPDATE engagement_decline_events
         SET family_at_detection_id = ?, detected_at = ?, recovered_at = ?,
             primary_attended_at_detection = ?,
             primary_opportunities_at_detection = ?,
             primary_rate_at_detection = ?,
             confirmation_attended_at_detection = ?,
             confirmation_opportunities_at_detection = ?,
             confirmation_rate_at_detection = ?
         WHERE church_id = ? AND id = ?`,
        [
          canonical.familyAtDetectionId,
          canonical.detectedAt,
          canonical.recoveredAt,
          canonical.primaryAttended,
          canonical.primaryOpportunities,
          canonical.primaryRate,
          canonical.confirmationAttended,
          canonical.confirmationOpportunities,
          canonical.confirmationRate,
          churchId,
          canonical.id,
        ],
      );
      await mergeEventDeliveries(conn, churchId, event.id, canonical.id);
    } else {
      await conn.query(
        `UPDATE engagement_decline_events SET individual_id = ?
         WHERE church_id = ? AND id = ?`,
        [keepId, churchId, event.id],
      );
      canonicalByKey.set(key, { ...event, individualId: keepId });
    }
  }
  await rehomePastoralStates(conn, churchId, keepId, deleteIds, eventMappings);
  await rehomeTierTransitions(conn, churchId, keepId, deleteIds, eventMappings);
  for (const duplicateEventId of eventMappings.keys()) {
    await conn.query(
      `DELETE FROM engagement_decline_events WHERE church_id = ? AND id = ?`,
      [churchId, duplicateEventId],
    );
  }
  await conn.query(
    `DELETE FROM engagement_tier_state
     WHERE church_id = ? AND individual_id IN (?)`,
    [churchId, deleteIds],
  );
  await conn.query(
    `DELETE FROM engagement_evaluation_state
     WHERE church_id = ? AND individual_id IN (?)`,
    [churchId, [keepId, ...deleteIds]],
  );
}

// Get potential duplicates based on name matching
router.get('/duplicates', requireRole(['admin']), async (req, res) => {
  try {
    const individuals = await Database.query(`
      SELECT 
        i.id,
        i.first_name,
        i.last_name,
        i.family_id,
        f.family_name,
        i.is_active,
        i.planning_center_id,
        i.created_at,
        GROUP_CONCAT(DISTINCT gt.id || char(31) || gt.name) as gathering_pairs,
        COUNT(*) OVER (PARTITION BY LOWER(i.first_name), LOWER(i.last_name)) as name_count
      FROM individuals i
      LEFT JOIN families f ON i.family_id = f.id
      LEFT JOIN gathering_lists gl ON i.id = gl.individual_id
      LEFT JOIN gathering_types gt ON gl.gathering_type_id = gt.id
      WHERE i.is_active = 1 AND i.church_id = ?
      GROUP BY i.id, i.first_name, i.last_name
      HAVING name_count > 1
      ORDER BY LOWER(i.last_name), LOWER(i.first_name), i.created_at
    `, [req.user.church_id]);

    // Convert BigInt values to regular numbers and process gathering assignments
    const processedIndividuals = await addPeopleAuthorityMetadata(req.user.church_id, individuals.map(individual => ({
      id: Number(individual.id),
      firstName: individual.first_name,
      lastName: individual.last_name,
      familyId: individual.family_id ? Number(individual.family_id) : null,
      familyName: individual.family_name,
      isActive: Boolean(individual.is_active),
      planningCenterId: individual.planning_center_id,
      createdAt: individual.created_at,
      gatheringAssignments: parseGatheringPairs(individual.gathering_pairs),
      nameCount: Number(individual.name_count)
    })));
    
    // Group by name for easier review
    const duplicateGroups = [];
    const nameMap = new Map();
    processedIndividuals.forEach(person => {
      const key = `${person.firstName.toLowerCase()} ${person.lastName.toLowerCase()}`;
      if (!nameMap.has(key)) {
        nameMap.set(key, []);
      }
      nameMap.get(key).push(person);
    });
    
    for (const [name, group] of nameMap.entries()) {
      if (group.length > 1) {
        duplicateGroups.push({
          name: name,
          count: group.length,
          entries: group
        });
      }
    }
    
    res.json({ duplicateGroups });
  } catch (error) {
    console.error('Get duplicates error:', error);
    res.status(500).json({ error: 'Failed to retrieve duplicates.' });
  }
});

// Deduplicate individuals (Admin only)
router.post('/deduplicate', requireRole(['admin']), auditLog('DEDUPLICATE_INDIVIDUALS'), async (req, res) => {
  try {
    const { mergeAssignments } = req.body;
    const participants = normalizeDeduplicationParticipants(req.body.keepId, req.body.deleteIds);
    const { keepId, deleteIds, involvedIds } = participants;

    // A deliberate admin duplicate correction may retain one compatible provider
    // identity. Normal editing/archiving locks still apply to the retained person.
    await Database.transaction(async (conn) => {
      await assertDeduplicationParticipantsExist(conn, req.user.church_id, involvedIds);
      await assertNoCrossChurchTierReferences(
        conn,
        req.user.church_id,
        involvedIds,
      );
      await mergeIndividualReferencesWithConnection(conn, {
        churchId: req.user.church_id,
        keepId,
        deleteIds,
        mergeAssignments: Boolean(mergeAssignments),
      });
      await rehomeEngagementHistoryWithConnection(conn, {
        churchId: req.user.church_id,
        keepId,
        deleteIds,
      });
      // All historical references and compatible links now belong to the survivor.
      await conn.query(`
        DELETE FROM individuals WHERE id IN (?) AND church_id = ?
      `, [deleteIds, req.user.church_id]);
    });
    
    res.json({ message: 'Deduplication successful', keptId: keepId, deletedIds: deleteIds });
  } catch (error) {
    if (error && Number(error.statusCode) >= 400 && Number(error.statusCode) < 500) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('Deduplicate individuals error:', error);
    res.status(500).json({ error: 'Failed to deduplicate individuals.' });
  }
});

// Get all individuals with their family and gathering assignments
router.get('/', async (req, res) => {
  try {
    const medicalVisibility = await getMedicalNotesVisibility(req.user.church_id, req.user.role);
    const relevantGatherings = new Set(medicalVisibility.gatheringTypeIds);
    const canSeeBackgroundCheckStatus = ['admin', 'coordinator'].includes(req.user.role);
    const backgroundCheckSelect = canSeeBackgroundCheckStatus ? 'i.pco_background_check_cleared,' : '';
    const medicalNotesSelect = medicalVisibility.authorized && medicalVisibility.indicator
      ? 'i.pco_has_medical_notes,' : '';

    const individuals = await Database.query(`
      SELECT
        i.id,
        i.first_name,
        i.last_name,
        i.people_type,
        i.is_child,
        i.badge_text,
        i.badge_color,
        i.badge_icon,
        i.family_id,
        f.family_name,
        i.is_active,
        i.created_at,
        i.planning_center_id,
        ${backgroundCheckSelect}
        ${medicalNotesSelect}
        GROUP_CONCAT(DISTINCT gt.id || char(31) || gt.name) as gathering_pairs
      FROM individuals i
      LEFT JOIN families f ON i.family_id = f.id
      LEFT JOIN gathering_lists gl ON i.id = gl.individual_id
      LEFT JOIN gathering_types gt ON gl.gathering_type_id = gt.id
      WHERE i.is_active = 1 AND i.church_id = ?
      GROUP BY i.id
      ORDER BY i.last_name, i.first_name
    `, [req.user.church_id]);

    // Process gathering assignments and use systematic conversion utility
    const processedIndividuals = await addPeopleAuthorityMetadata(req.user.church_id, individuals.map(({ pco_has_medical_notes, ...individual }) => {
      const gatheringAssignments = parseGatheringPairs(individual.gathering_pairs);
      const medicalEligible = medicalVisibility.authorized && medicalVisibility.indicator
        && Boolean(individual.planning_center_id)
        && gatheringAssignments.some(({ id }) => relevantGatherings.has(id));
      return ({
      ...individual,
      isActive: Boolean(individual.is_active),
      isChild: Boolean(individual.is_child),
      peopleType: individual.people_type,
      ...(canSeeBackgroundCheckStatus ? {
        pcoBackgroundCheckCleared: individual.pco_background_check_cleared === null
          ? null
          : Boolean(individual.pco_background_check_cleared)
      } : {}),
      ...(medicalEligible ? { hasMedicalNotes: Boolean(pco_has_medical_notes) } : {}),
      gatheringAssignments
    }); }));

    const responseData = processApiResponse({ people: processedIndividuals });
    if (medicalVisibility.authorized && medicalVisibility.indicator) {
      responseData.medicalNotesIndicator = medicalVisibility.indicator;
    }
    restoreProviderLinkKeys(responseData.people);
    res.json(responseData);
  } catch (error) {
    console.error('Get individuals error:', error);
    res.status(500).json({ error: 'Failed to retrieve individuals.' });
  }
});

// Get archived (inactive) individuals
router.get('/archived', async (req, res) => {
  try {
    const individuals = await Database.query(`
      SELECT
        i.id,
        i.first_name,
        i.last_name,
        i.people_type,
        i.is_child,
        i.badge_text,
        i.badge_color,
        i.badge_icon,
        i.family_id,
        f.family_name,
        i.is_active,
        i.created_at,
        i.planning_center_id,
        GROUP_CONCAT(DISTINCT gt.id || char(31) || gt.name) as gathering_pairs
      FROM individuals i
      LEFT JOIN families f ON i.family_id = f.id
      LEFT JOIN gathering_lists gl ON i.id = gl.individual_id
      LEFT JOIN gathering_types gt ON gl.gathering_type_id = gt.id
      WHERE i.is_active = 0 AND i.church_id = ?
      GROUP BY i.id
      ORDER BY i.last_name, i.first_name
    `, [req.user.church_id]);

    const processedIndividuals = await addPeopleAuthorityMetadata(req.user.church_id, individuals.map(individual => ({
      ...individual,
      isActive: Boolean(individual.is_active),
      isChild: Boolean(individual.is_child),
      peopleType: individual.people_type,
      gatheringAssignments: parseGatheringPairs(individual.gathering_pairs)
    })));

    const responseData = processApiResponse({ people: processedIndividuals });
    restoreProviderLinkKeys(responseData.people);
    res.json(responseData);
  } catch (error) {
    console.error('Get archived individuals error:', error);
    res.status(500).json({ error: 'Failed to retrieve archived individuals.' });
  }
});

// Create individual (Admin/Coordinator)
router.post('/', requireRole(['admin', 'coordinator']), auditLog('CREATE_INDIVIDUAL'), async (req, res) => {
  try {
    const { firstName, lastName, familyId, isChild, peopleType } = req.body;
    const newPeopleType = ['regular', 'local_visitor', 'traveller_visitor'].includes(peopleType)
      ? peopleType
      : 'regular';

    const [{ active }, { peopleEditingLocked }] = await Promise.all([
      getAuthority(req.user.church_id), getPeopleSyncPolicy(req.user.church_id),
    ]);
    if (newPeopleType === 'regular') {
      const blocked = regularGuard.evaluate({ active, operation: 'create-regular' });
      if (blocked) return res.status(blocked.status).json(blocked.body);
    }
    if (active !== 'none' && active !== 'planning_center' && peopleEditingLocked) {
      return res.status(403).json(lockedResponse(active, 'create'));
    }

    if (active === 'planning_center' && peopleEditingLocked && familyId) {
      const isFamilyLocked = await getFamilyMembershipAuthorityLock(req.user.church_id, [familyId], active);
      if (isFamilyLocked(familyId)) return res.status(403).json(lockedResponse(active, 'move-family-member'));
    }

    const result = await Database.query(`
      INSERT INTO individuals (first_name, last_name, family_id, is_child, people_type, created_by, church_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [firstName, lastName, familyId || null, isChild ? true : false, newPeopleType, req.user.id, req.user.church_id]);

    res.status(201).json({ 
      message: 'Individual created successfully',
      id: Number(result.insertId)
    });
  } catch (error) {
    console.error('Create individual error:', error);
    res.status(500).json({ error: 'Failed to create individual.' });
  }
});

// Helper function to sync family_type when all members have the same people_type
async function syncFamilyTypeIfUnified(familyId, churchId) {
  if (!familyId) return;
  
  try {
    const { active } = await getAuthority(churchId);
    const isFamilyLocked = await getFamilyMembershipAuthorityLock(churchId, [familyId], active);
    if (isFamilyLocked(familyId)) return;

    // Get all active family members' people_type
    const familyMembers = await Database.query(
      'SELECT DISTINCT people_type FROM individuals WHERE family_id = ? AND is_active = 1 AND church_id = ?',
      [familyId, churchId]
    );

    // If all family members have the same type, update family_type to match
    if (familyMembers.length === 1 && familyMembers[0].people_type) {
      await Database.query(
        `UPDATE families SET family_type = ?, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
        [familyMembers[0].people_type, familyId, churchId]
      );
    }
  } catch (error) {
    console.error('Error syncing family type:', error);
    // Don't throw - this is a sync operation, shouldn't fail the main update
  }
}

// Update individual (Admin/Coordinator)
router.put('/:id', requireRole(['admin', 'coordinator']), auditLog('UPDATE_INDIVIDUAL'), async (req, res) => {
  try {
    const { id } = req.params;
    const { firstName, lastName, familyId, peopleType, isChild, badgeText, badgeColor, badgeIcon } = req.body;

    console.log(`Updating individual ${id} with:`, { firstName, lastName, familyId, peopleType, isChild, badgeText, badgeColor, badgeIcon });

    const currentIndividual = await Database.query(
      `SELECT first_name, last_name, family_id, people_type, is_child
         FROM individuals WHERE id = ? AND church_id = ?`,
      [id, req.user.church_id]
    );

    if (currentIndividual.length === 0) {
      return res.status(404).json({ error: 'Individual not found' });
    }

    const oldFamilyId = currentIndividual[0].family_id;
    const newFamilyId = familyId !== undefined ? familyId : oldFamilyId;
    const familyChanged = Object.hasOwn(req.body, 'familyId') &&
      normalizeFamilyId(familyId) !== normalizeFamilyId(oldFamilyId);

    const lock = await getPersonAuthorityLock(req.user.church_id, [Number(id)]);
    if (lock.active === 'planning_center' && currentIndividual[0].people_type === null) {
      currentIndividual[0].people_type = 'regular';
    }
    if (lock.isLocked(id) && hasManagedPersonChanges(currentIndividual[0], req.body)) {
      return res.status(403).json(lockedResponse(lock.active, 'update'));
    }
    if (familyChanged) {
      const isFamilyLocked = await getFamilyMembershipAuthorityLock(
        req.user.church_id,
        [oldFamilyId, newFamilyId],
        lock.active
      );
      if (isFamilyLocked(oldFamilyId) || isFamilyLocked(newFamilyId)) {
        return res.status(403).json(lockedResponse(lock.active, 'move-family-member'));
      }
    }

    if (peopleType === 'regular' && currentIndividual[0].people_type !== 'regular') {
      const [person] = await regularGuard.describePeople(req.user.church_id, [Number(id)]);
      const blocked = await regularGuard.check(req.user.church_id, 'promote-to-regular', person);
      if (blocked) return res.status(blocked.status).json(blocked.body);
    }

    const fields = [];
    const values = [];
    if (firstName !== undefined) {
      fields.push('first_name = ?');
      values.push(firstName);
    }
    if (lastName !== undefined) {
      fields.push('last_name = ?');
      values.push(lastName);
    }

    // Only update familyId if it's explicitly provided (not undefined)
    if (familyId !== undefined) {
      fields.push('family_id = ?');
      values.push(familyId);
    }

    if (peopleType && ['regular', 'local_visitor', 'traveller_visitor'].includes(peopleType)) {
      fields.push('people_type = ?');
      values.push(peopleType);
    }

    if (isChild !== undefined) {
      fields.push('is_child = ?');
      values.push(isChild ? true : false);
    }

    if (badgeText !== undefined) {
      fields.push('badge_text = ?');
      // Keep null as null (use default), empty string as empty string (no text), value as value (custom)
      values.push(badgeText);
    }

    if (badgeColor !== undefined) {
      fields.push('badge_color = ?');
      values.push(badgeColor || null);
    }

    if (badgeIcon !== undefined) {
      fields.push('badge_icon = ?');
      values.push(badgeIcon || null);
    }

    if (fields.length === 0) {
      return res.json({ message: 'Individual unchanged', id: Number(id) });
    }

    values.push(id, req.user.church_id);

    console.log('SQL query:', `UPDATE individuals SET ${fields.join(', ')}, updated_at = datetime('now') WHERE id = ? AND church_id = ?`);
    console.log('Values:', values);

    const result = await Database.query(
      `UPDATE individuals SET ${fields.join(', ')}, updated_at = datetime('now') WHERE id = ? AND church_id = ?`,
      values
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Individual not found' });
    }

    // Sync family_type for both old and new families if people_type was changed
    if (peopleType) {
      // Sync new family (if individual is in a family)
      if (newFamilyId) {
        await syncFamilyTypeIfUnified(newFamilyId, req.user.church_id);
      }
      
      // Sync old family if family_id changed (to update old family's type)
      if (oldFamilyId && oldFamilyId !== newFamilyId) {
        await syncFamilyTypeIfUnified(oldFamilyId, req.user.church_id);
      }
    }

    res.json({
      message: 'Individual updated successfully',
      id: Number(id)
    });
  } catch (error) {
    console.error('Update individual error:', error);
    res.status(500).json({ error: 'Failed to update individual.' });
  }
});

// Delete individual (Admin/Coordinator) - Soft delete by setting is_active = false
router.delete('/:id', requireRole(['admin', 'coordinator']), auditLog('DELETE_INDIVIDUAL'), async (req, res) => {
  try {
    const { id } = req.params;

    const lock = await getPersonAuthorityLock(req.user.church_id, [Number(id)]);
    if (lock.isLocked(id)) {
      return res.status(403).json(lockedResponse(lock.active, 'archive'));
    }

    const result = await Database.query(`
      UPDATE individuals
      SET is_active = 0, updated_at = datetime('now')
      WHERE id = ? AND church_id = ?
    `, [id, req.user.church_id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Individual not found' });
    }

    res.json({ 
      message: 'Individual deleted successfully',
      id: Number(id)
    });
  } catch (error) {
    console.error('Delete individual error:', error);
    res.status(500).json({ error: 'Failed to delete individual.' });
  }
});

// Permanently delete individual (Admin only)
router.delete('/:id/permanent', requireRole(['admin']), auditLog('PERMANENT_DELETE_INDIVIDUAL'), async (req, res) => {
  try {
    const { id } = req.params;

    const lock = await getPersonAuthorityLock(req.user.church_id, [Number(id)]);
    if (lock.isLocked(id)) {
      return res.status(403).json(lockedResponse(lock.active, 'permanent-delete'));
    }

    await Database.transaction(async (conn) => {
      await assertNoCrossChurchTierReferences(conn, req.user.church_id, [id]);
      const [history] = await conn.query(
        `SELECT EXISTS(
           SELECT 1 FROM engagement_decline_events
           WHERE church_id = ? AND individual_id = ?
         ) OR EXISTS(
           SELECT 1 FROM pastoral_insight_states
           WHERE church_id = ? AND subject_id = ?
         ) OR EXISTS(
           SELECT 1 FROM engagement_tier_transitions
           WHERE church_id = ? AND individual_id = ?
         ) AS hasHistory`,
        [
          req.user.church_id,
          id,
          req.user.church_id,
          id,
          req.user.church_id,
          id,
        ],
      );
      if (Number(history.hasHistory) === 1) {
        throw Object.assign(
          new Error('Individual has engagement history and must be archived instead.'),
          { statusCode: 409, code: 'ENGAGEMENT_HISTORY_REQUIRES_ARCHIVE' },
        );
      }
      // Remove gathering assignments first to satisfy FK constraints
      await conn.query(
        `DELETE FROM gathering_lists WHERE individual_id = ? AND church_id = ?`,
        [id, req.user.church_id]
      );

      // Delete attendance records for this individual (church-scoped when available)
      await conn.query(
        `DELETE FROM attendance_records WHERE individual_id = ? AND church_id = ?`,
        [id, req.user.church_id]
      );

      // Finally delete the individual record
      const result = await conn.query(
        `DELETE FROM individuals WHERE id = ? AND church_id = ?`,
        [id, req.user.church_id]
      );

      if (result.affectedRows === 0) {
        throw Object.assign(new Error('Individual not found'), { statusCode: 404 });
      }
    });

    res.json({ 
      message: 'Individual permanently deleted',
      id: Number(id)
    });
  } catch (error) {
    if (error && error.statusCode === 404) {
      return res.status(404).json({ error: 'Individual not found' });
    }
    if (error && error.statusCode === 409) {
      return res.status(409).json({
        error: error.message,
        code: error.code,
      });
    }
    console.error('Permanent delete individual error:', error);
    res.status(500).json({ error: 'Failed to permanently delete individual.' });
  }
});

// Restore individual (set is_active = 1)
router.post('/:id/restore', requireRole(['admin', 'coordinator']), auditLog('RESTORE_INDIVIDUAL'), async (req, res) => {
  try {
    const { id } = req.params;

    const lock = await getPersonAuthorityLock(req.user.church_id, [Number(id)]);
    const restoreAs = ['local_visitor', 'traveller_visitor'].includes(req.body?.restoreAs)
      ? req.body.restoreAs
      : null;
    if (lock.active === 'planning_center') {
      const [person] = await regularGuard.describePeople(req.user.church_id, [Number(id)]);
      const blocked = regularGuard.evaluate({ active: lock.active, operation: 'restore', person, restoreAs });
      if (blocked) return res.status(blocked.status).json(blocked.body);
    }

    if (lock.isLocked(id)) {
      return res.status(403).json(lockedResponse(lock.active, 'restore'));
    }
    const result = restoreAs
      ? await Database.query(`
          UPDATE individuals
          SET is_active = 1, people_type = ?, updated_at = datetime('now')
          WHERE id = ? AND church_id = ?
        `, [restoreAs, id, req.user.church_id])
      : await Database.query(`
          UPDATE individuals
          SET is_active = 1, updated_at = datetime('now')
          WHERE id = ? AND church_id = ?
        `, [id, req.user.church_id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Individual not found' });
    }

    res.json({ message: 'Individual restored successfully', id: Number(id) });
  } catch (error) {
    console.error('Restore individual error:', error);
    res.status(500).json({ error: 'Failed to restore individual.' });
  }
});

// Assign individual to gathering (Admin/Coordinator)
router.post('/:id/gatherings/:gatheringId', requireRole(['admin', 'coordinator']), auditLog('ASSIGN_INDIVIDUAL_TO_GATHERING'), async (req, res) => {
  try {
    const { id, gatheringId } = req.params;
    
    // Check if assignment already exists
    const existingAssignment = await Database.query(
      'SELECT id FROM gathering_lists WHERE gathering_type_id = ? AND individual_id = ? AND church_id = ?',
      [gatheringId, id, req.user.church_id]
    );
    
    if (existingAssignment.length > 0) {
      // Update the existing assignment
      await Database.query(`
        UPDATE gathering_lists 
        SET added_by = ?, added_at = datetime('now')
        WHERE gathering_type_id = ? AND individual_id = ? AND church_id = ?
      `, [req.user.id, gatheringId, id, req.user.church_id]);
      
      res.json({ 
        message: 'Individual assignment updated successfully'
      });
    } else {
      // Create new assignment
      await Database.query(`
        INSERT INTO gathering_lists (gathering_type_id, individual_id, added_by, church_id)
        VALUES (?, ?, ?, ?)
      `, [gatheringId, id, req.user.id, req.user.church_id]);
      
      res.json({ 
        message: 'Individual assigned to gathering successfully'
      });
    }
  } catch (error) {
    console.error('Assign individual to gathering error:', error);
    res.status(500).json({ error: 'Failed to assign individual to gathering.' });
  }
});

// Unassign individual from gathering (Admin/Coordinator)
router.delete('/:id/gatherings/:gatheringId', requireRole(['admin', 'coordinator']), async (req, res) => {
  try {
    const { id, gatheringId } = req.params;
    
    // Check if assignment exists
    const existingAssignment = await Database.query(
      'SELECT id FROM gathering_lists WHERE gathering_type_id = ? AND individual_id = ? AND church_id = ?',
      [gatheringId, id, req.user.church_id]
    );
    
    if (existingAssignment.length === 0) {
      // Assignment doesn't exist, but that's okay - consider it already unassigned
      res.json({ 
        message: 'Individual was not assigned to this gathering'
      });
    } else {
      // Delete the assignment
      await Database.query(`
        DELETE FROM gathering_lists 
        WHERE gathering_type_id = ? AND individual_id = ? AND church_id = ?
      `, [gatheringId, id, req.user.church_id]);

      res.json({ 
        message: 'Individual unassigned from gathering successfully'
      });
    }
  } catch (error) {
    console.error('Unassign individual from gathering error:', error);
    res.status(500).json({ error: 'Failed to unassign individual from gathering.' });
  }
});

// Get attendance history for a specific individual
router.get('/:id/attendance-history', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Check if individual exists and belongs to user's church
    const individual = await Database.query(
      'SELECT id, first_name, last_name, church_id FROM individuals WHERE id = ?',
      [id]
    );

    if (individual.length === 0) {
      return res.status(404).json({ error: 'Individual not found' });
    }

    if (individual[0].church_id !== req.user.church_id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Get last attendance record (any service)
    const lastAttendance = await Database.query(`
      SELECT 
        ar.present,
        ar.updated_at,
        as_table.session_date,
        gt.name as gathering_name,
        gt.id as gathering_id
      FROM attendance_records ar
      JOIN attendance_sessions as_table ON ar.session_id = as_table.id
      JOIN gathering_types gt ON as_table.gathering_type_id = gt.id
      WHERE ar.individual_id = ?
        AND ar.church_id = ?
        AND ar.present = 1
        AND as_table.excluded_from_stats = 0
      ORDER BY as_table.session_date DESC, ar.updated_at DESC
      LIMIT 1
    `, [id, req.user.church_id]);

    // Get attendance records for the last 12 months to calculate regularity
    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
    const oneYearAgoStr = oneYearAgo.toISOString().split('T')[0];

    // Get attendance records for the last 12 months to calculate regularity per gathering
    const attendanceHistory = await Database.query(`
      SELECT 
        as_table.session_date,
        gt.name as gathering_name,
        gt.id as gathering_id,
        gt.frequency as gathering_frequency
      FROM attendance_records ar
      JOIN attendance_sessions as_table ON ar.session_id = as_table.id
      JOIN gathering_types gt ON as_table.gathering_type_id = gt.id
      WHERE ar.individual_id = ?
        AND ar.church_id = ?
        AND ar.present = 1
        AND as_table.session_date >= ?
        AND as_table.excluded_from_stats = 0
      ORDER BY as_table.session_date ASC
    `, [id, req.user.church_id, oneYearAgoStr]);

    // Calculate regularity per gathering
    const gatheringRegularity = new Map();
    const gatheringAttendanceCounts = new Map();
    
    if (attendanceHistory.length > 0) {
      // Group attendance by gathering
      attendanceHistory.forEach(record => {
        const gatheringId = record.gathering_id;
        if (!gatheringAttendanceCounts.has(gatheringId)) {
          gatheringAttendanceCounts.set(gatheringId, {
            name: record.gathering_name,
            count: 0,
            dates: []
          });
        }
        const gathering = gatheringAttendanceCounts.get(gatheringId);
        gathering.count++;
        gathering.dates.push(record.session_date);
      });

      // Calculate regularity for each gathering
      gatheringAttendanceCounts.forEach((gathering, gatheringId) => {
        // Find the actual date range for this gathering's data
        const dates = gathering.dates.sort();
        const firstDate = new Date(dates[0]);
        const lastDate = new Date(dates[dates.length - 1]);
        
        // Calculate average per month based on actual data range
        const monthsDiff = (lastDate.getFullYear() - firstDate.getFullYear()) * 12 + 
                          (lastDate.getMonth() - firstDate.getMonth()) + 1;
        
        // Ensure we have at least 1 month of data
        const actualMonths = Math.max(monthsDiff, 1);
        const averagePerMonth = gathering.count / actualMonths;
        
        let regularity = 'less than once a month';
        if (averagePerMonth >= 3.5) {
          regularity = 'every week';
        } else if (averagePerMonth >= 2.5) {
          regularity = 'three times a month';
        } else if (averagePerMonth >= 1.5) {
          regularity = 'twice a month';
        } else if (averagePerMonth >= 0.5) {
          regularity = 'once a month';
        }
        
        gatheringRegularity.set(gatheringId, {
          name: gathering.name,
          regularity,
          attendanceCount: gathering.count
        });
      });
    }

    // Get full session-level history (present and absent), all-time, across all
    // standard-mode gatherings. Headcount-mode gatherings have no per-individual
    // attendance_records rows, so the attendance_type filter is defensive.
    const fullHistory = await Database.query(`
      SELECT
        as_table.session_date,
        gt.name as gathering_name,
        gt.id as gathering_id,
        ar.present
      FROM attendance_records ar
      JOIN attendance_sessions as_table ON ar.session_id = as_table.id
      JOIN gathering_types gt ON as_table.gathering_type_id = gt.id
      WHERE ar.individual_id = ?
        AND ar.church_id = ?
        AND gt.attendance_type != 'headcount'
        AND as_table.excluded_from_stats = 0
      ORDER BY as_table.session_date DESC
    `, [id, req.user.church_id]);

    const response = {
      lastAttendance: lastAttendance.length > 0 ? {
        date: lastAttendance[0].session_date,
        gatheringName: lastAttendance[0].gathering_name,
        gatheringId: lastAttendance[0].gathering_id,
        recordedAt: lastAttendance[0].updated_at
      } : null,
      gatheringRegularity: Array.from(gatheringRegularity.values()),
      history: fullHistory.map(row => ({
        date: row.session_date,
        gatheringId: row.gathering_id,
        gatheringName: row.gathering_name,
        present: !!row.present
      }))
    };

    res.json(response);
  } catch (error) {
    console.error('Error getting attendance history:', error);
    res.status(500).json({ error: 'Failed to retrieve attendance history' });
  }
});

router.syncFamilyTypeIfUnified = syncFamilyTypeIfUnified;
module.exports = router;
