const emailService = require('../utils/email');
const smsService = require('../utils/sms');
const { getAppUrl } = require('../utils/appUrl');

async function sendInvitationNotice(req, { firstName, lastName, role, email, mobileNumber }) {
  const args = [firstName, lastName, role, `${getAppUrl(req)}/login`, req.user];
  const failed = [];
  if (email) {
    try {
      if (!process.env.BREVO_API_KEY?.trim()) throw new Error('Email is not configured');
      await emailService.sendInvitationEmail(email, ...args);
    } catch {
      failed.push('email');
    }
  }
  if (mobileNumber) {
    try {
      const result = await smsService.sendInvitationSMS(mobileNumber, ...args);
      if (!result.success) failed.push('SMS');
    } catch {
      failed.push('SMS');
    }
  }
  if (failed.length) {
    return `The account is ready, but the invitation could not be sent by ${failed.join(' or ')}. Check the delivery settings.`;
  }
}

module.exports = { sendInvitationNotice };
