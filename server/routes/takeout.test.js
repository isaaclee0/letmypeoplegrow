const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const AdmZip = require('adm-zip');
const Database = require('../config/database');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const takeoutRouter = require('./takeout');
const mail = require('../utils/email');

test('data export filename uses the church-local calendar date', () => {
  assert.equal(
    takeoutRouter.exportFilename('Australia/Hobart', new Date('2026-08-13T14:30:00Z')),
    'church-data-export-2026-08-14.zip',
  );
});

test('an admin downloads their church CSVs as a ZIP with credentials redacted', async (t) => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'takeout-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  await withTestChurchDb(async (churchId) => {
    Database.ensureChurch(churchId, 'Export church');
    Database.approveChurch(churchId, true);
    const { insertId } = await Database.query(
      "INSERT INTO users (church_id, email, role) VALUES (?, ?, 'admin')", [churchId, 'admin@example.test'],
    );
    const otherChurch = churchId + '_other';
    Database.ensureChurch(otherChurch, 'Another church');
    await Database.queryForChurch(otherChurch,
      'INSERT INTO users (church_id, email) VALUES (?, ?)', [otherChurch, 'other@example.test'],
    );
    await Database.query(
      'INSERT INTO user_preferences (church_id, user_id, preference_key, preference_value) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
      [churchId, insertId, 'theme', 'dark', churchId, insertId, 'planning_center_tokens', 'test-credential'],
    );

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/takeout', takeoutRouter);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const token = jwt.sign({ userId: insertId, churchId }, process.env.JWT_SECRET);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/takeout/export`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/zip/);
    const zip = new AdmZip(Buffer.from(await response.arrayBuffer()));
    const users = zip.readAsText('users.csv');
    assert.ok(users.includes('admin@example.test'));
    assert.ok(!users.includes('other@example.test'));
    const preferences = zip.readAsText('user_preferences.csv');
    assert.ok(preferences.includes('dark'));
    assert.ok(!preferences.includes('test-credential'));

    let rejected = true;
    let received;
    const backup = t.mock.method(mail, 'sendChurchBackup', async (recipients, name, link) => {
      assert.deepEqual(recipients, ['admin@example.test']);
      received = link;
      if (rejected) throw Object.assign(new Error('Provider unavailable'), { status: 502 });
    });
    const remove = confirmChurchName => fetch(`http://127.0.0.1:${server.address().port}/api/takeout/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmChurchName }),
    });
    assert.equal((await remove('wrong name')).status, 400);
    assert.equal(backup.mock.callCount(), 0);
    assert.equal((await remove('Test Church')).status, 502);
    assert.ok(Database.isChurchApproved(churchId));
    rejected = false;
    const deleted = await remove('Test Church');
    assert.equal(deleted.status, 200);
    assert.match(deleted.headers.get('set-cookie'), /authToken=;/);
    assert.deepEqual(Database.listChurches().map(c => c.church_id), [otherChurch]);

    // Follow the emailed link through its public form, after the login is gone.
    const url = new URL(received.url);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(origin + url.pathname);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    const html = await page.text();
    assert.ok(!html.includes(url.hash.slice(1)));
    const input = {};
    const button = { disabled: true };
    const elements = { input, button, '#details': {} };
    vm.runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1], {
      location: { hash: url.hash }, document: { querySelector: selector => elements[selector] },
    });
    assert.equal(button.disabled, false);
    assert.equal(input.value, url.hash.slice(1));
    const formAction = html.match(/<form method="post" action="([^"]+)">/)[1];
    const download = token => fetch(origin + formAction, { method: 'POST', body: new URLSearchParams({ token }) });
    for (let i = 0; i < 2; i++) {
      const file = await download(input.value);
      assert.equal(file.status, 200);
      assert.match(file.headers.get('cache-control'), /no-store/);
      assert.match(file.headers.get('content-disposition'), /attachment.*\.zip/);
      assert.equal(new AdmZip(Buffer.from(await file.arrayBuffer())).readAsText('users.csv'), users);
    }
    const nonce = input.value.split('.')[1];
    assert.equal((await download(`${received.expiresAt + 1}.${nonce}`)).status, 404);
    assert.equal((await download('invalid')).status, 404);
    const clock = t.mock.method(Date, 'now', () => received.expiresAt);
    try { assert.equal((await download(input.value)).status, 404); } finally { clock.mock.restore(); }
  });
});
