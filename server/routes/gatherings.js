const express = require('express');
const { body, validationResult } = require('express-validator');
const Database = require('../config/database');
const { verifyToken, requireRole, requireGatheringAccess, auditLog } = require('../middleware/auth');
const { ensureChurchIsolation } = require('../middleware/churchIsolation');
const { processApiResponse } = require('../utils/caseConverter');

const { gatheringSources } = require('../services/peopleSync/gatheringSources');
const { deferEmptyRegularRosters } = require('../services/gatheringRoster');

const router = express.Router();
router.use(verifyToken);
router.use(ensureChurchIsolation);

// Get gathering types
router.get('/', async (req, res) => {
  try {
    let gatherings;
    
    // Admin users can see all gatherings, other users only see their assigned gatherings
    // Use a CTE to pre-filter attendance to only recent sessions (42 days) before joining records.
    // This avoids scanning all historical attendance_records which is O(n) slow.
    const recentVisitorCte = `
      WITH recent_visitors AS (
        SELECT DISTINCT s.gathering_type_id, ar.individual_id
        FROM attendance_sessions s
        JOIN attendance_records ar ON ar.session_id = s.id
        JOIN individuals i ON ar.individual_id = i.id
        WHERE s.excluded_from_stats = 0
          AND s.church_id = ?
          AND ar.present = 1
          AND i.is_active = 1
          AND (
            (i.people_type = 'local_visitor' AND s.session_date >= date('now', '-42 days'))
            OR (i.people_type = 'traveller_visitor' AND s.session_date >= date('now', '-14 days'))
          )
      )
    `;
    const selectCols = `gt.id, gt.name, gt.description, gt.day_of_week, gt.start_time, gt.end_time, gt.frequency, gt.attendance_type, gt.custom_schedule, gt.kiosk_enabled, gt.leader_checkin_enabled, gt.kiosk_message, gt.individual_mode, gt.requires_background_check, gt.is_active, gt.created_at`;
    const groupByCols = selectCols;

    if (req.user.role === 'admin') {
      gatherings = await Database.query(`
        ${recentVisitorCte}
        SELECT ${selectCols},
               COUNT(DISTINCT CASE WHEN gl_indiv.is_active = 1 AND gl_indiv.people_type = 'regular' THEN gl.individual_id END) as member_count,
               COUNT(DISTINCT rv.individual_id) as recent_visitor_count
        FROM gathering_types gt
        LEFT JOIN gathering_lists gl ON gt.id = gl.gathering_type_id
        LEFT JOIN individuals gl_indiv ON gl.individual_id = gl_indiv.id
        LEFT JOIN recent_visitors rv ON gt.id = rv.gathering_type_id
        WHERE gt.is_active = 1 AND gt.church_id = ?
        GROUP BY ${groupByCols}
        ORDER BY gt.id
      `, [req.user.church_id, req.user.church_id]);
    } else {
      gatherings = await Database.query(`
        ${recentVisitorCte}
        SELECT ${selectCols},
               COUNT(DISTINCT CASE WHEN gl_indiv.is_active = 1 AND gl_indiv.people_type = 'regular' THEN gl.individual_id END) as member_count,
               COUNT(DISTINCT rv.individual_id) as recent_visitor_count
        FROM gathering_types gt
        LEFT JOIN gathering_lists gl ON gt.id = gl.gathering_type_id
        LEFT JOIN individuals gl_indiv ON gl.individual_id = gl_indiv.id
        LEFT JOIN recent_visitors rv ON gt.id = rv.gathering_type_id
        JOIN user_gathering_assignments uga ON gt.id = uga.gathering_type_id
        WHERE gt.is_active = 1 AND uga.user_id = ? AND gt.church_id = ?
        GROUP BY ${groupByCols}
        ORDER BY gt.id
      `, [req.user.church_id, req.user.id, req.user.church_id]);
    }
    
    const sources = await gatheringSources(req.user.church_id, gatherings.map((gathering) => gathering.id));
    gatherings = gatherings.map((gathering) => ({
      ...gathering,
      // SQLite stores JSON as text; date pickers need the schedule object after a reload.
      custom_schedule: typeof gathering.custom_schedule === 'string'
        ? JSON.parse(gathering.custom_schedule)
        : gathering.custom_schedule,
      syncSources: sources.get(Number(gathering.id)) || [],
    }));

    // Use systematic conversion utility for field name conversion and BigInt handling
    const responseData = processApiResponse({ gatherings });
    
    res.json(responseData);
  } catch (error) {
    console.error('Get gatherings error:', error);
    res.status(500).json({ error: 'Failed to retrieve gatherings.' });
  }
});

router.put('/:gatheringId/roster-deferral', requireRole(['admin', 'coordinator']), requireGatheringAccess, async (req, res) => {
  const churchId = req.user.church_id;
  try {
    const result = await Database.transactionForChurch(churchId, ({ query }) =>
      deferEmptyRegularRosters(query, churchId, [req.params.gatheringId]));
    if (!result.affectedRows) return res.status(409).json({ error: 'Only an empty standard gathering can defer its regular roster.' });
    res.json({ regularRosterDeferred: true });
  } catch (error) {
    console.error('Defer regular roster error:', error);
    res.status(500).json({ error: 'Could not save the roster choice.' });
  }
});

// Reserve the hint once per admin, even if they open two empty gatherings at once.
router.post('/:id/empty-roster-tip', requireRole(['admin']), async (req, res) => {
  const { id: userId, church_id: churchId } = req.user;
  try {
    const result = await Database.query(
      `INSERT INTO user_preferences (user_id, church_id, preference_key, preference_value)
       SELECT ?, gt.church_id, 'empty_roster_tip_seen', 'true'
       FROM gathering_types gt
       WHERE gt.id = ? AND gt.church_id = ? AND gt.is_active = 1 AND gt.attendance_type = 'standard'
         AND NOT EXISTS (
           SELECT 1 FROM gathering_lists gl
           JOIN individuals i ON i.id = gl.individual_id AND i.church_id = gt.church_id
           WHERE gl.gathering_type_id = gt.id AND (gl.church_id = gt.church_id OR gl.church_id IS NULL)
             AND i.is_active = 1
         )
       ON CONFLICT (user_id, preference_key) DO NOTHING`,
      [userId, req.params.id, churchId],
    );
    res.json({ showTip: result.affectedRows === 1 });
  } catch (error) {
    console.error('Could not check empty roster tip:', error);
    res.status(500).json({ error: 'Could not check the attendance tip.' });
  }
});

// Create gathering type (Admin/Coordinator)
router.post('/', 
  requireRole(['admin', 'coordinator']), 
  auditLog('CREATE_GATHERING_TYPE'),
  [
    body('name')
      .trim()
      .isLength({ min: 1, max: 255 })
      .withMessage('Gathering name is required and must be less than 255 characters'),
    body('description')
      .optional()
      .trim(),
    body('dayOfWeek')
      .optional()
      .isIn(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'])
      .withMessage('Valid day of week is required'),
    body('startTime')
      .optional()
      .matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/)
      .withMessage('Valid start time is required (HH:MM format)'),
    body('frequency')
      .optional()
      .isIn(['weekly', 'biweekly', 'monthly'])
      .withMessage('Valid frequency is required'),
    body('attendanceType')
      .isIn(['standard', 'headcount'])
      .withMessage('Valid attendance type is required'),
    body('customSchedule')
      .optional()
      .custom((value) => {
        if (value && typeof value === 'object') {
          // Basic validation for custom schedule structure
          if (!value.type || !['one_off', 'recurring'].includes(value.type)) {
            throw new Error('Custom schedule must have valid type');
          }
          if (!value.startDate) {
            throw new Error('Custom schedule must have startDate');
          }
          if (value.type === 'recurring' && !value.endDate) {
            // Allow missing endDate when customDates is provided (e.g. standard custom-dates gathering)
            if (!value.pattern?.customDates?.length) {
              throw new Error('Recurring schedule must have endDate or customDates');
            }
          }
        }
        return true;
      })
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { name, description, dayOfWeek, startTime, endTime, frequency, attendanceType, customSchedule, setAsDefault, kioskEnabled, leaderCheckinEnabled, kioskEndTime, kioskMessage, individualMode, requiresBackgroundCheck } = req.body;

    // For gatherings with custom schedules, don't save conflicting regular schedule fields
    const hasCustomSchedule = customSchedule && Object.keys(customSchedule).length > 0;
    const isCustomScheduleGathering = hasCustomSchedule;

    // Validate that standard gatherings have required fields (unless using a custom schedule)
    if (attendanceType === 'standard' && !hasCustomSchedule && (!dayOfWeek || !startTime || !frequency)) {
      return res.status(400).json({
        error: 'Standard gatherings require day of week, start time, and frequency'
      });
    }

    // Validate that headcount gatherings have custom schedule or basic schedule
    if (attendanceType === 'headcount' && !hasCustomSchedule && (!dayOfWeek || !startTime || !frequency)) {
      return res.status(400).json({
        error: 'Headcount gatherings require either a custom schedule or basic schedule fields'
      });
    }
    
    const result = await Database.query(`
      INSERT INTO gathering_types (name, description, day_of_week, start_time, end_time, frequency, attendance_type, custom_schedule, kiosk_enabled, leader_checkin_enabled, kiosk_message, individual_mode, requires_background_check, created_by, church_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      name,
      description,
      isCustomScheduleGathering ? null : dayOfWeek,
      isCustomScheduleGathering ? null : startTime,
      isCustomScheduleGathering ? null : (endTime || null),
      isCustomScheduleGathering ? null : (frequency || 'weekly'),
      attendanceType,
      customSchedule ? JSON.stringify(customSchedule) : null,
      attendanceType === 'standard' && kioskEnabled ? true : false,
      attendanceType === 'standard' && leaderCheckinEnabled ? true : false,
      kioskMessage || null,
      attendanceType === 'standard' && individualMode ? true : false,
      attendanceType === 'standard' && requiresBackgroundCheck ? true : false,
      req.user.id,
      req.user.church_id
    ]);

    // Auto-assign creator to the gathering
    await Database.query(`
      INSERT INTO user_gathering_assignments (user_id, gathering_type_id, assigned_by, church_id)
      VALUES (?, ?, ?, ?)
    `, [req.user.id, result.insertId, req.user.id, req.user.church_id]);

    // Set as default gathering if requested
    if (setAsDefault) {
      await Database.query(`
        UPDATE users SET default_gathering_id = ? WHERE id = ?
      `, [result.insertId, req.user.id]);
    }

    const responseData = processApiResponse({ 
      message: 'Gathering type created', 
      id: result.insertId,
      setAsDefault: !!setAsDefault
    });
    
    res.status(201).json(responseData);
  } catch (error) {
    console.error('Create gathering error:', error);
    console.error('Request body:', req.body);
    res.status(500).json({ error: 'Failed to create gathering type.' });
  }
});

// Check if gathering has attendance records
const hasAttendanceRecords = async (gatheringId, churchId) => {
  const result = await Database.query(`
    SELECT COUNT(*) as count 
    FROM attendance_sessions 
    WHERE gathering_type_id = ? AND church_id = ?
  `, [gatheringId, churchId]);
  
  return result[0].count > 0;
};

// Update kiosk-specific settings (lightweight partial update)
router.patch('/:id/kiosk-settings', async (req, res) => {
  try {
    const gatheringId = parseInt(req.params.id);
    const { endTime, kioskMessage } = req.body;
    const churchId = req.user.church_id;

    // Verify user has access to this gathering
    const assignments = await Database.query(
      'SELECT id FROM user_gathering_assignments WHERE user_id = ? AND gathering_type_id = ? AND church_id = ?',
      [req.user.id, gatheringId, churchId]
    );
    if (assignments.length === 0) {
      return res.status(403).json({ error: 'You do not have access to this gathering' });
    }

    const updates = [];
    const values = [];

    if (endTime !== undefined) {
      updates.push('end_time = ?');
      values.push(endTime || null);
    }
    if (kioskMessage !== undefined) {
      updates.push('kiosk_message = ?');
      values.push(kioskMessage || null);
    }

    if (updates.length === 0) {
      return res.json({ message: 'No changes' });
    }

    values.push(gatheringId, churchId);
    await Database.query(
      `UPDATE gathering_types SET ${updates.join(', ')} WHERE id = ? AND church_id = ?`,
      values
    );

    res.json({ message: 'Kiosk settings updated successfully' });
  } catch (error) {
    console.error('Update kiosk settings error:', error);
    res.status(500).json({ error: 'Failed to update kiosk settings.' });
  }
});

// Update gathering type (Admin/Coordinator)
router.put('/:id', requireRole(['admin', 'coordinator']), auditLog('UPDATE_GATHERING_TYPE'), async (req, res) => {
  try {
    const gatheringId = parseInt(req.params.id);
    const { name, description, dayOfWeek, startTime, endTime, frequency, attendanceType, customSchedule, kioskEnabled, leaderCheckinEnabled, kioskEndTime, kioskMessage, individualMode, requiresBackgroundCheck } = req.body;
    
    // Verify user has access to this gathering
    const assignments = await Database.query(
      'SELECT id FROM user_gathering_assignments WHERE user_id = ? AND gathering_type_id = ? AND church_id = ?',
      [req.user.id, gatheringId, req.user.church_id]
    );

    if (assignments.length === 0) {
      return res.status(403).json({ error: 'You do not have access to this gathering' });
    }

    // Get current gathering details
    const currentGathering = await Database.query(
      'SELECT attendance_type FROM gathering_types WHERE id = ? AND church_id = ?',
      [gatheringId, req.user.church_id]
    );

    if (currentGathering.length === 0) {
      return res.status(404).json({ error: 'Gathering not found' });
    }
    
    // If changing attendance type, check if there are attendance records
    if (attendanceType && currentGathering[0].attendance_type !== attendanceType) {
      const hasRecords = await hasAttendanceRecords(gatheringId, req.user.church_id);
      if (hasRecords) {
        return res.status(400).json({ 
          error: 'Cannot change gathering type when attendance records exist. Please delete all attendance records first.' 
        });
      }
    }

    // For gatherings with custom schedules, don't save conflicting regular schedule fields
    const hasCustomSchedule = customSchedule && Object.keys(customSchedule).length > 0;
    const isCustomScheduleGathering = hasCustomSchedule;

    // Validate that standard gatherings have required fields (unless using a custom schedule)
    if (attendanceType === 'standard' && !hasCustomSchedule && (!dayOfWeek || !startTime || !frequency)) {
      return res.status(400).json({
        error: 'Standard gatherings require day of week, start time, and frequency'
      });
    }

    // Validate that headcount gatherings have custom schedule or basic schedule
    if (attendanceType === 'headcount' && !hasCustomSchedule && (!dayOfWeek || !startTime || !frequency)) {
      return res.status(400).json({
        error: 'Headcount gatherings require either a custom schedule or basic schedule fields'
      });
    }

    // Only allow check-in modes for standard gatherings
    const effectiveAttendanceType = attendanceType ?? currentGathering[0].attendance_type;
    const kioskValue = effectiveAttendanceType === 'standard' && kioskEnabled ? true : false;
    const leaderCheckinValue = effectiveAttendanceType === 'standard' && leaderCheckinEnabled ? true : false;
    const individualModeValue = effectiveAttendanceType === 'standard' && individualMode ? true : false;
    const requiresBackgroundCheckValue = effectiveAttendanceType === 'standard' && requiresBackgroundCheck ? true : false;

    const result = await Database.query(`
      UPDATE gathering_types
      SET name = ?, description = ?, day_of_week = ?, start_time = ?, end_time = ?, frequency = ?,
          attendance_type = COALESCE(?, attendance_type),
          custom_schedule = ?,
          kiosk_enabled = ?,
          leader_checkin_enabled = ?,
          kiosk_message = ?,
          individual_mode = ?,
          requires_background_check = ?
      WHERE id = ? AND church_id = ?
    `, [
      name,
      description,
      isCustomScheduleGathering ? null : dayOfWeek,
      isCustomScheduleGathering ? null : startTime,
      isCustomScheduleGathering ? null : (endTime || null),
      isCustomScheduleGathering ? null : (frequency || 'weekly'),
      attendanceType,
      customSchedule ? JSON.stringify(customSchedule) : null,
      kioskValue,
      leaderCheckinValue,
      kioskMessage || null,
      individualModeValue,
      requiresBackgroundCheckValue,
      gatheringId,
      req.user.church_id
    ]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Gathering not found' });
    }

    res.json({ 
      message: 'Gathering updated successfully',
      id: gatheringId
    });
  } catch (error) {
    console.error('Update gathering error:', error);
    res.status(500).json({ error: 'Failed to update gathering type.' });
  }
});

// Get gathering members
router.get('/:id/members', async (req, res) => {
  try {
    const { id } = req.params;
    
    const members = await Database.query(`
      SELECT i.id, i.first_name, i.last_name, f.family_name
      FROM gathering_lists gl
      JOIN individuals i ON gl.individual_id = i.id
      LEFT JOIN families f ON i.family_id = f.id
      WHERE gl.gathering_type_id = ? AND gl.church_id = ?
      ORDER BY i.last_name, i.first_name
    `, [id, req.user.church_id]);
    
    // Use systematic conversion utility for field name conversion and BigInt handling
    const responseData = processApiResponse({ members });
    res.json(responseData);
  } catch (error) {
    console.error('Get gathering members error:', error);
    res.status(500).json({ error: 'Failed to retrieve gathering members.' });
  }
});

// Duplicate a gathering
router.post('/:id/duplicate', requireRole(['admin', 'coordinator']), async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;
    
    if (!name || name.trim() === '') {
      return res.status(400).json({ error: 'New gathering name is required.' });
    }
    
    // Check if gathering exists and user has access
    const gathering = await Database.query(`
      SELECT gt.id, gt.name, gt.description, gt.day_of_week, gt.start_time, gt.frequency,
             gt.attendance_type, gt.custom_schedule, gt.group_by_family, gt.kiosk_enabled, gt.leader_checkin_enabled, gt.individual_mode, gt.requires_background_check, gt.is_active, gt.created_at
      FROM gathering_types gt
      LEFT JOIN user_gathering_assignments uga ON gt.id = uga.gathering_type_id
      WHERE gt.id = ? AND gt.church_id = ? AND (
        ? = 'admin' OR uga.user_id = ?
      )
    `, [id, req.user.church_id, req.user.role, req.user.id]);
    
    if (gathering.length === 0) {
      return res.status(404).json({ error: 'Gathering not found or access denied.' });
    }
    
    const originalGathering = gathering[0];
    
    // Check if name already exists
    const existingGathering = await Database.query(
      'SELECT id FROM gathering_types WHERE name = ? AND church_id = ?',
      [name.trim(), req.user.church_id]
    );
    
    if (existingGathering.length > 0) {
      return res.status(400).json({ error: 'A gathering with this name already exists.' });
    }
    
    // Use transaction to ensure data consistency
    const result = await Database.transaction(async (conn) => {
      // Create new gathering with all original details
      // For headcount gatherings with custom schedules, don't save conflicting regular schedule fields
      const hasCustomSchedule = originalGathering.custom_schedule && Object.keys(originalGathering.custom_schedule).length > 0;
      const isCustomScheduleGathering = hasCustomSchedule;
      
      const insertResult = await conn.query(`
        INSERT INTO gathering_types (
          name, description, day_of_week, start_time, end_time, frequency,
          attendance_type, custom_schedule, group_by_family, kiosk_enabled, leader_checkin_enabled, individual_mode, requires_background_check, church_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        name.trim(),
        originalGathering.description,
        isCustomScheduleGathering ? null : originalGathering.day_of_week,
        isCustomScheduleGathering ? null : originalGathering.start_time,
        isCustomScheduleGathering ? null : originalGathering.end_time,
        isCustomScheduleGathering ? null : originalGathering.frequency,
        originalGathering.attendance_type,
        originalGathering.custom_schedule ? JSON.stringify(originalGathering.custom_schedule) : null,
        originalGathering.group_by_family !== undefined ? originalGathering.group_by_family : true,
        originalGathering.kiosk_enabled || false,
        originalGathering.leader_checkin_enabled || false,
        originalGathering.individual_mode || false,
        originalGathering.requires_background_check || false,
        req.user.church_id,
        req.user.id
      ]);
      
      const newGatheringId = insertResult.insertId;
      
      // Copy people assignments (gathering_lists)
      // Note: church isolation is guaranteed by gathering_type_id — the original gathering's
      // church was verified above. We omit the church_id filter here to handle legacy rows
      // (migrated from MariaDB) where church_id may be NULL.
      await conn.query(`
        INSERT INTO gathering_lists (gathering_type_id, individual_id, added_by, church_id)
        SELECT ?, individual_id, ?, ?
        FROM gathering_lists
        WHERE gathering_type_id = ?
      `, [newGatheringId, req.user.id, req.user.church_id, id]);

      // Copy user assignments (user_gathering_assignments)
      await conn.query(`
        INSERT INTO user_gathering_assignments (user_id, gathering_type_id, assigned_by, church_id)
        SELECT user_id, ?, ?, ?
        FROM user_gathering_assignments
        WHERE gathering_type_id = ?
      `, [newGatheringId, req.user.id, req.user.church_id, id]);
      
      return newGatheringId;
    });
    
    // Get the new gathering details
    const newGathering = await Database.query(`
      SELECT gt.id, gt.name, gt.description, gt.day_of_week, gt.start_time, gt.frequency,
             gt.attendance_type, gt.custom_schedule, gt.kiosk_enabled, gt.leader_checkin_enabled, gt.individual_mode, gt.requires_background_check, gt.is_active, gt.created_at,
             COUNT(DISTINCT gl.individual_id) as member_count
      FROM gathering_types gt
      LEFT JOIN gathering_lists gl ON gt.id = gl.gathering_type_id
      WHERE gt.id = ? AND gt.church_id = ?
      GROUP BY gt.id
    `, [result, req.user.church_id]);
    
    res.status(201).json({
      message: 'Gathering duplicated successfully.',
      gathering: newGathering[0]
    });
    
  } catch (error) {
    console.error('Duplicate gathering error:', error);
    res.status(500).json({ error: 'Failed to duplicate gathering.' });
  }
});

// Delete gathering type (Admin only)
router.delete('/:id', requireRole(['admin']), auditLog('DELETE_GATHERING_TYPE'), async (req, res) => {
  try {
    const { id } = req.params;
    
    // Admins may manage any gathering in their church, regardless of who created it.
    const gathering = await Database.query(
      'SELECT id FROM gathering_types WHERE id = ? AND church_id = ?',
      [id, req.user.church_id]
    );
    
    if (gathering.length === 0) {
      return res.status(404).json({ error: 'Gathering not found or access denied.' });
    }
    
    // Delete gathering lists (member associations)
    await Database.query('DELETE FROM gathering_lists WHERE gathering_type_id = ? AND church_id = ?', [id, req.user.church_id]);
    
    // Delete user assignments
    await Database.query('DELETE FROM user_gathering_assignments WHERE gathering_type_id = ? AND church_id = ?', [id, req.user.church_id]);
    
    // Delete the gathering type
    await Database.query('DELETE FROM gathering_types WHERE id = ? AND church_id = ?', [id, req.user.church_id]);
    
    res.json({ message: 'Gathering deleted successfully.' });
  } catch (error) {
    console.error('Delete gathering error:', error);
    res.status(500).json({ error: 'Failed to delete gathering.' });
  }
});

module.exports = router; 
