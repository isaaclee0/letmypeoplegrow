const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { writeChurchExport } = require('./churchExport');
const { getAppUrl } = require('../utils/appUrl');

const DAY = 24 * 60 * 60 * 1000;
const RETENTION = 30 * DAY;

function archiveDirectory() {
  const data = process.env.CHURCH_DATA_DIR || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  return path.join(data, 'deletion-exports');
}

function archivePath(token) {
  const digest = createHash('sha256').update(token).digest('hex');
  const expiresAt = token.split('.')[0];
  return path.join(archiveDirectory(), `${expiresAt}-${digest}.zip`);
}

// Only the email contains the bearer secret. Knowing a disk filename is
// insufficient to construct a download link or to extend its expiry.
async function publishDeletionArchive(snapshot) {
  const origin = new URL(getAppUrl());
  if (process.env.NODE_ENV === 'production' && (origin.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) {
    throw Object.assign(new Error('Set CLIENT_URL to the public HTTPS application address before deleting an organisation.'), { status: 503 });
  }
  const dir = archiveDirectory();
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const pending = path.join(dir, `${Date.now()}-${randomBytes(16).toString('hex')}.partial`);
  const handle = await fs.promises.open(pending, 'wx', 0o600);
  const output = handle.createWriteStream({ flush: true });
  try {
    await writeChurchExport(snapshot, output);
    const expiresAt = Date.now() + RETENTION;
    const token = `${expiresAt}.${randomBytes(32).toString('hex')}`;
    const file = archivePath(token);
    await fs.promises.rename(pending, file);
    const directory = await fs.promises.open(dir, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    const link = { url: `${origin.origin}/api/takeout/backup#${token}`, expiresAt };
    return { file, bytes: output.bytesWritten, link };
  } finally {
    output.destroy();
    await fs.promises.rm(pending, { force: true });
  }
}

function downloadPath(token, now = Date.now()) {
  if (typeof token !== 'string' || !/^[0-9]{13}\.[a-f0-9]{64}$/.test(token)) return null;
  if (Number(token.split('.')[0]) <= now) return null;
  return archivePath(token);
}

async function pruneDeletionArchives(now = Date.now()) {
  const dir = archiveDirectory();
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const archive = /^(\d{13})-[a-f0-9]{64}\.zip$/.exec(entry.name);
    const partial = /^(\d{13})-[a-f0-9]{32}\.partial$/.exec(entry.name);
    if ((archive && Number(archive[1]) <= now) || (partial && Number(partial[1]) + DAY <= now)) {
      await fs.promises.rm(path.join(dir, entry.name), { force: true });
    }
  }
}

function startDeletionArchiveCleanup() {
  const prune = () => pruneDeletionArchives().catch(err => console.error('Could not clean up expired organisation exports:', err.code));
  prune();
  setInterval(prune, 15 * 60 * 1000).unref();
}

module.exports = { publishDeletionArchive, downloadPath, pruneDeletionArchives, startDeletionArchiveCleanup };
