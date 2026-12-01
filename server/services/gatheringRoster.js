// Use the current assignments for gt, independent of a meeting's historical people types.
const hasAssignedRegulars = `EXISTS (
  SELECT 1 FROM gathering_lists gl
  JOIN individuals i ON i.id = gl.individual_id AND i.church_id = gt.church_id
  WHERE gl.gathering_type_id = gt.id AND (gl.church_id = gt.church_id OR gl.church_id IS NULL)
    AND i.is_active = 1 AND COALESCE(i.people_type, 'regular') = 'regular'
)`;

// Check eligibility in the write itself. An assignment made since the page loaded
// takes precedence over either an Attendance skip or an onboarding skip.
function deferEmptyRegularRosters(query, churchId, gatheringIds) {
  return query(
    `UPDATE gathering_types AS gt SET regular_roster_deferred = 1
     WHERE gt.church_id = ? AND gt.id IN (?) AND gt.is_active = 1 AND gt.attendance_type = 'standard'
       AND NOT ${hasAssignedRegulars}`,
    [churchId, gatheringIds],
  );
}

module.exports = { deferEmptyRegularRosters, hasAssignedRegulars };
