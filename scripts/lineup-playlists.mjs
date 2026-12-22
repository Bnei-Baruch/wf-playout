#!/usr/bin/env node
// Lineup playlists job. See LINEUP-PLAYLISTS-README.md.
//
// Hourly on the playout Mac (launchd). Each run:
//   - reads the lineup for the coming days and stages YYYY-MM-DD_NN playlists in JSDB
//     (shidur/playlist) for lessons recorded after 2009-01-25,
//   - asks partcut for any lesson whose mlt_s part file is missing, and follows the job,
//   - once nothing is on air, copies the next broadcast day's staged set to 01, 02 ...,
//   - emails what happened and any new problem.
//
//   node scripts/lineup-playlists.mjs                      the hourly run
//   node scripts/lineup-playlists.mjs --dry-run [--date YYYY-MM-DD] [--days N]
//                                                          print the plan; write, submit and send nothing
//   node scripts/lineup-playlists.mjs --date YYYY-MM-DD    build one broadcast day (even one on air)
//   node scripts/lineup-playlists.mjs --promote YYYY-MM-DD copy that day's staged set to 01.. now
//   node scripts/lineup-playlists.mjs --retry CU           forget partcut's answer for a unit, ask again
//   node scripts/lineup-playlists.mjs --status             show the saved state
//   node scripts/lineup-playlists.mjs --test-email         send a test email
//   --no-email                                             run, but do not send email
//
// Exit code: 0 ok (waiting lessons and conflicts are reported, not errors), 1 the run failed,
// 2 bad usage or setup.

import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {loadEnv, makeHeaders, makeFetchJson, makeJsdb, readJsonFile, writeJsonFile, TIMEOUT_MS} from './lib/runner-io.mjs';
import {sendMail} from './lib/mail.mjs';
import {installLanFetchFallback} from './lib/lan-fetch.mjs';

installLanFetchFallback();

// src/shared/*.js are ES modules in a package without "type": "module". Node 22 loads them but
// warns on every run; keep that out of the hourly log.
process.removeAllListeners('warning');
process.on('warning', w => { if (w && w.code !== 'MODULE_TYPELESS_PACKAGE_JSON') console.error(w); });
const core = await import('../src/shared/lineup-playlist-core.mjs');
const {getKeyframes} = await import('../src/shared/keyframes.js');
const {runLineupPlaylists, formatReport, buildEmail, STATE_FILE, LINEUP_API, DEFAULT_LOOKAHEAD_DAYS} = core;

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const arg = (name) => (has(name) ? args[args.indexOf(name) + 1] : null);
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

const env = {...loadEnv(path.join(here, '..', '.env')), ...process.env};
const JSDB = env.REACT_APP_JSDB_STATE;
const WF = env.REACT_APP_JSRP_BACKEND;
const LINEUP = env.LINEUP_API_URL || LINEUP_API;
const STORE = env.LINEUP_PLAYLISTS_FILE || STATE_FILE;
const PARTCUT_URL = (env.PARTCUT_URL || '').replace(/\/+$/, '');
const PARTCUT_TOKEN = env.PARTCUT_TOKEN || '';
const MAIL = {user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD, to: env.NOTIFY_TO};

const stamp = () => new Date().toISOString();

if (!JSDB || !WF) {
  console.error('lineup-playlists: REACT_APP_JSDB_STATE and REACT_APP_JSRP_BACKEND must be set (.env or environment)');
  process.exit(2);
}

const HEADERS = makeHeaders('lineup-playlists');
const fetchJson = makeFetchJson(HEADERS);
const jsdb = makeJsdb(JSDB, HEADERS);

const partcut = PARTCUT_URL && PARTCUT_TOKEN ? {
  submit: async (uid) => {
    const r = await fetch(`${PARTCUT_URL}/lesson`, {
      method: 'POST',
      headers: {...HEADERS, 'Authorization': `Bearer ${PARTCUT_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({ref: uid}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
    return {ok: r.status === 202, status: r.status, data,
      error: (data && (data.error || data.detail || data.message)) || (r.ok ? '' : text.slice(0, 200))};
  },
  job: async (id) => {
    const r = await fetch(`${PARTCUT_URL}/jobs/${encodeURIComponent(id)}`, {
      headers: {...HEADERS, 'Authorization': `Bearer ${PARTCUT_TOKEN}`},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`partcut /jobs/${id}: ${r.status}`);
    return r.json();
  },
} : null;

const readState = () => readJsonFile(STORE);
const saveState = (s) => writeJsonFile(STORE, s);

const mail = async (subject, text) => {
  try {
    await sendMail({...MAIL, subject, text});
    console.log(`  emailed: ${subject}`);
  } catch (ex) {
    console.error(`  email failed: ${ex.message}`);
  }
};

const main = async () => {
  if (has('--status')) {
    console.log(JSON.stringify(readState(), null, 2));
    return 0;
  }

  if (has('--test-email')) {
    await sendMail({...MAIL, subject: 'Lineup playlists: test email',
      text: `Test from scripts/lineup-playlists.mjs on ${stamp()}.\nIf you can read this, status emails will arrive here.`});
    console.log(`sent a test email to ${MAIL.to}`);
    return 0;
  }

  if (has('--retry')) {
    const cu = arg('--retry');
    const s = readState();
    if (!s.partcut || !s.partcut[cu]) { console.error(`no partcut record for ${cu} in ${STORE}`); return 2; }
    delete s.partcut[cu];
    saveState(s);
    console.log(`forgot partcut's answer for ${cu}; the next run asks again`);
    return 0;
  }

  const date = arg('--date');
  const promoteDate = arg('--promote');
  if ((has('--date') && !isYmd(date)) || (has('--promote') && !isYmd(promoteDate))) {
    console.error('--date and --promote take YYYY-MM-DD');
    return 2;
  }
  const dryRun = has('--dry-run');
  const sendEmail = !dryRun && !has('--no-email');
  if (!partcut) console.log(`${stamp()} note: PARTCUT_URL/PARTCUT_TOKEN not set; missing files are reported, not requested`);

  const prevState = readState();
  const deps = {
    fetchJson, jsdb, wfBase: WF, lineupBase: LINEUP, partcut,
    getKeyframes, dryRun,
    log: (m) => console.log(`  ${m}`),
  };
  const opts = {
    date: date || null,
    promoteDate: promoteDate || null,
    lookaheadDays: Number(arg('--days')) || DEFAULT_LOOKAHEAD_DAYS,
  };

  let result;
  try {
    result = await runLineupPlaylists(prevState, deps, opts);
  } catch (ex) {
    const message = String(ex && ex.message || ex);
    console.error(`${stamp()} lineup-playlists: FAILED ${message}`);
    if (!dryRun) {
      const s = {...prevState, lastRun: {at: stamp(), error: message}};
      const known = s.problems && s.problems['run-failed'];
      s.problems = {...(s.problems || {}), 'run-failed': {text: `run failed: ${message}`, since: known ? known.since : stamp()}};
      saveState(s);
      // Once per outage, not every hour.
      if (sendEmail && !known) {
        await mail('Lineup playlists: run failed',
          `The hourly lineup-playlists run failed and wrote nothing:\n\n  ${message}\n\nIt retries every hour; this email is sent once until a run succeeds.`);
      }
    }
    return 1;
  }

  const {summary} = result;
  console.log(`${stamp()} lineup-playlists${dryRun ? ' [dry-run]' : ''}: ${summary.days} day(s), ${summary.groups} playlist(s): ` +
    `${summary.ready} ready, ${summary.waiting} waiting, ${summary.problem} problem; ` +
    `created ${summary.created}, updated ${summary.updated}` +
    `${summary.promotedDate ? `; promotion for ${summary.promotedDate}` : ''}; ${summary.problems} open problem(s)`);
  result.events.forEach(e => console.log(`  ${e.kind}: ${e.text}`));
  result.newProblems.forEach(t => console.log(`  NEW PROBLEM ${t}`));

  if (dryRun || has('--verbose')) {
    console.log('');
    console.log(formatReport(result));
    if (dryRun) {
      result.ops.forEach(o => console.log(`  would ${o.op === 'put' ? 'write' : 'delete'} ${o.name}`));
      if (!result.ops.length) console.log('  would change nothing in shidur/playlist');
    }
  }

  if (!dryRun) {
    saveState(result.state);
    if (sendEmail) {
      const email = buildEmail(result);
      if (email) await mail(email.subject, email.text);
    }
  }
  return 0;
};

main().then(code => process.exit(code), ex => {
  console.error(`${stamp()} lineup-playlists: ${ex && ex.message || ex}`);
  process.exit(2);
});
