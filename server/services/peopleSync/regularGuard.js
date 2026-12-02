// Blocks hand-made regulars while Planning Center owns people. Applies
// regardless of the people-editing-locked toggle: under PCO, the only way to
// be a regular is to be on a Planning Center list.
const { lockedResponse } = require('./authority');
const VISITOR_TYPES = new Set(['local_visitor', 'traveller_visitor']);

const CREATE_MESSAGE =
  'Planning Center manages regulars. Add this person to a list in Planning Center and they will appear at the next sync.';
const PROMOTE_MESSAGE =
  'Planning Center manages regulars. Add this person to a list in Planning Center and they will be promoted at the next sync.';
const RESTORE_LINKED_MESSAGE =
  "Planning Center manages this person. To restore them, add them to a list in Planning Center and they'll be restored at the next sync.";
const RESTORE_REGULAR_MESSAGE =
  "Planning Center manages regulars. Add them to a list in Planning Center and they'll be restored at the next sync, or restore them as a visitor.";

function blocked(operation, error) {
  return {
    status: 403,
    body: { ...lockedResponse('planning_center', operation), error },
  };
}

function evaluate({ active, operation, person, restoreAs } = {}) {
  if (active !== 'planning_center') return null;

  switch (operation) {
    case 'create-regular':
      return blocked(operation, CREATE_MESSAGE);
    case 'promote-to-regular':
      return person?.isLinked ? null : blocked(operation, PROMOTE_MESSAGE);
    case 'restore':
      if (person?.isLinked) return blocked(operation, RESTORE_LINKED_MESSAGE);
      if (person?.peopleType === 'regular' && !VISITOR_TYPES.has(restoreAs)) {
        return blocked(operation, RESTORE_REGULAR_MESSAGE);
      }
      return null;
    default:
      return null;
  }
}

async function check(churchId, operation, person, extra = {}) {
  const { getAuthority } = require('./authority');
  const { active } = await getAuthority(churchId);
  return evaluate({ active, operation, person, ...extra });
}

// Loads { id, peopleType, isLinked } for the given individuals (any active state).
async function describePeople(churchId, individualIds) {
  const { getManagedLinks } = require('./authority');
  const Database = require('../../config/database');
  const ids = [...new Set((individualIds || []).map(Number).filter(Number.isInteger))];
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const [rows, links] = await Promise.all([
    Database.queryForChurch(
      churchId,
      `SELECT id, people_type FROM individuals WHERE church_id = ? AND id IN (${placeholders})`,
      [churchId, ...ids]
    ),
    getManagedLinks(churchId, ids),
  ]);
  return rows.map((row) => ({
    id: Number(row.id),
    peopleType: row.people_type || 'regular',
    isLinked: !!links.get(Number(row.id))?.has('planning_center'),
  }));
}

// Mass type change: reject the whole request if any target would be blocked.
async function checkPeopleTypeChange(churchId, individualIds, newType, activeProvider) {
  if (newType !== 'regular') return null;
  const { getAuthority } = require('./authority');
  const active = activeProvider ?? (await getAuthority(churchId)).active;
  if (active !== 'planning_center') return null;
  const people = await describePeople(churchId, individualIds);
  for (const person of people) {
    if (person.peopleType === 'regular') continue;
    const result = evaluate({ active, operation: 'promote-to-regular', person });
    if (result) return result;
  }
  return null;
}

module.exports = { evaluate, check, describePeople, checkPeopleTypeChange };
