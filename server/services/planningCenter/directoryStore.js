'use strict';

// Minimal persisted copy of a church's full Planning Center directory, used to
// let admins search for and manually link ANY PCO person. Holds only: person
// id, first/last name, status, child flag, household ids and names, fetched_at.
// No contact details or custom data are ever stored here.

const Database = require('../../config/database');
const { assertConnectionGenerationWithConnection } = require('../peopleSync/connectionStore');

const PROVIDER = 'planning_center';

function idString(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function normalizeStatus(person) {
  const state = person.state ?? person.status;
  if (state === 'active') return 'active';
  if (state === 'archived' || state === 'inactive') return 'inactive';
  return null;
}

function projectRow(churchId, person, fetchedAt, householdNamesById) {
  const id = idString(person && person.id);
  if (!id) return null;
  const householdIds = Array.isArray(person.householdIds)
    ? person.householdIds.map(idString).filter(Boolean)
    : (person.familyId ? [idString(person.familyId)] : []);
  const names = [];
  for (const householdId of householdIds) {
    const name = String(householdNamesById.get(householdId) ?? '').trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return [
    churchId, id,
    person.firstName == null ? null : String(person.firstName),
    person.lastName == null ? null : String(person.lastName),
    normalizeStatus(person),
    typeof person.child === 'boolean' ? (person.child ? 1 : 0) : null,
    JSON.stringify(householdIds),
    JSON.stringify(names),
    fetchedAt,
  ];
}

/**
 * Replaces the church's stored directory in one transaction.
 * @param {string} churchId
 * @param {Array<{id, firstName, lastName, state, child, householdIds}>} people normalized PCO people
 * @param {string} fetchedAt ISO timestamp
 * @param {Map<string,string>} [householdNamesById]
 * @param {number} [expectedGeneration] provider connection used to read the directory
 * @returns {Promise<{count: number}>}
 */
async function replaceDirectory(churchId, people, fetchedAt, householdNamesById = new Map(), expectedGeneration) {
  const names = householdNamesById instanceof Map ? householdNamesById : new Map();
  const rows = [];
  const seen = new Set();
  for (const person of Array.isArray(people) ? people : []) {
    const row = projectRow(churchId, person, fetchedAt, names);
    if (!row || seen.has(row[1])) continue;
    seen.add(row[1]);
    rows.push(row);
  }
  await Database.transactionForChurch(churchId, async (conn) => {
    if (expectedGeneration !== undefined) {
      await assertConnectionGenerationWithConnection(conn, { churchId, provider: PROVIDER, expectedGeneration });
    }
    await conn.query('DELETE FROM planning_center_directory WHERE church_id = ?', [churchId]);
    for (const row of rows) {
      await conn.query(
        `INSERT INTO planning_center_directory
          (church_id, external_person_id, first_name, last_name, status, is_child,
           household_ids, household_names, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row
      );
    }
  }, { immediate: true });
  return { count: rows.length };
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function parseNames(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'string') : [];
  } catch (_) {
    return [];
  }
}

/**
 * Case-insensitive prefix search on first name, last name and "first last".
 * onEnabledList is null when an enabled list lacks a complete current read
 * and no other list establishes membership.
 */
async function searchDirectory(churchId, query, { limit = 20 } = {}) {
  const q = String(query ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!q) return [];
  const pattern = `${escapeLike(q)}%`;
  const cap = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 20, 100));
  // Multi-word queries also match word-wise: "jo sm" -> first prefix "jo" and
  // last prefix "sm" (and the reverse order, "smith jo").
  const space = q.indexOf(' ');
  const head = space === -1 ? null : `${escapeLike(q.slice(0, space))}%`;
  const tail = space === -1 ? null : `${escapeLike(q.slice(space + 1))}%`;
  const wordwise = space === -1 ? '' : `
          OR (LOWER(COALESCE(d.first_name, '')) LIKE ? ESCAPE '\\' AND LOWER(COALESCE(d.last_name, '')) LIKE ? ESCAPE '\\')
          OR (LOWER(COALESCE(d.last_name, '')) LIKE ? ESCAPE '\\' AND LOWER(COALESCE(d.first_name, '')) LIKE ? ESCAPE '\\')`;
  const params = [churchId, PROVIDER, PROVIDER, churchId, pattern, pattern, pattern];
  if (space !== -1) params.push(head, tail, head, tail);
  params.push(cap);
  const rows = await Database.queryForChurch(
    churchId,
    `WITH enabled_lists AS (
       SELECT id, church_id, provider,
              CASE WHEN membership_source_revision = source_revision AND source_status = 'available'
                     AND source_kind = 'planning_center_list' AND source_external_id IS NOT NULL
                     AND draft_source_external_id IS NULL THEN 1 ELSE 0 END AS complete
         FROM people_sync_batches WHERE church_id = ? AND provider = ? AND enabled = 1
           AND legacy_provider_batch_id IS NULL
     )
     SELECT d.external_person_id, d.first_name, d.last_name, d.status, d.is_child, d.household_names,
            owner.id AS linked_individual_id, TRIM(owner.first_name || ' ' || owner.last_name) AS linked_name,
            CASE WHEN EXISTS (
                   SELECT 1 FROM enabled_lists b JOIN people_sync_source_members m
                     ON m.batch_id = b.id AND m.church_id = b.church_id AND m.provider = b.provider
                    WHERE b.complete = 1 AND m.external_person_id = d.external_person_id
                 ) THEN 1
                 WHEN EXISTS (SELECT 1 FROM enabled_lists WHERE complete = 0) THEN NULL
                 ELSE 0 END AS on_enabled_list
       FROM planning_center_directory d
       LEFT JOIN external_person_links l
         ON l.church_id = d.church_id AND l.provider = ?
        AND l.external_person_id = d.external_person_id
       LEFT JOIN individuals legacy
         ON legacy.church_id = d.church_id AND legacy.planning_center_id = d.external_person_id
       LEFT JOIN individuals owner
         ON owner.church_id = d.church_id AND owner.id = COALESCE(l.individual_id, legacy.id)
      WHERE d.church_id = ?
        AND (LOWER(COALESCE(d.first_name, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(d.last_name, '')) LIKE ? ESCAPE '\\'
          OR LOWER(TRIM(COALESCE(d.first_name, '') || ' ' || COALESCE(d.last_name, ''))) LIKE ? ESCAPE '\\'${wordwise})
      ORDER BY LOWER(COALESCE(d.last_name, '')), LOWER(COALESCE(d.first_name, '')), d.external_person_id
      LIMIT ?`,
    params
  );
  return rows.map((row) => ({
    externalPersonId: row.external_person_id,
    firstName: row.first_name,
    lastName: row.last_name,
    status: row.status,
    isChild: row.is_child === null || row.is_child === undefined ? null : row.is_child === 1,
    householdNames: parseNames(row.household_names),
    linkedIndividualId: row.linked_individual_id === null || row.linked_individual_id === undefined
      ? null : Number(row.linked_individual_id),
    linkedIndividualName: row.linked_name,
    onEnabledList: row.on_enabled_list === null ? null : Boolean(row.on_enabled_list),
  }));
}

/** @returns {Promise<string|null>} */
async function getDirectoryFetchedAt(churchId) {
  const rows = await Database.queryForChurch(
    churchId,
    'SELECT MAX(fetched_at) AS fetched_at FROM planning_center_directory WHERE church_id = ?',
    [churchId]
  );
  return rows[0]?.fetched_at ?? null;
}

/**
 * Builds the stored-directory inputs from a complete reconciliation snapshot.
 * Directory members plus household-relative context people (when they carry an
 * id and a name) are stored.
 */
function directoryInputFromSnapshot(snapshot) {
  const householdNamesById = new Map();
  for (const family of Array.isArray(snapshot?.families) ? snapshot.families : []) {
    const id = idString(family && family.id);
    const name = String(family?.name ?? '').trim();
    if (id && name) householdNamesById.set(id, name);
  }
  const people = [];
  const seen = new Set();
  const add = (person) => {
    const id = idString(person && person.id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    people.push(person);
  };
  for (const person of Array.isArray(snapshot?.people) ? snapshot.people : []) add(person);
  for (const person of Array.isArray(snapshot?.contextPeople) ? snapshot.contextPeople : []) {
    if (idString(person?.firstName) || idString(person?.lastName)) add(person);
  }
  return { people, householdNamesById };
}

module.exports = { replaceDirectory, searchDirectory, getDirectoryFetchedAt, directoryInputFromSnapshot };
