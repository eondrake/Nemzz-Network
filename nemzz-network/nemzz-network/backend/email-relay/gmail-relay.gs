/**
 * NEMZZ NETWORK — Gmail email relay (Google Apps Script)
 * ------------------------------------------------------
 * Lets your Render server send emails from YOUR Gmail account for free.
 * Render's free plan blocks Gmail's normal sending method (SMTP), but it can call this script over HTTPS.
 *
 * Setup (about 10 minutes):
 *  1. Go to https://script.google.com → New project. Delete everything and paste this whole file.
 *  2. Change SECRET below to the same value you put in Render as GMAIL_SCRIPT_SECRET.
 *  3. Click Save (💾), choose the function "testSend" in the toolbar, click Run, and allow the permissions.
 *     You'll get a test email — that means Gmail sending works.
 *  4. Deploy → New deployment → ⚙ Select type: Web app
 *       Execute as: Me      Who has access: Anyone      → Deploy
 *  5. Copy the "Web app URL" (ends with /exec) and put it in Render as GMAIL_SCRIPT_URL.
 *
 * Free Gmail accounts can send about 100 emails per day this way (resets daily).
 */
const SECRET = 'PASTE-YOUR-GMAIL_SCRIPT_SECRET-HERE';

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (!SECRET || SECRET.indexOf('PASTE-') === 0 || d.secret !== SECRET) return reply({ ok: false, error: 'unauthorized' });
    if (!d.to || !d.subject) return reply({ ok: false, error: 'bad_request' });
    if (MailApp.getRemainingDailyQuota() < 1) return reply({ ok: false, error: 'daily_quota_used' });
    MailApp.sendEmail({ to: String(d.to), subject: String(d.subject).slice(0, 250), htmlBody: d.html || '', body: d.text || '', name: d.name || 'Nemzz Network' });
    return reply({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    return reply({ ok: false, error: String(err) });
  }
}

// Visiting the web app URL in a browser shows this — handy to check the deployment is live.
function doGet() {
  return reply({ ok: true, service: 'Nemzz Gmail relay', remainingToday: MailApp.getRemainingDailyQuota() });
}

// Run this once from the editor to grant permission and send yourself a test email.
function testSend() {
  const me = Session.getActiveUser().getEmail();
  MailApp.sendEmail(me, 'Nemzz Network email test', 'It works! Your Gmail relay can send emails.');
  Logger.log('Test email sent to ' + me + '. Emails left today: ' + MailApp.getRemainingDailyQuota());
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
