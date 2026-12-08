import type { PeopleSyncPlan, PeopleSyncSelections } from './types';

// A null name means the creation has no family. An absent name means the review
// lacks the display information to identify the destination (e.g. an older server).
export function creationFamilyNames(plan: PeopleSyncPlan, selections: PeopleSyncSelections) {
  const names = new Map<string, string | null | undefined>();
  const households = new Map<string, string | undefined>();
  const personal = new Map<string, string>();
  const plannedNames = new Map<number, string>();
  for (const rename of plan.renameFamily) {
    if (rename.automatic || selections.acceptFamilyRenameIds?.includes(rename.id)) {
      plannedNames.set(rename.familyId, rename.familyName);
    }
  }
  for (const { destination, people, resolvedName } of plan.householdChoices?.decisions || []) {
    const id = destination.kind === 'existing' ? destination.familyId
      : destination.kind === 'keep' ? people[0]?.fromFamilyId : null;
    if (id != null && resolvedName) plannedNames.set(id, resolvedName);
  }
  for (const action of plan.familyConflicts) {
    if (!action.externalFamilyId || action.resolution?.kind !== 'household') continue;
    if (!action.automatic && !(action.id && selections.acceptFamilyResolutionIds?.includes(action.id))) continue;
    const target = action.resolution.destination;
    if (target.kind === 'create') households.set(action.externalFamilyId, target.familyName);
    if (target.kind === 'existing') households.set(action.externalFamilyId, plannedNames.get(target.familyId) ?? target.familyName);
  }
  for (const family of plan.addFamilies) {
    if (family.singlePersonExternalId) personal.set(family.singlePersonExternalId, family.familyName);
    if (!family.externalFamilyId) continue;
    // Any selected member creates the shared family for the whole household.
    // Also preview it for a member who is considering switching to Create.
    if (!family.memberExternalIds?.length || family.memberExternalIds.some(id => selections.identityDecisions?.[id]?.outcome === 'create')) {
      households.set(family.externalFamilyId, family.familyName);
    } else {
      for (const id of family.memberExternalIds) {
        if (plan.reviewContext?.identities[id]?.createPerson?.externalFamilyId === family.externalFamilyId) {
          names.set(id, family.familyName);
        }
      }
    }
  }
  for (const [id, { createPerson }] of Object.entries(plan.reviewContext?.identities || {})) {
    if (!createPerson || names.has(id)) continue;
    const householdId = createPerson.externalFamilyId;
    if (householdId == null) {
      names.set(id, personal.get(id) ?? createPerson.singlePersonFamilyName ?? null);
    } else if (households.has(householdId)) {
      names.set(id, households.get(householdId));
    } else {
      const linked = plan.people?.external[id]?.linkedLocalFamily;
      if (linked) names.set(id, plannedNames.get(linked.id) ?? linked.name);
      else if (linked === null) names.set(id, null);
    }
  }
  return names;
}
