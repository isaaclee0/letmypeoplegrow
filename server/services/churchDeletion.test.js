const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Writable } = require('node:stream');
const AdmZip = require('adm-zip');
const Database = require('../config/database');
const { withTestChurchDb } = require('../test-helpers/testChurchDb');
const { backupAndDeleteChurch } = require('./churchDeletion');
const { downloadPath } = require('./deletionArchives');
const { streamChurchExport } = require('./churchExport');

async function withOrg(run) {
  await withTestChurchDb(async churchId => {
    Database.ensureChurch(churchId, 'Test Church');
    const db = Database.getChurchDb(churchId);
    db.prepare("INSERT INTO users (church_id, email, role) VALUES (?, 'first@example.test', 'admin')").run(churchId);
    Database.registerUserLookup(1, 'first@example.test', null, churchId);
    await run(churchId, db);
  });
}

test('deletion emails the same CSVs as the download to all and only active church admins before removal', async () => {
  await withOrg(async (id, db) => {
    const add = db.prepare('INSERT INTO users (church_id, email, role, is_active) VALUES (?, ?, ?, ?)');
    add.run(id, 'SECOND@example.test', 'admin', 1);
    add.run(id, 'former@example.test', 'admin', 0);
    add.run(id, 'coord@example.test', 'coordinator', 1);
    Database.ensureChurch('elsewhere', 'Other Church');
    Database.getChurchDb('elsewhere').prepare("INSERT INTO users (church_id, email, role) VALUES (?, ?, 'admin')").run('elsewhere', 'other@example.test');
    db.prepare("INSERT INTO contacts (church_id, first_name, last_name) VALUES (?, 'Known', 'Caregiver')").run(id);
    db.prepare("INSERT INTO user_preferences (church_id, user_id, preference_key, preference_value) VALUES (?, 1, 'ai_config', ?)").run(id, '{"api_key":"private-key","provider":"example-ai"}');
    db.prepare("INSERT INTO user_invitations (church_id, first_name, last_name, role, invitation_token, expires_at) VALUES (?, 'Future', 'User', 'admin', 'private-invite', '2100-01-01')").run(id);
    Database.getRegistryDb().prepare("INSERT INTO organisation_referrals (church_id, invited_by, referrer_name, email, attempt_id) VALUES (?, 1, 'Admin', 'referral@example.test', 'internal')").run(id);
    // Rebuildable Planning Center caches: the directory names people who were
    // never in this church's records, so it is not part of the export.
    db.prepare("INSERT INTO planning_center_directory (church_id, external_person_id, first_name, last_name, fetched_at) VALUES (?, 'pco-1', 'Directory', 'Only', '2026-12-01')").run(id);
    db.prepare("INSERT INTO people_sync_source_members (church_id, provider, batch_id, external_person_id, recorded_at) VALUES (?, 'planning_center', 1, 'pco-1', '2026-12-01')").run(id);

    const chunks = [];
    await streamChurchExport(id, new Writable({ write(chunk, enc, done) { chunks.push(chunk); done(); } }));
    const download = new AdmZip(Buffer.concat(chunks));
    const sent = [];
    await backupAndDeleteChurch(id, { sendBackup: async (recipients, name, backup) => {
      assert.ok(Database.listChurches().some(c => c.church_id === id));
      assert.ok(fs.existsSync(db.name));
      assert.equal(name, 'Test Church');
      const link = new URL(backup.url);
      assert.equal(link.pathname, '/api/takeout/backup');
      assert.equal(Number(link.hash.slice(1).split('.')[0]), backup.expiresAt);
      assert.deepEqual(recipients, ['first@example.test', 'second@example.test']);
      const emailed = new AdmZip(downloadPath(link.hash.slice(1)));
      assert.deepEqual(emailed.getEntries().map(e => e.entryName), download.getEntries().map(e => e.entryName));
      for (const entry of download.getEntries()) assert.deepEqual(emailed.readFile(entry.entryName), entry.getData());
      assert.match(emailed.readAsText('user_preferences.csv'), /example-ai/);
      assert.match(emailed.readAsText('contacts.csv'), /Known,Caregiver/);
      assert.match(emailed.readAsText('organisation_referrals.csv'), /referral@example.test/);
      assert.match(emailed.readAsText('user_invitations.csv'), /Future,User/);
      for (const table of ['family_caregivers', 'engagement_tier_transitions', 'people_sync_runs', 'contact_notifications']) {
        assert.ok(emailed.getEntry(table + '.csv'));
      }
      const contents = emailed.getEntries().map(e => e.getData().toString()).join('\n');
      assert.doesNotMatch(contents, /private-key|private-invite|other@example.test|Directory,Only|pco-1/);
      assert.equal(emailed.getEntry('planning_center_directory.csv'), null);
      assert.equal(emailed.getEntry('people_sync_source_members.csv'), null);
      sent.push(recipients);
    } });
    assert.equal(sent.length, 1);
    assert.equal(fs.existsSync(db.name), false);
    assert.deepEqual(Database.listChurches().map(c => c.church_id), ['elsewhere']);
  });
});

test('missing recipients, partial export and unacknowledged email each keep the church and its logins', async () => {
  await withOrg(async (id, db) => {
    let attempts = 0;
    const sendBackup = async () => { attempts++; throw new Error('email rejected'); };
    const remove = () => backupAndDeleteChurch(id, { sendBackup });
    db.prepare('UPDATE users SET is_active = 0 WHERE church_id = ?').run(id);
    await assert.rejects(remove, /active organisation admin/);
    db.prepare('UPDATE users SET is_active = 1, email = NULL WHERE church_id = ?').run(id);
    await assert.rejects(remove, /valid email/);
    db.prepare("UPDATE users SET email = 'first@example.test' WHERE church_id = ?").run(id);
    db.exec('CREATE TABLE unreviewed_fields (church_id TEXT, confidential TEXT)');
    await assert.rejects(remove, /No church export policy/);
    assert.equal(attempts, 0);
    db.exec('DROP TABLE unreviewed_fields');
    await assert.rejects(remove, /email rejected/);
    assert.equal(attempts, 1);
    assert.equal(db.prepare('SELECT COUNT(*) FROM users WHERE church_id = ?').pluck().get(id), 1);
    assert.equal(Database.lookupAllChurchesByEmail('first@example.test')[0].church_id, id);
  });
});

test('concurrent deletion cannot send a second backup or remove a newer registry record', async () => {
  await withOrg(async (id, db) => {
    await assert.rejects(backupAndDeleteChurch(id, { sendBackup: async () => {
      await assert.rejects(backupAndDeleteChurch(id, { sendBackup: assert.fail }), { status: 409 });
      Database.approveChurch(id, true);
    } }), /changed during the export/);
    assert.ok(fs.existsSync(db.name));
    assert.ok(Database.isChurchApproved(id));
  });
});

test('foreign records are excluded from downloads and block deleting the file that contains them', async () => {
  await withOrg(async (id, db) => {
    db.prepare("INSERT INTO contacts (church_id, first_name, last_name) VALUES ('other', 'Private', 'Person')").run();
    const chunks = [];
    await streamChurchExport(id, new Writable({ write(chunk, enc, done) { chunks.push(chunk); done(); } }));
    assert.doesNotMatch(new AdmZip(Buffer.concat(chunks)).readAsText('contacts.csv'), /Private/);
    await assert.rejects(backupAndDeleteChurch(id, { sendBackup: assert.fail }), /outside this organisation/);
    assert.ok(fs.existsSync(db.name));
  });
});

test('an interrupted download releases its SQLite snapshot', async () => {
  await withOrg(async (id, db) => {
    const output = new Writable({ write(chunk, encoding, done) { done(new Error('download interrupted')); } });
    await assert.rejects(streamChurchExport(id, output), /download interrupted/);
    assert.doesNotThrow(() => db.pragma('wal_checkpoint(TRUNCATE)'));
  });
});
