'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const Database = require('../config/database');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const email = require('../utils/email');
const sms = require('../utils/sms');
const logger = require('../config/logger');
logger.exceptions?.unhandle();
logger.rejections?.unhandle();

const person = { firstName: 'June', lastName: 'Park', role: 'attendance_taker', email: 'june@example.com' };

async function withUsers(t, exercise) {
  t.mock.method(email, 'sendInvitationEmail', async () => ({ success: true }));
  t.mock.method(sms, 'sendInvitationSMS', async () => ({ success: true }));
  const saved = { JWT_SECRET: process.env.JWT_SECRET, BREVO_API_KEY: process.env.BREVO_API_KEY, NODE_ENV: process.env.NODE_ENV };
  Object.assign(process.env, { JWT_SECRET: 'invitation-test-secret', BREVO_API_KEY: 'test', NODE_ENV: 'development' });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return withTestChurchDb(async churchId => {
    Database.ensureChurch(churchId, 'Test Church');
    Database.approveChurch(churchId, true);
    const db = Database.getChurchDb(churchId);
    const admin = db.prepare("INSERT INTO users (church_id, email, role) VALUES (?, 'admin@example.com', 'admin')").run(churchId).lastInsertRowid;
    const app = express();
    app.use(express.json());
    for (const route of ['users', 'invitations', 'contacts', 'auth']) {
      delete require.cache[require.resolve('./' + route)];
      app.use('/' + route, require('./' + route));
    }
    const server = await new Promise((resolve, reject) => {
      const listener = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(listener));
      listener.once('error', reject);
    });
    async function request(method, path, data, userId = admin) {
      const res = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId, churchId }, process.env.JWT_SECRET) },
        body: JSON.stringify(data),
      });
      return { status: res.status, body: await res.json() };
    }
    try {
      await exercise({ request, db, churchId, admin });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
}

test('an admin can delete a pending invite and invite the same contacts with fresh access', t => withUsers(t, async ({ request, db, churchId }) => {
  const mobile = '+61412345678';
  const gathering = db.prepare("INSERT INTO gathering_types (church_id, name) VALUES (?, 'Sunday')").run(churchId).lastInsertRowid;
  const invite = { ...person, mobileNumber: mobile, role: 'coordinator', gatheringIds: [gathering] };
  assert.equal((await request('POST', '/invitations/send', invite)).status, 200);
  const oldId = Database.lookupChurchByEmail(person.email).user_id;
  db.prepare("INSERT INTO otc_codes (church_id, contact_identifier, contact_type, code, expires_at) VALUES (?, ?, 'sms', '123456', datetime('now','+5 minutes'))").run(churchId, mobile);
  assert.equal((await request('DELETE', '/users/' + oldId)).status, 200);
  assert.equal((await request('POST', '/invitations/send', { ...person, mobileNumber: '0412 345 678' })).status, 200);
  const current = Database.lookupChurchByMobile(mobile);
  assert.notEqual(current.user_id, oldId);
  assert.equal(current.user_id, Database.lookupChurchByEmail(person.email).user_id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM user_gathering_assignments WHERE user_id = ?').get(current.user_id).n, 0);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(current.user_id).role, 'attendance_taker');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM otc_codes').get().n, 0);
  assert.equal((await request('GET', '/invitations/pending')).body.invitations.length, 1);
  assert.equal((await request('POST', '/invitations/send', person)).status, 409);
}));

test('direct add recovers a previously deactivated pending account and registers OTC login', t => withUsers(t, async ({ request, db, churchId }) => {
  const mobile = '+61412345678';
  const old = db.prepare("INSERT INTO users (church_id, mobile_number, is_invited, is_active) VALUES (?, ?, 1, 0)").run(churchId, mobile);
  Database.registerUserLookup(old.lastInsertRowid, null, mobile, churchId);
  const result = await request('POST', '/users', { firstName: 'June', lastName: 'Park', role: 'attendance_taker', mobileNumber: mobile });
  assert.equal(result.status, 201);
  assert.equal(result.body.user.primaryContactMethod, 'sms');
  assert.deepEqual(Database.lookupAllChurchesByMobile(mobile).map(row => row.user_id), [result.body.userId]);
  const fresh = await request('POST', '/users', { ...person, email: 'june+roster@gmail.com' });
  assert.equal(fresh.status, 201);
  assert.equal(Database.lookupChurchByEmail('june+roster@gmail.com')?.user_id, fresh.body.userId);
  assert.equal((await request('POST', '/auth/request-code', { contact: 'june+roster@gmail.com' })).status, 200);
}));

test('cancelling an invitation disables its pending login, and resending uses the login page', t => withUsers(t, async ({ request, db }) => {
  const result = await request('POST', '/invitations/send', person);
  assert.equal(result.status, 200);
  const invitation = db.prepare('SELECT id FROM user_invitations').get();
  assert.equal((await request('POST', '/invitations/resend/' + invitation.id)).status, 200);
  assert.match(email.sendInvitationEmail.mock.calls.at(-1).arguments[4], /\/login$/);
  assert.equal((await request('DELETE', '/invitations/' + invitation.id)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM users WHERE email = ? AND is_active = 1').get(person.email).n, 0);
  assert.equal((await request('POST', '/users', person)).status, 201);
}));

test('the first OTC login closes the invitation even without gathering assignments', t => withUsers(t, async ({ request, db }) => {
  assert.equal((await request('POST', '/invitations/send', person)).status, 200);
  const { invitations } = (await request('GET', '/invitations/pending')).body;
  assert.equal(invitations.length, 1);
  assert.equal((await request('POST', '/auth/request-code', { contact: person.email })).status, 200);
  assert.equal((await request('POST', '/auth/verify-code', { contact: person.email, code: '000000' })).status, 200);
  assert.equal((await request('GET', '/invitations/pending')).body.invitations.length, 0);
  assert.equal((await request('DELETE', '/invitations/' + invitations[0].id)).status, 404);
  assert.equal(db.prepare('SELECT accepted FROM user_invitations WHERE id = ?').get(invitations[0].id).accepted, 1);
}));

test('a failed assignment rolls back account and login routing before any notification', t => withUsers(t, async ({ request, db }) => {
  const result = await request('POST', '/invitations/send', { ...person, gatheringIds: [999] });
  assert.equal(result.status, 400);
  assert.equal(email.sendInvitationEmail.mock.callCount(), 0);
  assert.equal(Database.lookupChurchByEmail(person.email), null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM user_invitations').get().n, 0);
}));

test('active, previously used, ambiguous and coordinator-deactivated matches stay protected', t => withUsers(t, async ({ request, db, churchId }) => {
  const add = db.prepare('INSERT INTO users (church_id, email, mobile_number, role, is_active, is_invited, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?)');
  const coord = add.run(churchId, 'coord@example.com', null, 'coordinator', 1, null).lastInsertRowid;
  add.run(churchId, 'Existing@example.com', null, 'attendance_taker', 1, null);
  add.run(churchId, 'used@example.com', null, 'attendance_taker', 0, '2026-01-01');
  add.run(churchId, person.email, null, 'attendance_taker', 0, null);
  add.run(churchId, null, '+61412345678', 'attendance_taker', 0, null);
  for (const data of [{ email: 'existing@example.com' }, { email: 'used@example.com' }, { mobileNumber: '+61412345678' }]) {
    assert.equal((await request('POST', '/invitations/send', { ...person, ...data })).status, 409);
  }
  assert.equal((await request('POST', '/invitations/send', person, coord)).status, 409);
}));

test('contact conversion uses the same pending-account recovery and normalized login contacts', t => withUsers(t, async ({ request, db, churchId }) => {
  db.prepare('INSERT INTO users (church_id, email, is_invited, is_active) VALUES (?, ?, 1, 0)').run(churchId, person.email);
  const contact = db.prepare("INSERT INTO contacts (church_id, first_name, last_name, email, mobile_number) VALUES (?, 'June', 'Park', ?, '0412 345 678')").run(churchId, person.email);
  const result = await request('POST', '/contacts/' + contact.lastInsertRowid + '/convert-to-user', { role: person.role });
  assert.equal(result.status, 200);
  assert.equal(Database.lookupChurchByMobile('+61412345678')?.user_id, result.body.user.id);
}));

test('failed notification delivery leaves a usable account and gives the inviter a warning', t => withUsers(t, async ({ request }) => {
  delete process.env.BREVO_API_KEY;
  const result = await request('POST', '/invitations/send', person);
  assert.equal(result.status, 200);
  assert.match(result.body.deliveryWarning, /email/i);
  assert.ok(Database.lookupChurchByEmail(person.email));
}));

test('an admin assigning a gathering before first login can still delete and reinvite the pending user', t => withUsers(t, async ({ request, db, churchId }) => {
  const result = await request('POST', '/users', person);
  const id = result.body.userId;
  const gathering = db.prepare("INSERT INTO gathering_types (church_id, name) VALUES (?, 'Sunday')").run(churchId).lastInsertRowid;
  assert.equal((await request('POST', '/users/' + id + '/gatherings', { gatheringIds: [gathering] })).status, 200);
  assert.equal((await request('DELETE', '/users/' + id)).status, 200);
  assert.equal((await request('POST', '/invitations/send', person)).status, 200);
}));

test('a reclaimed email leaves the other contact on the old deactivated account', t => withUsers(t, async ({ request, db, churchId }) => {
  const mobile = '+61412345678';
  const old = db.prepare("INSERT INTO users (church_id, email, mobile_number, is_invited, is_active) VALUES (?, ?, ?, 1, 0)").run(churchId, person.email, mobile);
  Database.registerUserLookup(old.lastInsertRowid, person.email, mobile, churchId);
  assert.equal((await request('POST', '/users', person)).status, 201);
  assert.deepEqual(db.prepare('SELECT email, mobile_number, is_active FROM users WHERE id = ?').get(old.lastInsertRowid),
    { email: null, mobile_number: mobile, is_active: 0 });
  assert.equal(Database.lookupChurchByMobile(mobile)?.user_id, old.lastInsertRowid);
}));

test('simultaneous add and invite create one login and leave other churches untouched', t => withUsers(t, async ({ request }) => {
  Database.ensureChurch('other', 'Other church');
  Database.registerUserLookup(2, person.email, null, 'other');
  const results = await Promise.all([request('POST', '/invitations/send', person), request('POST', '/users', person)]);
  assert.equal(results.filter(r => r.status === 409).length, 1);
  assert.equal(results.filter(r => [200, 201].includes(r.status)).length, 1);
  const lookups = Database.lookupAllChurchesByEmail(person.email);
  assert.equal(lookups.length, 2);
  assert.equal(lookups.filter(r => r.church_id === 'other' && r.user_id === 2).length, 1);
}));

test('a registry row left by an earlier failed invite is cleared when its user ID is allocated', t => withUsers(t, async ({ request, churchId, admin }) => {
  Database.registerUserLookup(admin + 1, 'stale@example.com', null, churchId);
  assert.equal((await request('POST', '/users', person)).status, 201);
  assert.equal(Database.lookupChurchByEmail('stale@example.com'), null);
}));

test('a write failure after allocating the account rolls back legacy contact recovery and login routing', t => withUsers(t, async ({ request, db, churchId }) => {
  const old = db.prepare('INSERT INTO users (church_id, email, is_invited, is_active) VALUES (?, ?, 1, 0)').run(churchId, person.email);
  Database.registerUserLookup(old.lastInsertRowid, person.email, null, churchId);
  db.exec("CREATE TRIGGER fail_invite BEFORE INSERT ON user_invitations BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END");
  assert.equal((await request('POST', '/invitations/send', person)).status, 500);
  assert.deepEqual(db.prepare('SELECT id, is_active FROM users WHERE email = ?').all(person.email), [{ id: old.lastInsertRowid, is_active: 0 }]);
  assert.equal(Database.lookupChurchByEmail(person.email).user_id, old.lastInsertRowid);
  assert.equal(email.sendInvitationEmail.mock.callCount(), 0);
}));

test('migration links a legacy pending invitation only when the account and invitation are unambiguous', async () => {
  await withTestChurchDb(async churchId => {
    const db = Database.getChurchDb(churchId);
    db.exec('DROP INDEX idx_inv_user');
    db.exec('ALTER TABLE user_invitations DROP COLUMN user_id');
    const add = db.prepare("INSERT INTO users (church_id, email, is_invited, first_name, last_name) VALUES (?, ?, 1, 'June', 'Park')");
    const invite = db.prepare("INSERT INTO user_invitations (church_id, email, role, first_name, last_name, invitation_token) VALUES (?, ?, 'attendance_taker', 'June', 'Park', ?)");
    const user = add.run(churchId, person.email).lastInsertRowid;
    invite.run(churchId, person.email, 'unique');
    add.run(churchId, 'shared@example.com');
    invite.run(churchId, 'shared@example.com', 'ambiguous-one');
    invite.run(churchId, 'shared@example.com', 'ambiguous-two');
    db.exec("UPDATE users SET created_at = '2026-01-01 10:00:00'");
    db.exec("UPDATE user_invitations SET created_at = '2026-01-01 10:00:00'");
    Database.closeChurchDb(churchId);
    const migrated = Database.getChurchDb(churchId);
    assert.deepEqual(migrated.prepare('SELECT user_id FROM user_invitations ORDER BY id').all(), [{ user_id: user }, { user_id: null }, { user_id: null }]);
    assert.equal(Database.lookupChurchByEmail(person.email)?.user_id, user);
  });
});

test('a fresh account clears leftover login codes for its own contacts', t => withUsers(t, async ({ request, db, churchId }) => {
  const insert = db.prepare("INSERT INTO otc_codes (church_id, contact_identifier, contact_type, code, expires_at) VALUES (?, ?, 'email', '123456', datetime('now','+5 minutes'))");
  insert.run(churchId, person.email);
  insert.run(churchId, 'other@example.com');
  assert.equal((await request('POST', '/users', person)).status, 201);
  assert.deepEqual(db.prepare('SELECT contact_identifier FROM otc_codes').all(), [{ contact_identifier: 'other@example.com' }]);
}));

test('an SMS-only resend uses current account details and only the original coordinator or an admin can manage it', t => withUsers(t, async ({ request, db, churchId }) => {
  const add = db.prepare("INSERT INTO users (church_id, email, role) VALUES (?, ?, 'coordinator')");
  const owner = add.run(churchId, 'owner@example.com').lastInsertRowid;
  const peer = add.run(churchId, 'peer@example.com').lastInsertRowid;
  const result = await request('POST', '/invitations/send', { ...person, email: '', mobileNumber: '+61412345678' }, owner);
  assert.equal(result.status, 200);
  const invite = db.prepare('SELECT id, user_id FROM user_invitations').get();
  assert.equal((await request('PUT', '/users/' + invite.user_id, { mobileNumber: '+61412345679' })).status, 200);
  assert.equal((await request('POST', '/invitations/resend/' + invite.id, {}, peer)).status, 403);
  assert.equal((await request('DELETE', '/invitations/' + invite.id, undefined, peer)).status, 403);
  assert.equal((await request('POST', '/invitations/resend/' + invite.id, {}, owner)).status, 200);
  assert.equal(email.sendInvitationEmail.mock.callCount(), 0);
  assert.equal(sms.sendInvitationSMS.mock.calls.at(-1).arguments[0], '+61412345679');
  assert.match(sms.sendInvitationSMS.mock.calls.at(-1).arguments[4], /\/login$/);
  assert.equal((await request('DELETE', '/invitations/' + invite.id, undefined, owner)).status, 200);
  assert.equal((await request('POST', '/invitations/send', { ...person, email: '', mobileNumber: '+61412345679' }, owner)).status, 200);
}));
