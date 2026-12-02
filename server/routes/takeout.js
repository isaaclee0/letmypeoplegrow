const express = require('express');
const router = express.Router();
const { verifyToken, requireRole } = require('../middleware/auth');
const logger = require('../config/logger');
const { loadChurchTimeZone } = require('../utils/churchTime');
const { streamChurchExport, exportFilename, rowsToCsv } = require('../services/churchExport');
const { backupAndDeleteChurch } = require('../services/churchDeletion');

// Backup links remain usable after the organisation and its login accounts are deleted.
router.use('/backup', require('./deletionBackup'));

router.use(verifyToken);
router.use(requireRole('admin'));

// GET /api/takeout/export - Download ZIP of all church data as CSVs
router.get('/export', async (req, res) => {
  const churchId = req.user.church_id;
  logger.info('Data export requested', { userId: req.user.id, churchId });

  try {
    const timeZone = await loadChurchTimeZone(churchId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(timeZone)}"`);

    res.setHeader('Cache-Control', 'no-store');
    await streamChurchExport(churchId, res);
    logger.info('Data export completed', { userId: req.user.id, churchId });
  } catch (error) {
    logger.error('Export error:', error);
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: 'Failed to export data' });
    }
  }
});

// POST /api/takeout/delete - Delete church account
router.post('/delete', async (req, res) => {
  const churchId = req.user.church_id;
  const { confirmChurchName } = req.body;

  if (typeof confirmChurchName !== 'string' || !confirmChurchName.trim()) {
    return res.status(400).json({ error: 'Church name confirmation is required' });
  }

  try {
    await backupAndDeleteChurch(churchId, { confirmChurchName });

    // Clear auth cookie
    res.clearCookie('authToken', { httpOnly: true, path: '/' });
    res.clearCookie('token', { httpOnly: true, path: '/' });

    logger.info('Church account deleted', { userId: req.user.id, churchId });
    res.json({ success: true, message: 'Church account and all data have been permanently deleted.' });
  } catch (error) {
    logger.error('Delete church error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to delete church account' });
  }
});

module.exports = router;
module.exports.streamChurchExport = streamChurchExport;
module.exports.rowsToCsv = rowsToCsv;
module.exports.exportFilename = exportFilename;
