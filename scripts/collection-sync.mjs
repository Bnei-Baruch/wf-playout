#!/usr/bin/env node
// Collection sync job. See COLLECTION-SYNC-README.md.
//
// Schedules live in a JSON file on the playout Mac (default /opt/backup/state/collection_schedule.json,
// next to lesson-controller's playlist_feed.json). Playlists are written to JSDB
// (shidur/playlist), which lesson-controller polls.
//
//   node scripts/collection-sync.mjs                    sync every saved schedule (what launchd runs)
//   node scripts/collection-sync.mjs --dry-run          print what would change, write nothing
//   node scripts/collection-sync.mjs --key KEY          one schedule only
//   node scripts/collection-sync.mjs --list             show saved schedules and their last sync
//   node scripts/collection-sync.mjs --save --collection l3SN6LvG --start 314 [--prefix n2]
//        [--days 4] [--type zohar_lesson] [--title "Zohar Lesson"] [--from YYYY-MM-DD] [--short-min 25]
//        [--autoplay]
//                                                       create or update a schedule, then sync it
//   node scripts/collection-sync.mjs --delete KEY       remove a schedule (its playlists stay)
//   node scripts/collection-sync.mjs --collection ... --start ...   preview without saving (dry run)
//
// Exit code: 0 ok (conflicts and missing lessons are reported, not errors), 1 if a schedule
// failed, 2 on bad usage or setup.

import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {
  runSync, recordFailure, scheduleKey, collectionIdFromInput, israelToday,
  DEFAULT_SCHEDULE, SCHEDULE_FILE,
} from '../src/shared/collection-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const arg = (name) => (has(name) ? args[args.indexOf(name) + 1] : null);

// Minimal .env reader: KEY=VALUE lines, '#' and '//' comments. Avoids needing node_modules on the
// sync host just for dotenv.
const loadEnv = (file) => {
  if (!existsSync(file)) return {};
  const env = {};
  readFileSync(file, 'utf8').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) return;
    const i = t.indexOf('=');
    if (i > 0) env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  });
  return env;
};

const env = {...loadEnv(path.join(here, '..', '.env')), ...process.env};
const JSDB = env.REACT_APP_JSDB_STATE;
const WF = env.REACT_APP_JSRP_BACKEND;
const STORE = env.COLLECTION_SCHEDULE_FILE || SCHEDULE_FILE;
if (!JSDB || !WF) {
  console.error('collection-sync: REACT_APP_JSDB_STATE and REACT_APP_JSRP_BACKEND must be set (.env or environment)');
  process.exit(2);
}

const TIMEOUT_MS = 60000;
// study.kli.one answers 403 to some default client user agents.
const HEADERS = {'User-Agent': 'Mozilla/5.0 (wf-playout collection-sync)', 'Accept': 'application/json'};

const fetchJson = async (url) => {
  const r = await fetch(url, {headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS)});
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};

const jsdb = {
  get: async (p) => {
    const r = await fetch(`${JSDB}/${p}`, {headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`jsdb get ${p}: ${r.status}`);
    return r.json();
  },
  put: async (p, data) => {
    const r = await fetch(`${JSDB}/${p}`, {
      method: 'PUT', headers: {...HEADERS, 'Content-Type': 'application/json'},
      body: JSON.stringify(data), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`jsdb put ${p}: ${r.status}`);
  },
  del: async (p) => {
    const r = await fetch(`${JSDB}/${p}`, {method: 'DELETE', headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (!r.ok && r.status !== 404) throw new Error(`jsdb delete ${p}: ${r.status}`);
  },
};

// ---------------------------------------------------------------------------- schedule file

const readStore = () => {
  if (!existsSync(STORE)) return {};
  const text = readFileSync(STORE, 'utf8');
  if (!text.trim()) return {};
  const data = JSON.parse(text);   // a corrupt file must stop the run, not be overwritten
  return data && typeof data === 'object' ? data : {};
};

// Write-then-rename so a crash never leaves a half-written file.
const writeStore = (data) => {
  const tmp = `${STORE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, STORE);
};

const saveSchedule = async (schedule) => {
  const all = readStore();
  all[schedule.key] = schedule;
  writeStore(all);
};

// ---------------------------------------------------------------------------- commands

const stamp = () => new Date().toISOString();

const printResult = (key, {rows, summary}, dryRun) => {
  console.log(`${stamp()} ${key}${dryRun ? ' [dry-run]' : ''}: ` +
    `created ${summary.created}, updated ${summary.updated}, deleted ${summary.deleted}, cleaned ${summary.cleaned}, ` +
    `unchanged ${summary.unchanged}, kept ${summary.kept}, conflicts ${summary.conflicts.length}, missing ${summary.missing.length}`);
  if (dryRun || has('--verbose')) {
    rows.forEach(r => console.log(`  ${r.date} ${String(r.start || '').padEnd(5)} #${String(r.position).padEnd(4)} ` +
      `${String(r.source).padEnd(9)} ${String(r.action).padEnd(9)} ${r.playlistName}  ` +
      `${r.wf ? r.wf.file_name : r.action === 'on air' ? '(no playlist)' : '(not in workflow)'}`));
  }
  summary.conflicts.forEach(c => console.log(`  CONFLICT ${c.playlistName}: ${c.reason}`));
  summary.missing.forEach(m => console.log(`  MISSING  ${m.date} #${m.position} ${m.unitId} not in workflow yet`));
  summary.warnings.forEach(w => console.log(`  WARNING  ${w}`));
};

const syncOne = async (schedule, {dryRun, persist}) => {
  const deps = {
    fetchJson, jsdb, wfBase: WF, by: 'cron', dryRun,
    saveSchedule: persist ? saveSchedule : null,
    log: (m) => console.log(`  ${m}`),
  };
  try {
    printResult(schedule.key, await runSync(schedule, deps), dryRun);
    return true;
  } catch (ex) {
    console.error(`${stamp()} ${schedule.key}: FAILED ${ex && ex.message}`);
    try { await recordFailure(schedule, deps, ex); } catch (e2) { console.error(`  could not record failure: ${e2.message}`); }
    return false;
  }
};

const scheduleFromArgs = (existing) => {
  const collectionId = collectionIdFromInput(arg('--collection') || (existing && existing.collectionId));
  if (!collectionId) throw new Error('--collection must be a kabbalahmedia collection link or id');
  const studyType = arg('--type') || (existing && existing.studyType) || DEFAULT_SCHEDULE.studyType;
  const start = arg('--start') !== null ? Number(arg('--start')) : existing && existing.startLesson;
  if (!Number.isInteger(start) || start < 1) throw new Error('--start must be the lesson number to start from');
  return {
    ...(existing || {}),
    key: scheduleKey(collectionId, studyType),
    collectionId,
    studyType,
    calendarTitle: arg('--title') || (existing && existing.calendarTitle) || DEFAULT_SCHEDULE.calendarTitle,
    namePrefix: arg('--prefix') || (existing && existing.namePrefix) || DEFAULT_SCHEDULE.namePrefix,
    lookaheadDays: Number(arg('--days')) || (existing && existing.lookaheadDays) || DEFAULT_SCHEDULE.lookaheadDays,
    autoplay: has('--autoplay') ? true : has('--no-autoplay') ? false : !!(existing && existing.autoplay),
    shortLessonMin: Number(arg('--short-min')) || (existing && existing.shortLessonMin) || DEFAULT_SCHEDULE.shortLessonMin,
    startLesson: start,
    startDate: arg('--from') || (existing && existing.startDate) || israelToday(),
  };
};

const main = async () => {
  if (has('--list')) {
    const all = Object.values(readStore());
    if (!all.length) console.log(`no schedules in ${STORE}`);
    all.forEach(s => {
      const ls = s.lastSync || {};
      console.log(`${s.key}  prefix ${s.namePrefix}  days ${s.lookaheadDays}  start #${s.startLesson}  aired ${(s.aired || []).length}  ` +
        `last sync ${ls.at || 'never'}${ls.error ? `  ERROR ${ls.error}` : ''}`);
    });
    return 0;
  }

  if (has('--delete')) {
    const key = arg('--delete');
    const all = readStore();
    if (!all[key]) { console.error(`no schedule ${key} in ${STORE}`); return 2; }
    delete all[key];
    writeStore(all);
    console.log(`deleted schedule ${key}; its playlists stay in shidur/playlist`);
    return 0;
  }

  if (has('--save')) {
    const all = readStore();
    const draft = scheduleFromArgs(null);
    const existing = all[draft.key];
    if (existing && (existing.aired || []).length && arg('--start') !== null && Number(arg('--start')) !== existing.startLesson) {
      console.error(`${draft.key}: lessons have aired; the order continues from history, so --start cannot change`);
      return 2;
    }
    const schedule = scheduleFromArgs(existing);
    await saveSchedule(schedule);
    console.log(`${existing ? 'updated' : 'saved'} schedule ${schedule.key} in ${STORE}`);
    return (await syncOne(schedule, {dryRun: false, persist: true})) ? 0 : 1;
  }

  // Preview without saving: --collection/--start given but not --save.
  if (arg('--collection')) {
    const schedule = scheduleFromArgs(readStore()[scheduleKey(collectionIdFromInput(arg('--collection')), arg('--type') || DEFAULT_SCHEDULE.studyType)]);
    return (await syncOne(schedule, {dryRun: true, persist: false})) ? 0 : 1;
  }

  const dryRun = has('--dry-run');
  const onlyKey = arg('--key');
  const schedules = Object.values(readStore()).filter(s => s && s.key && (!onlyKey || s.key === onlyKey));
  if (!schedules.length) {
    console.log(`${stamp()} collection-sync: no schedules${onlyKey ? ` matching ${onlyKey}` : ''} in ${STORE}`);
    return 0;
  }
  let failed = 0;
  for (const s of schedules) {
    if (!(await syncOne(s, {dryRun, persist: !dryRun}))) failed++;
  }
  return failed ? 1 : 0;
};

main().then(code => process.exit(code), ex => {
  console.error(`${stamp()} collection-sync: ${ex && ex.message || ex}`);
  process.exit(2);
});
