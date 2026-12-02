const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const Database = require('../config/database');
const { backupAndDeleteChurch } = require('./churchDeletion');
const { downloadPath, pruneDeletionArchives } = require('./deletionArchives');

const DAY = 24 * 60 * 60 * 1000;

test('published archives are private on disk, reusable for 30 days and removable after a restart', async () => {
  await withTestChurchDb(async id => {
    Database.ensureChurch(id, 'Retention test');
    Database.getChurchDb(id).prepare("INSERT INTO users (church_id, role, email) VALUES (?, 'admin', 'admin@example.test')").run(id);
    const started = Date.now();
    let archive;
    await backupAndDeleteChurch(id, { sendBackup: async (_recipients, _name, link) => { archive = link; } });
    assert.ok(archive.expiresAt >= started + 30 * DAY);
    assert.ok(archive.expiresAt <= Date.now() + 30 * DAY);
    const token = new URL(archive.url).hash.slice(1);
    const file = downloadPath(token);
    const dir = path.dirname(file);
    assert.ok(!file.includes(token.split('.')[1]));
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    Database.closeAll();
    const oldPartial = path.join(dir, `${started}-${'a'.repeat(32)}.partial`);
    const newPartial = path.join(dir, `${archive.expiresAt}-${'b'.repeat(32)}.partial`);
    await fs.writeFile(oldPartial, 'interrupted');
    await fs.writeFile(newPartial, 'in progress');
    await pruneDeletionArchives(archive.expiresAt - 1);
    assert.ok((await fs.stat(file)).isFile());
    assert.equal(downloadPath(token, archive.expiresAt - 1), file);
    assert.equal(downloadPath(token, archive.expiresAt), null);
    await pruneDeletionArchives(archive.expiresAt);
    assert.deepEqual(await fs.readdir(dir), [path.basename(newPartial)]);
    await pruneDeletionArchives(archive.expiresAt);
  });
});

test('a storage failure stops deletion before any email is sent', async () => {
  await withTestChurchDb(async id => {
    Database.ensureChurch(id, 'Storage failure test');
    Database.getChurchDb(id).prepare("INSERT INTO users (church_id, role, email) VALUES (?, 'admin', 'admin@example.test')").run(id);
    await fs.writeFile(path.join(process.env.CHURCH_DATA_DIR, 'deletion-exports'), 'occupied');
    await assert.rejects(backupAndDeleteChurch(id, { sendBackup: assert.fail }), { code: 'EEXIST' });
    assert.ok(Database.listChurches().some(church => church.church_id === id));
    assert.ok((await fs.stat(Database.churchDatabasePath(id))).isFile());
  });
});

test('deletion requires the complete ZIP to still exist after the message is sent', async () => {
  await withTestChurchDb(async id => {
    Database.ensureChurch(id, 'Archive availability');
    Database.getChurchDb(id).prepare("INSERT INTO users (church_id, role, email) VALUES (?, 'admin', 'admin@example.test')").run(id);
    await assert.rejects(backupAndDeleteChurch(id, { sendBackup: async (_recipients, _name, link) => {
      await fs.unlink(downloadPath(new URL(link.url).hash.slice(1)));
    } }), { status: 503 });
    assert.ok(Database.listChurches().some(church => church.church_id === id));
  });
});

test('a ZIP larger than the former attachment limit can be downloaded after deletion', async () => {
  await withTestChurchDb(async id => {
    Database.ensureChurch(id, 'Large export');
    const db = Database.getChurchDb(id);
    db.prepare("INSERT INTO users (church_id, role, email) VALUES (?, 'admin', 'admin@example.test')").run(id);
    db.prepare("INSERT INTO ai_chat_conversations (id, church_id, user_id, title) VALUES (1, ?, 1, 'Test conversation')").run(id);
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 80)
      INSERT INTO ai_chat_messages (conversation_id, role, content)
      SELECT 1, 'user', hex(randomblob(262144)) FROM seq`);
    let link;
    await backupAndDeleteChurch(id, { sendBackup: async (_recipients, _name, backup) => { link = backup.url; } });
    assert.ok(link.length < 300);
    const stat = await fs.stat(downloadPath(new URL(link).hash.slice(1)));
    assert.ok(stat.size > 20_000_000);
    assert.ok(!Database.listChurches().some(church => church.church_id === id));
  });
});
