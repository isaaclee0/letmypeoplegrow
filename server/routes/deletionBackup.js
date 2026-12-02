const express = require('express');
const { randomBytes } = require('node:crypto');
const { downloadPath } = require('../services/deletionArchives');

const router = express.Router();
router.use((req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
});

// The fragment stays in the browser until the recipient submits the form.
// Neither reverse proxy access logs nor application request URLs see it.
router.get('/', (req, res) => {
  const nonce = randomBytes(16).toString('base64');
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Organisation data export · Let My People Grow</title>
<style nonce="${nonce}">
  body { font: 1rem/1.6 Inter, system-ui, sans-serif; color: #26212f; margin: 4rem auto; padding: 0 1.5rem; max-width: 32rem; }
  h1 { line-height: 1.2; }
  button { font: inherit; padding: .5rem 1rem; cursor: pointer; }
</style></head>
<body><main><h1>Organisation data export</h1>
<p id="details">Open the full download link from your email to access your export.</p>
<form method="post" action="/api/takeout/backup/download">
<input name="token" type="hidden"><button type="submit" disabled>Download ZIP</button></form>
<noscript>Enable JavaScript to use this private download link.</noscript></main>
<script nonce="${nonce}">
const token = location.hash.slice(1);
if (/^[0-9]{13}\\.[a-f0-9]{64}$/.test(token)) {
  document.querySelector('input').value = token;
  document.querySelector('button').disabled = false;
  document.querySelector('#details').textContent = 'Your ZIP contains CSV files you can open in a spreadsheet. Keep this link private.';
}
</script></body></html>`);
});

router.post('/download', (req, res) => {
  const file = downloadPath(req.body?.token);
  const unavailable = () => res.status(404).type('text').send('This backup link is invalid or has expired. Backup links are available for 30 days.');
  if (!file) return unavailable();
  res.download(file, 'organisation-data-export.zip', { cacheControl: false, lastModified: false }, error => {
    if (!error) return;
    if (res.headersSent || res.destroyed) return res.destroy();
    res.removeHeader('Content-Disposition');
    if (error.status === 404 || error.code === 'ENOENT') return unavailable();
    res.status(500).type('text').send('The backup could not be downloaded. Please try again.');
  });
});

module.exports = router;
