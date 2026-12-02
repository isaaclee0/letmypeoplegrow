'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const Database = require('../config/database');
const logger = require('../config/logger');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const gatheringsRouter = require('./gatherings');
const attendanceRouter = require('./attendance');

logger.exceptions?.unhandle();
logger.rejections?.unhandle();

async function withRouteChurchDb(fn) {
  return withTestChurchDb(async () => {
    const churchId = `tst${Math.random().toString(36).slice(2, 12)}`;
    Database.getChurchDb(churchId);
    await Database.queryForChurch(
      churchId,
      `INSERT INTO church_settings (church_id, church_name) VALUES (?, 'Gatherings Route Test Church')`,
      [churchId],
    );
    return Database.setChurchContext(churchId, () => fn(churchId));
  });
}

async function seedAdmin(churchId, label) {
  const result = await Database.query(
    `INSERT INTO users (email, role, first_name, last_name, is_active, church_id)
     VALUES (?, 'admin', ?, 'Admin', 1, ?)`,
    [`${label}-${Math.random().toString(36).slice(2)}@example.com`, label, churchId],
  );
  return Number(result.insertId);
}

async function seedGathering(churchId, createdBy, name = 'Network Youth') {
  const result = await Database.query(
    `INSERT INTO gathering_types (name, attendance_type, created_by, church_id)
     VALUES (?, 'standard', ?, ?)`,
    [name, createdBy, churchId],
  );
  return Number(result.insertId);
}

async function startApp(churchId, userId) {
  Database.getRegistryDb().prepare(
    `INSERT INTO churches (church_id, church_name, is_approved) VALUES (?, 'Gatherings Test Church', 1)`,
  ).run(churchId);

  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'gatherings-route-test-secret';
  const token = jwt.sign({ userId, churchId }, process.env.JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use('/api/gatherings', gatheringsRouter);
  app.use('/api/attendance', attendanceRouter);
  app.use('/api/onboarding', require('./onboarding'));
  app.use('/api/individuals', require('./individuals'));
  app.use('/api/csv-import', require('./csv-import'));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    request: async (path, { method = 'GET', body, asUser = userId } = {}) => {
      const response = await fetch(`${baseUrl}/api${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${jwt.sign({ userId: asUser, churchId }, process.env.JWT_SECRET)}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    deleteGathering: async (gatheringId) => {
      const response = await fetch(`${baseUrl}/api/gatherings/${gatheringId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: response.status, body: await response.json() };
    },
    close: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => server.close(resolve));
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    },
  };
}

test('an admin can delete a gathering created by another admin in the same church', async () => {
  await withRouteChurchDb(async (churchId) => {
    const creatorId = await seedAdmin(churchId, 'Creator');
    const deletingAdminId = await seedAdmin(churchId, 'Deleting');
    const gatheringId = await seedGathering(churchId, creatorId);
    const app = await startApp(churchId, deletingAdminId);

    try {
      const response = await app.deleteGathering(gatheringId);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { message: 'Gathering deleted successfully.' });
      const remaining = await Database.query(
        'SELECT id FROM gathering_types WHERE id = ? AND church_id = ?',
        [gatheringId, churchId],
      );
      assert.deepEqual(remaining, []);
    } finally {
      await app.close();
    }
  });
});

test('offers the empty-roster tip only once per admin across empty standard gatherings', async () => {
  await withRouteChurchDb(async (churchId) => {
    const admin = await seedAdmin(churchId, 'First');
    const otherAdmin = await seedAdmin(churchId, 'Second');
    const empty = await seedGathering(churchId, admin);
    const other = await seedGathering(churchId, admin);
    const app = await startApp(churchId, admin);
    const claim = (id, asUser = admin) => app.request(`/gatherings/${id}/empty-roster-tip`, { method: 'POST', asUser });
    try {
      await Database.query("UPDATE gathering_types SET attendance_type = 'headcount' WHERE id = ? AND church_id = ?", [other, churchId]);
      assert.deepEqual((await claim(other)).body, { showTip: false });
      await Database.query("UPDATE gathering_types SET attendance_type = 'standard' WHERE id = ? AND church_id = ?", [other, churchId]);
      const visitor = await app.request(`/attendance/${other}/2026-12-01/visitor-details`, {
        method: 'POST', body: { familyName: 'Alex', notes: '', peopleType: 'local_visitor', people: [{ firstName: 'Alex', lastName: '', isChild: false }] },
      });
      assert.equal(visitor.status, 201, visitor.body.error);
      assert.deepEqual((await claim(other)).body, { showTip: false });

      const simultaneous = await Promise.all([claim(empty), claim(empty)]);
      assert.deepEqual(simultaneous.map(result => result.body.showTip).sort(), [false, true]);
      assert.deepEqual((await claim(await seedGathering(churchId, admin))).body, { showTip: false });
      assert.deepEqual((await claim(empty, otherAdmin)).body, { showTip: true });
      await Database.query("UPDATE users SET role = 'coordinator' WHERE id = ? AND church_id = ?", [otherAdmin, churchId]);
      assert.equal((await claim(empty, otherAdmin)).status, 403);
    } finally {
      await app.close();
    }
  });
});

test('Sunday visitor attendance belongs to the meeting and roster deferral belongs to the gathering', async () => {
  await withRouteChurchDb(async churchId => {
    const admin = await seedAdmin(churchId, 'Setup');
    const otherAdmin = await seedAdmin(churchId, 'Attendance');
    const app = await startApp(churchId, admin);
    try {
      const created = await app.request('/gatherings', { method: 'POST', body: {
        name: 'Sunday Gathering', attendanceType: 'standard', frequency: 'weekly', dayOfWeek: 'Sunday', startTime: '10:00',
      } });
      assert.equal(created.status, 201);
      const sunday = created.body.id;
      const meeting = `/attendance/${sunday}/2026-11-29`;
      const load = async (path, asUser = admin) => {
        const response = await app.request(path + '/full', { asUser });
        assert.equal(response.status, 200, response.body.error);
        return response.body;
      };
      await app.request(`/gatherings/${sunday}/empty-roster-tip`, { method: 'POST' });
      assert.equal((await load(meeting)).regularRosterDeferred, false);
      await Database.query('UPDATE church_settings SET onboarding_version = 2 WHERE church_id = ?', [churchId]);
      const skipped = await app.request('/onboarding/guided-progress', { method: 'PUT', body: {
        state: { step: 'invite', lastGatheringId: sunday }, deferRosterGatheringIds: [sunday],
      } });
      assert.equal(skipped.status, 200);
      assert.equal((await load(meeting)).hasRecordedAttendance, false);
      const added = await app.request(meeting + '/visitor-details', { method: 'POST', body: {
        familyName: 'Testwood, Alex and Jamie', notes: '', peopleType: 'local_visitor',
        people: ['Alex', 'Jamie'].map(firstName => ({ firstName, lastName: 'Testwood', isChild: false })),
      } });
      assert.equal(added.status, 201, added.body.error);
      for (const asUser of [admin, otherAdmin]) {
        const result = await load(meeting, asUser);
        assert.equal(result.regularRosterDeferred, true);
        assert.equal(result.hasRecordedAttendance, true);
        assert.deepEqual(result.attendanceList, []);
        assert.equal(result.hasAssignedRegulars, false);
        assert.deepEqual(result.visitors.map(v => [v.name, v.present]), [['Alex Testwood', true], ['Jamie Testwood', true]]);
        assert.ok(result.visitors[0].familyId);
        assert.equal(result.visitors[0].familyId, result.visitors[1].familyId);
      }
      const next = await load(`/attendance/${sunday}/2026-12-06`);
      assert.equal(next.regularRosterDeferred, true);
      assert.equal(next.hasRecordedAttendance, false);
      assert.equal(next.visitors.filter(v => v.present).length, 0);
      assert.equal(next.recentVisitors.length, 2);

      // A later promotion changes today's roster, while the historical check-in stays a visitor.
      await Database.query("UPDATE individuals SET people_type = 'regular' WHERE id = ? AND church_id = ?", [next.recentVisitors[0].id, churchId]);
      const history = await load(meeting);
      assert.equal(history.hasAssignedRegulars, true);
      assert.deepEqual(history.attendanceList, []);
      assert.equal(history.visitors.filter(person => person.present).length, 2);

      const second = await seedGathering(churchId, admin);
      const secondMeeting = `/attendance/${second}/2026-12-06`;
      assert.equal((await load(secondMeeting)).regularRosterDeferred, false);
      const skip = (id, asUser) => app.request(`/gatherings/${id}/roster-deferral`, { method: 'PUT', asUser });
      const person = await app.request('/individuals', { method: 'POST', body: { firstName: 'Morgan', lastName: 'West' } });
      assert.equal(person.status, 201);
      const assign = await app.request(`/csv-import/mass-assign/${second}`, { method: 'POST', body: { individualIds: [person.body.id] } });
      assert.equal(assign.body.assigned, 1);
      const regular = await load(secondMeeting);
      assert.deepEqual(regular.attendanceList.map(p => [p.firstName, p.present]), [['Morgan', false]]);
      assert.equal(regular.hasRecordedAttendance, false);
      assert.equal(regular.hasAssignedRegulars, true);
      assert.equal((await skip(second, admin)).status, 409);
      assert.equal((await load(secondMeeting)).regularRosterDeferred, false);
    } finally {
      await app.close();
    }
  });
});

test('Attendance skip is limited to a roster manager and the selected accessible standard gathering', async () => {
  await withRouteChurchDb(async churchId => {
    const admin = await seedAdmin(churchId, 'Manager');
    const otherAdmin = await seedAdmin(churchId, 'Assistant');
    const second = await seedGathering(churchId, admin);
    const other = await seedGathering(churchId, admin);
    const app = await startApp(churchId, admin);
    const skip = (id, asUser) => app.request(`/gatherings/${id}/roster-deferral`, { method: 'PUT', asUser });
    try {
      await Database.query("UPDATE users SET role = 'coordinator' WHERE id = ? AND church_id = ?", [otherAdmin, churchId]);
      assert.equal((await skip(second, otherAdmin)).status, 403);
      await Database.query('INSERT INTO user_gathering_assignments (church_id, user_id, gathering_type_id) VALUES (?, ?, ?)', [churchId, otherAdmin, second]);
      assert.equal((await skip(second, otherAdmin)).status, 200);
      assert.equal((await skip(second, otherAdmin)).status, 200);
      assert.equal((await app.request(`/attendance/${other}/2026-12-06/full`)).body.regularRosterDeferred, false);
      await Database.query("UPDATE gathering_types SET attendance_type = 'headcount' WHERE id = ? AND church_id = ?", [other, churchId]);
      assert.equal((await skip(other, admin)).status, 409);
      await Database.query("UPDATE users SET role = 'attendance_taker' WHERE id = ? AND church_id = ?", [otherAdmin, churchId]);
      assert.equal((await skip(second, otherAdmin)).status, 403);
    } finally {
      await app.close();
    }
  });
});

test('attendance keeps the regular roster in Planning Center when People page editing is unlocked', async () => {
  await withRouteChurchDb(async churchId => {
    const admin = await seedAdmin(churchId, 'Roster');
    const id = await seedGathering(churchId, admin);
    const app = await startApp(churchId, admin);
    try {
      await Database.query("UPDATE people_sync_settings SET authority_provider = 'planning_center', people_editing_locked = 0 WHERE church_id = ?", [churchId]);
      const prefix = `/attendance/${id}/2026-12-06`;
      const full = await app.request(prefix + '/full');
      assert.equal(full.status, 200);
      assert.equal(full.body.rosterManagedBy, 'planning_center');
      const blocked = await app.request(prefix + '/regulars', { method: 'POST', body: { people: [{ firstName: 'Local', lastName: 'Regular' }] } });
      assert.equal(blocked.status, 403);
      await Database.query("UPDATE people_sync_settings SET authority_provider = 'elvanto' WHERE church_id = ?", [churchId]);
      assert.equal((await app.request(prefix + '/full')).body.rosterManagedBy, null);
    } finally {
      await app.close();
    }
  });
});

for (const role of ['admin', 'attendance_taker']) {
  test(`custom daily headcount schedules survive loading attendance and reloading gatherings for ${role}`, async () => {
    await withRouteChurchDb(async (churchId) => {
      const userId = await seedAdmin(churchId, 'Headcount');
      const app = await startApp(churchId, userId);
      const customSchedule = {
        type: 'recurring',
        startDate: '2026-10-09',
        endDate: '2026-10-16',
        pattern: { frequency: 'daily', interval: 2 },
      };

      try {
        const created = await app.request('/gatherings', {
          method: 'POST',
          body: { name: 'Daily headcount', attendanceType: 'headcount', customSchedule },
        });
        assert.equal(created.status, 201);
        const gatheringId = created.body.id;
        const regular = await app.request('/gatherings', {
          method: 'POST',
          body: {
            name: 'Weekly attendance', attendanceType: 'standard',
            dayOfWeek: 'Sunday', startTime: '10:00', frequency: 'weekly',
          },
        });
        assert.equal(regular.status, 201);
        await Database.query('UPDATE users SET role = ? WHERE id = ? AND church_id = ?', [role, userId, churchId]);

        const before = await Database.query(
          'SELECT custom_schedule FROM gathering_types WHERE id = ? AND church_id = ?',
          [gatheringId, churchId],
        );
        assert.deepEqual(JSON.parse(before[0].custom_schedule), customSchedule);

        const attendance = await app.request(`/attendance/headcount/${gatheringId}/2026-10-09?mode=combined`);
        assert.equal(attendance.status, 200);

        const after = await Database.query(
          'SELECT custom_schedule FROM gathering_types WHERE id = ? AND church_id = ?',
          [gatheringId, churchId],
        );
        assert.deepEqual(after, before, 'loading headcount attendance must not change the saved schedule');

        for (let reload = 0; reload < 2; reload++) {
          const gatherings = await app.request('/gatherings');
          assert.equal(gatherings.status, 200);
          const gathering = gatherings.body.gatherings.find(({ id }) => id === gatheringId);
          assert.equal(gathering.attendanceType, 'headcount');
          assert.deepEqual(gathering.customSchedule, customSchedule);
          const weekly = gatherings.body.gatherings.find(({ id }) => id === regular.body.id);
          assert.equal(weekly.customSchedule, null);
          assert.equal(weekly.dayOfWeek, 'Sunday');
          assert.equal(weekly.frequency, 'weekly');
        }
      } finally {
        await app.close();
      }
    });
  });
}
