const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEmailData } = require('./email');

test('transactional email accepts a no-reply sender override and preserves reply-to', () => {
  const previousFrom = process.env.EMAIL_FROM;
  delete process.env.EMAIL_FROM;
  try {
    const email = createEmailData(
      'recipient@example.test',
      'Subject',
      '<p>Hello</p>',
      'Hello',
      {
        fromEmail: 'no-reply@letmypeoplegrow.app',
        replyTo: 'main-admin@example.test',
      },
    );

    assert.equal(email.sender.email, 'no-reply@letmypeoplegrow.app');
    assert.deepEqual(email.replyTo, { email: 'main-admin@example.test' });
  } finally {
    if (previousFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = previousFrom;
  }
});

test('backup email includes the private link and expiry in HTML and text and requires provider acknowledgement', async t => {
  const { sendChurchBackup } = require('./email');
  const previous = process.env.DEV_EMAIL_ALLOWLIST;
  t.after(() => {
    if (previous === undefined) delete process.env.DEV_EMAIL_ALLOWLIST;
    else process.env.DEV_EMAIL_ALLOWLIST = previous;
  });
  delete process.env.DEV_EMAIL_ALLOWLIST;
  const messages = [];
  let response = { messageId: 'accepted' };
  const client = { transactionalEmails: { sendTransacEmail: async message => { messages.push(message); return response; } } };
  const recipients = ['one@example.test', 'two@example.test'];
  const backup = { url: 'https://church.example/api/takeout/backup#private-key', expiresAt: Date.UTC(2027, 0, 1) };
  await sendChurchBackup(recipients, 'Church', backup, client);
  assert.deepEqual(messages[0].to, [{ email: recipients[0] }]);
  assert.deepEqual(messages[0].bcc, [{ email: recipients[1] }]);
  assert.equal(messages[0].attachment, undefined);
  assert.ok(messages[0].htmlContent.includes(`href="${backup.url}"`));
  assert.ok(messages[0].textContent.includes(backup.url));
  assert.ok(messages[0].textContent.includes(new Date(backup.expiresAt).toUTCString()));
  assert.match(messages[0].htmlContent, /30 days/);
  response = {};
  await assert.rejects(sendChurchBackup(recipients, 'Church', backup, client), { status: 502 });
  process.env.DEV_EMAIL_ALLOWLIST = 'developer@example.test';
  await assert.rejects(sendChurchBackup(recipients, 'Church', backup, client), { status: 409 });
  assert.equal(messages.length, 2);
});
