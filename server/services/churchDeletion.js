const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const isEmail = require('validator/lib/isEmail');
const Database = require('../config/database');
const { getRegistryRecords, withChurchSnapshot } = require('./churchExport');
const { publishDeletionArchive } = require('./deletionArchives');
const mail = require('../utils/email');

function retireChurch({ db, churchId, records }, exportedFile) {
  const registry = Database.getRegistryDb();
  const staged = [];
  try {
    registry.transaction(() => {
      // A restore can replace the file while the mail provider is responding.
      const currentFile = fs.statSync(db.name);
      if (currentFile.ino !== exportedFile.ino || currentFile.dev !== exportedFile.dev) {
        throw Object.assign(new Error('The church database was replaced during the export. Retry deletion to back up the current database.'), { status: 409 });
      }
      if (JSON.stringify(getRegistryRecords(churchId)) !== JSON.stringify(records)) {
        throw Object.assign(new Error('Organisation registration details changed during the export. Retry deletion to send the updated backup.'), { status: 409 });
      }
      registry.prepare('DELETE FROM user_lookup WHERE church_id = ?').run(churchId);
      registry.prepare('DELETE FROM churches WHERE church_id = ?').run(churchId);
      Database.closeChurchDb(churchId);
      const suffix = '.deleting-' + randomUUID();
      for (const ext of ['', '-wal', '-shm']) {
        const original = db.name + ext;
        if (ext && !fs.existsSync(original)) continue;
        fs.renameSync(original, original + suffix);
        staged.push([original, original + suffix]);
      }
    }).immediate();
  } catch (error) {
    for (const [original, temporary] of staged.reverse()) fs.renameSync(temporary, original);
    throw error;
  }
  for (const [, temporary] of staged) fs.unlinkSync(temporary);
}

async function backupAndDeleteChurch(churchId, { confirmChurchName, sendBackup = mail.sendChurchBackup } = {}) {
  try {
    await withChurchSnapshot(churchId, true, async snapshot => {
      const { db, records } = snapshot;
      const exportedFile = fs.statSync(db.name);
      const settings = db.prepare('SELECT church_name FROM church_settings WHERE church_id = ? OR church_id IS NULL LIMIT 1').get(churchId);
      if (confirmChurchName !== undefined && (!settings || confirmChurchName.trim() !== settings.church_name.trim())) {
        throw Object.assign(new Error('Church name does not match. Type the exact church name to confirm deletion.'), { status: 400 });
      }

      const admins = db.prepare("SELECT email FROM users WHERE church_id = ? AND role = 'admin' AND is_active = 1 ORDER BY id").all(churchId);
      if (!admins.length || admins.some(admin => !isEmail(admin.email?.trim() || ''))) {
        throw Object.assign(new Error('Deletion requires an active organisation admin and a valid email address for every active admin.'), { status: 409 });
      }
      const recipients = [...new Set(admins.map(admin => admin.email.trim().toLowerCase()))];
      const archive = await publishDeletionArchive(snapshot);
      const churchName = settings?.church_name || records.churches[0].church_name;
      // Keep a published link valid even if a later batch of emails fails.
      await sendBackup(recipients, churchName, archive.link);
      const saved = fs.statSync(archive.file, { throwIfNoEntry: false });
      if (!saved?.isFile() || !archive.bytes || saved.size !== archive.bytes || archive.link.expiresAt <= Date.now()) {
        throw Object.assign(new Error('The saved export is unavailable. The organisation has been kept.'), { status: 503 });
      }
      retireChurch(snapshot, exportedFile);
    });
  } catch (error) {
    if (error.code === 'SQLITE_BUSY') {
      throw Object.assign(new Error('Another operation is using this organisation. Retry when it finishes.'), { status: 409 });
    }
    throw error;
  }
}

module.exports = { backupAndDeleteChurch };
