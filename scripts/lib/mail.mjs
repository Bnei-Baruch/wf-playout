// Send a plain-text email through Gmail with the system curl (smtps), so the playout Mac needs no
// npm packages. The app password goes in a temporary curl config file (mode 600), never on the
// command line where `ps` would show it.

import {spawn} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const SMTP_URL = 'smtps://smtp.gmail.com:465';

// RFC 2047 encoded-word for a header with non-ASCII text (Hebrew lesson names).
const encodeHeader = (text) =>
  (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`);

const wrap76 = (b64) => b64.replace(/.{1,76}/g, '$&\r\n');

// Curl config values are double-quoted; escape backslashes and quotes.
const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// {user, pass, to: string|string[], subject, text} -> resolves when sent, rejects with curl's error.
export const sendMail = ({user, pass, to, subject, text}) => new Promise((resolve, reject) => {
  const recipients = (Array.isArray(to) ? to : String(to || '').split(','))
    .map(s => s.trim()).filter(Boolean);
  if (!user || !pass || !recipients.length) {
    reject(new Error('mail not configured (GMAIL_USER, GMAIL_APP_PASSWORD, NOTIFY_TO)'));
    return;
  }

  const message = [
    `From: wf-playout lineup <${user}>`,
    `To: ${recipients.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(text, 'utf8').toString('base64')),
  ].join('\r\n');

  const dir = mkdtempSync(path.join(tmpdir(), 'wfp-mail-'));
  const cleanup = () => { try { rmSync(dir, {recursive: true, force: true}); } catch (e) { /* ignore */ } };
  const msgFile = path.join(dir, 'message.eml');
  const cfgFile = path.join(dir, 'curl.cfg');
  writeFileSync(msgFile, message, {mode: 0o600});
  writeFileSync(cfgFile, [
    `url = ${quote(SMTP_URL)}`,
    `user = ${quote(`${user}:${pass}`)}`,
    `mail-from = ${quote(user)}`,
    ...recipients.map(r => `mail-rcpt = ${quote(r)}`),
    `upload-file = ${quote(msgFile)}`,
    'ssl-reqd',
    'silent',
    'show-error',
    'max-time = 60',
  ].join('\n') + '\n', {mode: 0o600});

  const child = spawn('curl', ['--config', cfgFile], {stdio: ['ignore', 'ignore', 'pipe']});
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  child.on('error', ex => { cleanup(); reject(ex); });
  child.on('close', code => {
    cleanup();
    if (code === 0) resolve();
    else reject(new Error(`curl exited ${code}: ${stderr.trim()}`));
  });
});
