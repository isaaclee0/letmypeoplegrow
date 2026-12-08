const labels: Record<string, [string, string]> = {
  addPeople: ['person added', 'people added'],
  updateManagedFields: ['person updated', 'people updated'],
  linkPeople: ['person linked', 'people linked'],
  archive: ['person archived', 'people archived'],
  reactivate: ['person reactivated', 'people reactivated'],
  pendingArchives: ['archive awaiting review', 'archives awaiting review'],
  pendingReactivations: ['reactivation awaiting review', 'reactivations awaiting review'],
  addFamilies: ['family added', 'families added'],
  linkFamilies: ['family linked', 'families linked'],
  familyNamesUpdated: ['family renamed', 'families renamed'],
  gatheringAssigned: ['gathering assignment added', 'gathering assignments added'],
  gatheringRemoved: ['gathering assignment removed', 'gathering assignments removed'],
};

export function formatSyncResultCount(key: string, count: number) {
  const label = labels[key]?.[count === 1 ? 0 : 1] || key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return `${count} ${label}`;
}
