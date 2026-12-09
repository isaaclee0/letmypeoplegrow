const { body, validationResult } = require('express-validator');
const { getChurchCountry, getInternationalFormat } = require('../utils/sms');

const pendingUserFields = [
  body('email').optional({ values: 'null' }).if(value => value !== '').isString().bail().trim().isEmail()
    .withMessage('Please provide a valid email address'),
  body('mobileNumber').optional({ values: 'null' }).if(value => value !== '').isString().withMessage('Please provide a valid mobile number'),
  body('primaryContactMethod').optional().isIn(['email', 'sms']).withMessage('Primary contact method must be email or sms'),
  body('role').isIn(['coordinator', 'attendance_taker']).withMessage('Invalid role'),
  body('firstName').trim().isLength({ min: 1, max: 100 }).withMessage('First name is required'),
  body('lastName').trim().isLength({ min: 1, max: 100 }).withMessage('Last name is required'),
];

async function readPendingUser(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const { firstName, lastName, role } = req.body;
  const email = req.body.email?.trim().toLowerCase() || null;
  let mobileNumber = null;
  if (req.body.mobileNumber) {
    const country = await getChurchCountry();
    mobileNumber = getInternationalFormat(req.body.mobileNumber, country);
    if (!mobileNumber) return res.status(400).json({ error: `Invalid mobile number for ${country}` });
  }
  if (!email && !mobileNumber) return res.status(400).json({ error: 'Either email or mobile number must be provided' });
  const primaryContactMethod = req.body.primaryContactMethod || (email ? 'email' : 'sms');
  if (primaryContactMethod === 'email' && !email) return res.status(400).json({ error: 'Email is required for email login' });
  if (primaryContactMethod === 'sms' && !mobileNumber) return res.status(400).json({ error: 'Mobile number is required for SMS login' });
  req.pendingUser = { firstName, lastName, role, email, mobileNumber, primaryContactMethod };
  next();
}

module.exports = { pendingUserFields, readPendingUser };
