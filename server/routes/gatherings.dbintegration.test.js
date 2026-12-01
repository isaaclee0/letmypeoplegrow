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
