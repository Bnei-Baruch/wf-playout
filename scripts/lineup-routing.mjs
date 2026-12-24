#!/usr/bin/env node
// Lineup routing job. See LINEUP-ROUTING-README.md.
//
// Hourly on the playout Mac (launchd). Each run puts the files of the old recorded lessons in the
// lineup (recorded on or before 2009-01-25) into the PlayDeck routing folder: it finds each
// lesson's source in the backup by its MDB parent file (name, checked by sha1), converts it to
// H.265 and writes <PREFIX>_<name>.mp4 into the lesson-type/weekday folder.
//
//   node scripts/lineup-routing.mjs                      the hourly run
//   node scripts/lineup-routing.mjs --dry-run [--date YYYY-MM-DD] [--days N]
//                                                        print the plan; convert, write and send nothing
//   node scripts/lineup-routing.mjs --date YYYY-MM-DD    one broadcast day (even one on air)
//   node scripts/lineup-routing.mjs --status             show the saved state
//   --no-email                                           run, but do not send email
//
// Exit code: 0 ok (waiting lessons are reported, not errors), 1 the run failed, 2 bad usage or setup.

import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {spawn, execFile} from 'node:child_process';
import {createReadStream, existsSync} from 'node:fs';
import {readdir, stat, rename, rm, access} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {loadEnv, makeHeaders, makeFetchJson, readJsonFile, writeJsonFile} from './lib/runner-io.mjs';
import {sendMail} from './lib/mail.mjs';
import {installLanFetchFallback} from './lib/lan-fetch.mjs';

installLanFetchFallback();

process.removeAllListeners('warning');
process.on('warning', w => { if (w && w.code !== 'MODULE_TYPELESS_PACKAGE_JSON') console.error(w); });
const core = await import('../src/shared/lineup-routing-core.mjs');
const {runLineupRouting, formatReport, buildEmail, STATE_FILE, DEFAULT_LOOKAHEAD_DAYS} = core;

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const arg = (name) => (has(name) ? args[args.indexOf(name) + 1] : null);
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const stamp = () => new Date().toISOString();

const env = {...loadEnv(path.join(here, '..', '.env')), ...process.env};
const STORE = env.LINEUP_ROUTING_FILE || STATE_FILE;
const LINEUP = env.LINEUP_API_URL || undefined;
const MDB = (env.MDB_URL || '').replace(/\/+$/, '');
const MDB_TOKEN = env.MDB_TOKEN || '';
const BACKUP_ROOT = env.ROUTING_BACKUP_ROOT || '';
const ROUTING_ROOT = env.ROUTING_ROOT || '';
const FFMPEG = env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = env.FFPROBE_PATH || 'ffprobe';
const HEVC_ENCODER = env.ROUTING_HEVC_ENCODER || 'hevc_videotoolbox';
const HEVC_BITRATE = env.ROUTING_HEVC_BITRATE || '8M';
const AAC_BITRATE = env.ROUTING_AAC_BITRATE || '192k';
const MAIL = {user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD, to: env.NOTIFY_TO};

if (!has('--status') && (!MDB || !BACKUP_ROOT || !ROUTING_ROOT)) {
  console.error('lineup-routing: MDB_URL, ROUTING_BACKUP_ROOT and ROUTING_ROOT must be set (.env or environment)');
  process.exit(2);
}

const HEADERS = makeHeaders('lineup-routing');
const fetchJson = makeFetchJson(HEADERS);
const mdbJson = makeFetchJson(MDB_TOKEN ? {...HEADERS, Authorization: `Bearer ${MDB_TOKEN}`} : HEADERS);

// MDB REST (the archive database): units by uid, their files, a file by id, their collections.
// Without MDB_TOKEN, /content_units/{id}/files/, /files/{id}/ and /content_units/{id}/collections/
// answer 403; only ?uid= and the /files/?query= search are open. So on 401/403 the unit's files
// come from a search by its film date, filtered to the unit (the parent file is in the same unit
// and carries the same date). Collections then stay unknown and the prefix falls back to the title.
const denied = (ex) => ex && (ex.status === 401 || ex.status === 403);
const units = new Map();       // unit id -> unit (for its film date)
const filesById = new Map();   // file id -> file, filled by the search fallback
const searchUnitFiles = async (unit) => {
  const date = unit && unit.properties && unit.properties.film_date;
  if (!date) throw new Error(`MDB denied the files of unit ${unit && unit.uid}, and it has no film_date to search by (set MDB_TOKEN)`);
  const res = await mdbJson(`${MDB}/rest/files/?query=${encodeURIComponent(date)}&page_size=2000`);
  const all = (res && res.data) || [];
  if (res && res.total > all.length) console.error(`  mdb: search for ${date} returned ${all.length} of ${res.total} files`);
  const mine = all.filter(f => f.content_unit_id === unit.id);
  mine.forEach(f => filesById.set(f.id, f));
  return mine;
};
const mdb = {
  unitByUid: async (uid) => {
    const res = await mdbJson(`${MDB}/rest/content_units/?uid=${encodeURIComponent(uid)}`);
    const unit = ((res && res.data) || [])[0] || null;
    if (unit) units.set(unit.id, unit);
    return unit;
  },
  unitFiles: async (id) => {
    try {
      const res = await mdbJson(`${MDB}/rest/content_units/${id}/files/`);
      return Array.isArray(res) ? res : ((res && res.data) || []);
    } catch (ex) {
      if (!denied(ex)) throw ex;
      return searchUnitFiles(units.get(id));
    }
  },
  file: async (id) => {
    try {
      return await mdbJson(`${MDB}/rest/files/${id}/`);
    } catch (ex) {
      if (ex.status === 404) return null;
      if (denied(ex) && filesById.has(id)) return filesById.get(id);
      throw ex;
    }
  },
  unitCollections: async (id) => {
    const res = await mdbJson(`${MDB}/rest/content_units/${id}/collections/`);
    const names = [];
    (Array.isArray(res) ? res : []).forEach(ccu => {
      const i18n = (ccu && ccu.collection && ccu.collection.i18n) || {};
      ['he', 'en'].forEach(l => { if (i18n[l] && i18n[l].name) names.push(i18n[l].name); });
    });
    return names;
  },
};

// The SMB shares are mounted on the Mac; plain file system access.
const fsDeps = {
  list: async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch (ex) {
      if (ex.code === 'ENOENT' || ex.code === 'ENOTDIR') return null;
      throw ex;
    }
    const out = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;   // hidden files, our own .partial files
      const p = path.join(dir, e.name);
      let st = null;
      try { st = await stat(p); } catch (ex) { continue; }
      out.push({name: e.name, isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs});
    }
    return out;
  },
  join: (...parts) => path.join(...parts),
  exists: async (p) => { try { await access(p); return true; } catch (ex) { return false; } },
  remove: async (p) => { await rm(p, {force: true}); },
};

// sha1 of a 5 GB file over SMB takes a while, so it is cached by path, size and mtime.
const makeSha1 = (cache) => async (p, st) => {
  const hit = cache[p];
  if (hit && st && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.sha1;
  // A stalled SMB read can end early without an error (seen 2026-12-21: a 7.2 GB backup file
  // hashed as zero bytes). Never accept or cache a hash of fewer bytes than the file holds.
  const want = st ? st.size : (await stat(p)).size;
  const sha1 = await new Promise((resolve, reject) => {
    const h = createHash('sha1');
    let got = 0;
    // A read can also hang outright on SMB; give up after 2 minutes with no data so the hourly
    // job is not blocked forever (launchd does not start a new run while one is still going).
    const s = createReadStream(p);
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => s.destroy(new Error(`read of ${p} stalled at ${got} of ${want} bytes`)), 120000);
    };
    arm();
    s.on('error', ex => { clearTimeout(timer); reject(ex); })
      .on('data', d => { got += d.length; h.update(d); arm(); })
      .on('end', () => {
        clearTimeout(timer);
        if (got === want) resolve(h.digest('hex'));
        else reject(new Error(`short read of ${p}: ${got} of ${want} bytes`));
      });
  });
  cache[p] = {size: st ? st.size : null, mtimeMs: st ? st.mtimeMs : null, sha1, at: stamp()};
  return sha1;
};

const run = (cmd, argv) => new Promise((resolve) => {
  const child = spawn(cmd, argv, {stdio: ['ignore', 'pipe', 'pipe']});
  let out = '';
  let err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('error', ex => resolve({code: -1, out, err: String(ex.message)}));
  child.on('close', code => resolve({code, out, err}));
});

const probe = async (file) => {
  const r = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch (ex) { return null; }
};

// idet over three stretches of 30 s.
const detectFields = async (src, seconds) => {
  const counts = {tff: 0, bff: 0, progressive: 0};
  for (const at of [0.1, 0.5, 0.8]) {
    const r = await run(FFMPEG, ['-nostdin', '-hide_banner', '-ss', String(Math.floor(seconds * at)), '-i', src,
      '-map', '0:v:0', '-frames:v', '750', '-vf', 'idet', '-f', 'null', '-']);
    if (r.code !== 0) return null;
    core.parseIdet(r.err, counts);
  }
  return counts;
};

// H.265 (Main, 8-bit 4:2:0), 1080p25, AAC stereo 48 kHz, in an MP4. Written to a hidden .partial file and renamed into place.
const convert = async (src, dest) => {
  const info = await probe(src);
  if (!info) return {ok: false, error: `ffprobe could not read ${src}`};
  const v = (info.streams || []).find(s => s.codec_type === 'video');
  const a = (info.streams || []).find(s => s.codec_type === 'audio');
  if (!v) return {ok: false, error: 'no video stream'};
  const filters = [];
  const fields = await detectFields(src, Number(info.format && info.format.duration) || 0);
  if (!fields) return {ok: false, error: 'interlace detection failed'};
  const deinterlace = core.deinterlaceFilter(v, fields);
  if (deinterlace) filters.push(deinterlace);
  filters.push(...core.fitFilters(v));
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.partial`);
  const argv = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', src,
    '-map', '0:v:0', ...(a ? ['-map', '0:a:0'] : []),
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    // 8-bit 4:2:0 only: the playout video card cannot pass 4:2:2 (or 10-bit) through.
    '-c:v', HEVC_ENCODER, '-profile:v', 'main', '-b:v', HEVC_BITRATE, '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p', '-r', '25',
    ...(HEVC_ENCODER === 'libx265' ? ['-preset', 'medium', '-x265-params', 'log-level=error'] : []),
    ...(a ? ['-c:a', 'aac', '-b:a', AAC_BITRATE, '-ar', '48000', '-ac', '2'] : []),
    '-movflags', '+faststart', '-f', 'mp4', tmp];
  const r = await run(FFMPEG, argv);
  if (r.code !== 0) {
    await rm(tmp, {force: true});
    return {ok: false, error: (r.err || `ffmpeg exited ${r.code}`).trim().slice(0, 300)};
  }
  const outInfo = await probe(tmp);
  const srcSec = Number(info.format && info.format.duration) || 0;
  const outSec = Number(outInfo && outInfo.format && outInfo.format.duration) || 0;
  if (!outInfo || Math.abs(srcSec - outSec) > 2) {
    await rm(tmp, {force: true});
    return {ok: false, error: `converted file is ${outSec}s but the source is ${srcSec}s`};
  }
  const outV = (outInfo.streams || []).find(s => s.codec_type === 'video') || {};
  if (outV.codec_name !== 'hevc' || outV.pix_fmt !== 'yuv420p') {
    await rm(tmp, {force: true});
    return {ok: false, error: `converted video is ${outV.codec_name} ${outV.pix_fmt}, not hevc yuv420p (8-bit 4:2:0)`};
  }
  await rename(tmp, dest);
  return {ok: true};
};

// Mounts an SMB share whose folder is missing (after a reboot or a dropped connection). macOS takes
// the password from the keychain. A failure is only logged: the run then reports the folder as
// unreachable, and the next run tries again. The timeout ends a mount stuck on a password window.
const ensureMounted = async (folder, share) => {
  if (!share || existsSync(folder)) return;
  const r = await new Promise((resolve) => execFile('/usr/bin/osascript',
    ['-e', `mount volume ${JSON.stringify(share)}`], {timeout: 60000},
    (error, out, err) => resolve({error, err})));
  console.log(r.error ? `${stamp()} could not mount ${share}: ${(r.err || r.error.message).trim().slice(0, 200)}`
    : `${stamp()} mounted ${share}`);
};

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
    console.log(JSON.stringify(readJsonFile(STORE), null, 2));
    return 0;
  }
  const date = arg('--date');
  if (has('--date') && !isYmd(date)) { console.error('--date takes YYYY-MM-DD'); return 2; }
  const dryRun = has('--dry-run');
  const sendEmail = !dryRun && !has('--no-email');

  await ensureMounted(BACKUP_ROOT, env.ROUTING_BACKUP_SHARE);
  await ensureMounted(ROUTING_ROOT, env.ROUTING_SHARE);

  const prevState = readJsonFile(STORE);
  const sha1Cache = {...(prevState.sha1Cache || {})};
  const deps = {
    fetchJson, lineupBase: LINEUP, mdb, fs: fsDeps, sha1: makeSha1(sha1Cache), convert, dryRun,
    log: (m) => console.log(`  ${m}`),
  };
  const config = {
    backupRoot: BACKUP_ROOT,
    routingRoot: ROUTING_ROOT,
    typeFolder: env.ROUTING_TYPE_FOLDER || undefined,
    backupMonths: Number(env.ROUTING_BACKUP_MONTHS) || undefined,
    maxConversions: Number(env.ROUTING_MAX_CONVERSIONS) || undefined,
    replaceOld: env.ROUTING_REPLACE_OLD !== '0',
    lookaheadDays: Number(arg('--days')) || DEFAULT_LOOKAHEAD_DAYS,
    date: date || null,
  };

  let result;
  try {
    result = await runLineupRouting(prevState, deps, config);
  } catch (ex) {
    const message = String(ex && ex.message || ex);
    console.error(`${stamp()} lineup-routing: FAILED ${message}`);
    if (!dryRun) {
      const known = prevState.problems && prevState.problems['run-failed'];
      const s = {...prevState, sha1Cache, lastRun: {at: stamp(), error: message},
        problems: {...(prevState.problems || {}), 'run-failed': {text: `run failed: ${message}`, since: known ? known.since : stamp()}}};
      writeJsonFile(STORE, s);
      if (sendEmail && !known) {
        await mail('Lineup routing: run failed',
          `The hourly lineup-routing run failed and wrote nothing:\n\n  ${message}\n\nIt retries every hour; this email is sent once until a run succeeds.`);
      }
    }
    return 1;
  }

  const {summary} = result;
  console.log(`${stamp()} lineup-routing${dryRun ? ' [dry-run]' : ''}: ${summary.days} day(s), ${summary.lessons} old lesson(s): ` +
    `${summary.ready} ready, ${summary.waiting} waiting, ${summary.problem} problem; ${summary.conversions} converted; ` +
    `${summary.problems} open problem(s)`);
  result.events.forEach(e => console.log(`  ${e.kind}: ${e.text}`));
  if (dryRun || has('--verbose')) {
    console.log('');
    console.log(formatReport(result));
  }

  if (!dryRun) {
    // Keep the sha1 cache to files seen in the last 60 days.
    const cutoff = Date.now() - 60 * 24 * 3600 * 1000;
    Object.keys(sha1Cache).forEach(k => { if (Date.parse(sha1Cache[k].at) < cutoff) delete sha1Cache[k]; });
    writeJsonFile(STORE, {...result.state, sha1Cache});
    if (sendEmail) {
      const email = buildEmail(result);
      if (email) await mail(email.subject, email.text);
    }
  }
  return 0;
};

main().then(code => process.exit(code), ex => {
  console.error(`${stamp()} lineup-routing: ${ex && ex.message || ex}`);
  process.exit(2);
});
