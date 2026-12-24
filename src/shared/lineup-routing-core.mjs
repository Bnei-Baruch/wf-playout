// Lineup routing: puts the files of old recorded lessons (recorded on or before 2009-01-25, the ones
// lineup-playlists does not handle) into the PlayDeck routing folder ahead of their broadcast.
// See LINEUP-ROUTING-README.md.
//
// Runs in Node (scripts/lineup-routing.mjs, hourly on the playout Mac). Like the other cores it
// does all I/O through injected deps, so the logic can be tested without the network, the SMB
// shares or ffmpeg.
//
// For every old recorded_lesson slot in the lineup:
//   1. lineup lesson -> kabbalahmedia unit (kmPageLink) -> the published Hebrew file in MDB
//      -> its parent file (name + sha1). When the censor's corrected version replaces the
//      published file, the parent changes with it, so corrected files come through on their own.
//   2. Find the parent in the backup share by name, and accept it only if its sha1 matches.
//   3. Convert it to H.265 (8-bit 4:2:0, which the video card can pass) with AAC stereo audio in a
//      MP4, and write it to <routing>/<type folder>/<weekday folder>/<PREFIX>_<name>.mp4.
//   4. Once all of a day's lessons are in place, remove the other lesson files in that weekday
//      folder (last week's). Only names that start with one of the lesson prefixes are ever
//      removed; the numbered clips in the same folders are never touched.
//   5. Until the session starts, re-check the parent every run and re-convert if it changed.

import {israelToday, addDays} from './collection-core.mjs';
import {planDays, isEligible, cuUidFromKmPageLink, weekStartOf, LINEUP_API} from './lineup-playlist-core.mjs';

export const STATE_FILE = '/opt/backup/state/lineup_routing.json';
export const DEFAULT_LOOKAHEAD_DAYS = 7;
export const DEFAULT_TYPE_FOLDER = 'SHIUR-BOKER';
// The month folder is the backup date, not the recording date: old lessons sit in folders 18+
// months back (2025-06 for a lesson airing 2026-12). Listing all ~50 takes ~15 s, so search all.
export const DEFAULT_BACKUP_MONTHS = 1000;
export const DEFAULT_MAX_CONVERSIONS = 4;
// A session counts as on air until this long after its scheduled end.
export const ON_AIR_GRACE_MS = 15 * 60 * 1000;
// A lesson still not in the routing folder this close to its session gets one alert.
export const LATE_ALERT_MS = 6 * 3600 * 1000;

export const PREFIXES = ['RAV', 'TAS', 'RABASH', 'SIHOT', 'PTICHA'];
// A lesson file this job may replace. Numbered clips never match.
const LESSON_FILE_RE = new RegExp(`^(${PREFIXES.join('|')})_\\d{4}-\\d{2}-\\d{2}_.*\\.(mov|mp4)$`, 'i');
export const isLessonFile = (name) => LESSON_FILE_RE.test(name || '');

// ---------------------------------------------------------------------------- pure helpers

// Hebrew text with every kind of quote mark dropped: 'רב"ש' / 'רב״ש' -> 'רבש', 'תע"ס' -> 'תעס'.
const normHe = (s) => String(s || '').replace(/["'״׳“”‘’`]/g, '');

// Which prefix a lesson file gets. Alex's system reads only this prefix to send the lesson's start
// and end to the lesson lineup, so it must be exact and in capitals.
//   SIHOT   the series "שיחות על הדרך"
//   PTICHA  "פתיחה לחכמת הקבלה" (Companion reports it to the lineup as TAS)
//   RABASH  the TES series that Rabash himself teaches
//   TAS     every other TES lesson
//   RAV     everything else, including lessons on Rabash's articles and letters
// -> {prefix, why}
export const prefixFor = ({sourceRef, collectionNames = [], fileName} = {}) => {
  const texts = [sourceRef, ...collectionNames].filter(Boolean);
  const all = normHe(texts.join(' | '));
  if (/שיחות על הדרך/.test(all)) return {prefix: 'SIHOT', why: 'שיחות על הדרך'};
  if (/פתיחה לחכמת הקבלה/.test(all) || /_bs-pticha/.test(fileName || '')) {
    return {prefix: 'PTICHA', why: 'פתיחה לחכמת הקבלה'};
  }
  const tesHit = texts.find(t => /תלמוד עשר הספירות|תעס/.test(normHe(t)));
  const isTes = !!tesHit || /_bs-tes/.test(fileName || '');
  if (isTes) {
    // A TES series given by Rabash: a TES text (series name or title) that also names Rabash.
    const rabashSeries = texts.find(t => /תלמוד עשר הספירות|תעס/.test(normHe(t)) && /רבש/.test(normHe(t)));
    if (rabashSeries) return {prefix: 'RABASH', why: `TES by Rabash: ${rabashSeries}`};
    return {prefix: 'TAS', why: tesHit ? `TES: ${tesHit}` : `TES file: ${fileName}`};
  }
  return {prefix: 'RAV', why: 'not TES, not שיחות על הדרך'};
};

// 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4' -> 'RAV_2003-06-01_lesson_rb-igeret-28_n1-1.mp4'
// The language/type/lecturer head is dropped, as in the routing folder today.
export const routingName = (prefix, parentName) => {
  const base = String(parentName || '').replace(/\.[A-Za-z0-9]+$/, '');
  const stem = base.replace(/^[a-z]{3}_[a-z]_[a-z]+_/, '');
  return `${prefix}_${stem}.mp4`;
};

// Sunday = 1 ... Saturday = 7, as in the weekday folders ('2_YOM-SHENI').
export const weekdayNumber = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay() + 1;

// The weekday folder among a type folder's entries: the one whose name starts with '<n>_'.
export const findWeekdayFolder = (entries, ymd) => {
  const n = weekdayNumber(ymd);
  const hits = (entries || []).filter(e => e.isDir && new RegExp(`^${n}_`).test(e.name));
  return hits.length === 1 ? hits[0].name : null;
};

// The kabbalahmedia file uid at the end of a lineup videoLink.
export const kmFileUidFromVideoLink = (link) => {
  if (typeof link !== 'string') return null;
  return link.split('?')[0].split('/').filter(Boolean).pop() || null;
};

const isHebPublished = (f) => /^heb_o_.*\.mp4$/i.test((f && f.name) || '') && !/_hd\.mp4$/i.test(f.name);

// Only what kabbalahmedia.info shows counts: published, not removed, and secure 0. MDB keeps old
// versions "published" but secure 1 (hidden), e.g. the 2008 TES 'shiur_bb' files that the lineup's
// videoLink still points at, whose .wmv parents are not in the backup.
const isPublic = (f) => !!f && !f.removed_at && f.published !== false && !(Number(f.secure) > 0);

// The public Hebrew original: the videoLink's file if it is public, else the newest public one.
// The newest (highest id) wins, not the API's order: a censored re-cut (…_n1-1.mp4) sits next to
// the old file (unit 4a2xovNP, 2026-12).
export const pickPublished = (files, videoLink) => {
  const want = kmFileUidFromVideoLink(videoLink);
  const pub = (files || []).filter(f => isPublic(f) && isHebPublished(f))
    .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  return pub.find(f => want && f.uid === want) || pub[0] || null;
};

// The month folders of the backup, newest first: '2026-12', '2026-11' ...
export const backupMonthsFor = (entries, limit) =>
  (entries || []).filter(e => e.isDir && /^\d{4}-\d{2}$/.test(e.name))
    .map(e => e.name).sort().reverse().slice(0, limit);

const recDateOf = (name) => ((String(name || '').match(/_(\d{4}-\d{2}-\d{2})_/) || [])[1]) || null;

// ---------------------------------------------------------------------------- the run

// deps: {
//   fetchJson(url)                         lineup; rejects with err.status on HTTP errors
//   lineupBase?
//   mdb: {unitByUid(uid) -> unit|null, unitFiles(id) -> [file], file(id) -> file|null,
//         unitCollections(id) -> [names]}  (file: {id, uid, name, sha1, parent_id, published, removed_at})
//   fs:  {list(dir) -> [{name, isDir, size, mtimeMs}] | null (missing), join(...parts),
//         exists(path), remove(path)}
//   sha1(path, stat) -> hex                 (the runner caches by path/size/mtime)
//   convert(src, dest) -> {ok, error?}      writes dest atomically
//   now?, dryRun?, log?
// }
// config: {backupRoot, routingRoot, typeFolder?, backupMonths?, lookaheadDays?, maxConversions?,
//          replaceOld? (default true), date? (one day only)}
// -> {state, days, events, problems, newProblems, resolved, summary}
export const runLineupRouting = async (prevState, deps, config) => {
  const now = deps.now || new Date();
  const nowMs = now.getTime();
  const log = deps.log || (() => {});
  const dryRun = !!deps.dryRun;
  const fs = deps.fs;
  const typeFolder = config.typeFolder || DEFAULT_TYPE_FOLDER;
  const replaceOld = config.replaceOld !== false;
  const maxConversions = Number(config.maxConversions) || DEFAULT_MAX_CONVERSIONS;
  const today = israelToday(now);

  const state = JSON.parse(JSON.stringify(prevState || {}));
  state.written = state.written || {};   // dest path -> {date, prefix, parentSha1, parentName, src, writtenAt}
  const prevProblems = state.problems || {};
  const events = [];
  const problems = {};
  const problem = (key, text) => { problems[key] = text; };

  // 1. The lineup, from yesterday's week (sessions past midnight) to the lookahead.
  const from = config.date || today;
  const to = config.date || addDays(today, Number(config.lookaheadDays) || DEFAULT_LOOKAHEAD_DAYS);
  const weekStarts = new Set([weekStartOf(addDays(from, -1)), weekStartOf(from), weekStartOf(to)]);
  const weeks = [];
  for (const ws of [...weekStarts].sort()) {
    try {
      weeks.push({weekStart: ws, data: await deps.fetchJson(`${deps.lineupBase || LINEUP_API}/api/lineup/${ws}`)});
    } catch (ex) {
      if (ex && ex.status === 404) { weeks.push({weekStart: ws, data: null}); continue; }
      throw ex;   // a dead lineup must never read as "nothing scheduled"
    }
  }
  const allDays = planDays(weeks).filter(d => d.date >= from && d.date <= to);

  // The old lessons of each day's first session, in rundown order. Other sessions have no routing
  // folder yet and are reported.
  const days = allDays.map(day => {
    const out = {date: day.date, weekday: day.weekday, lessons: [], session: day.sessions[0] || null, notes: []};
    day.sessions.forEach((session, si) => {
      session.slots.forEach(slot => {
        if (slot.slotType !== 'recorded_lesson' || !slot.lesson || isEligible(slot.lesson)) return;
        if (si > 0) {
          out.notes.push(`${session.start}: ${slot.lesson.sourceRef || slot.lesson.id} not handled (no routing folder for this session)`);
          return;
        }
        out.lessons.push({slot, lesson: slot.lesson, part: slot.lessonPart || null});
      });
    });
    return out;
  }).filter(d => d.lessons.length || d.notes.length);

  // 2. The backup index: file name -> entries, over the newest month folders, two levels deep
  //    (<month>/<type>/<file>). Built only if some lesson needs it.
  // Cached only once complete: a listing that fails part-way (SMB drop, ETIMEDOUT) must not leave
  // an empty or partial index that makes every later lesson look "not in the backup yet".
  let backupIndex = null;
  const buildBackupIndex = async () => {
    if (backupIndex) return backupIndex;
    const index = new Map();
    const top = await fs.list(config.backupRoot);
    if (!top) throw new Error(`backup folder not reachable: ${config.backupRoot}`);
    for (const month of backupMonthsFor(top, Number(config.backupMonths) || DEFAULT_BACKUP_MONTHS)) {
      const monthDir = fs.join(config.backupRoot, month);
      for (const sub of (await fs.list(monthDir)) || []) {
        const add = (dir, e) => {
          const entry = {...e, path: fs.join(dir, e.name)};
          if (!index.has(e.name)) index.set(e.name, []);
          index.get(e.name).push(entry);
        };
        if (!sub.isDir) { add(monthDir, sub); continue; }
        const subDir = fs.join(monthDir, sub.name);
        ((await fs.list(subDir)) || []).filter(e => !e.isDir).forEach(e => add(subDir, e));
      }
    }
    backupIndex = index;
    return backupIndex;
  };

  // Find the parent in the backup: same name first, then any file of the same recording date;
  // accept only a sha1 match.
  const findInBackup = async (parent) => {
    const index = await buildBackupIndex();
    const tried = new Set();
    const check = async (entry) => {
      if (tried.has(entry.path)) return null;
      tried.add(entry.path);
      const sha1 = await deps.sha1(entry.path, entry);
      return sha1 && sha1.toLowerCase() === String(parent.sha1).toLowerCase() ? entry : null;
    };
    for (const e of index.get(parent.name) || []) {
      const hit = await check(e);
      if (hit) return {entry: hit, how: 'name'};
    }
    const rec = recDateOf(parent.name);
    if (rec) {
      for (const [name, list] of index) {
        if (!name.includes(`_${rec}_`)) continue;
        for (const e of list) {
          if (e.size && parent.size && Number(e.size) !== Number(parent.size)) continue;
          const hit = await check(e);
          if (hit) return {entry: hit, how: 'sha1'};
        }
      }
    }
    return null;
  };

  // lineup lesson -> {prefix, why, parent, published} or {error}
  const unitCache = new Map();
  const resolveLesson = async (lesson) => {
    const cu = cuUidFromKmPageLink(lesson.kmPageLink);
    if (!cu) return {error: 'lesson has no kabbalahmedia unit link'};
    if (!unitCache.has(cu)) {
      unitCache.set(cu, (async () => {
        const unit = await deps.mdb.unitByUid(cu);
        if (!unit) return {error: `unit ${cu} not found in MDB`};
        const files = await deps.mdb.unitFiles(unit.id);
        const published = pickPublished(files, lesson.videoLink);
        if (!published) return {error: `unit ${cu} has no published Hebrew file`};
        if (!published.parent_id) return {error: `${published.name} has no parent file in MDB`};
        const parent = await deps.mdb.file(published.parent_id);
        if (!parent || !parent.sha1 || !parent.name) return {error: `parent of ${published.name} not found in MDB`};
        let collectionNames = [];
        try { collectionNames = await deps.mdb.unitCollections(unit.id); } catch (ex) { /* prefix falls back to the title */ }
        const {prefix, why} = prefixFor({sourceRef: lesson.sourceRef, collectionNames, fileName: published.name});
        return {cu, published, parent, prefix, why};
      })());
    }
    return unitCache.get(cu);
  };

  // 3. Each day, nearest first.
  let conversions = 0;
  for (const day of days) {
    day.notes.forEach((n, i) => problem(`note:${day.date}:${i}`, `${day.date}: ${n}`));
    const session = day.session;
    if (!session) continue;
    const startMs = session.startAt.getTime();
    const sessionMs = session.endAt.getTime() - startMs;
    // The weekday folder still holds last week's files until that broadcast is over.
    const prevEndMs = startMs - 7 * 24 * 3600 * 1000 + sessionMs + ON_AIR_GRACE_MS;
    day.status = 'waiting';
    if (!config.date && nowMs >= startMs) { day.status = 'on air or past'; continue; }

    const typeDir = fs.join(config.routingRoot, typeFolder);
    const typeEntries = await fs.list(typeDir);
    if (!typeEntries) { problem('routing-missing', `routing folder not reachable: ${typeDir}`); day.status = 'problem'; continue; }
    const weekdayFolder = findWeekdayFolder(typeEntries, day.date);
    if (!weekdayFolder) {
      problem(`weekday:${day.date}`, `${day.date}: no single '${weekdayNumber(day.date)}_' folder in ${typeDir}`);
      day.status = 'problem';
      continue;
    }
    const destDir = fs.join(typeDir, weekdayFolder);
    day.destDir = destDir;

    let allReady = true;
    const wanted = new Set();
    for (const item of day.lessons) {
      const {lesson, part} = item;
      const label = lesson.sourceRef || lesson.id;
      let r;
      try {
        r = await resolveLesson(lesson);
      } catch (ex) {
        r = {error: `MDB lookup failed: ${ex.message}`};
      }
      if (r.error) {
        item.status = 'problem'; item.reason = r.error; allReady = false;
        problem(`lesson:${day.date}:${lesson.id}`, `${day.date} ${label}: ${r.error}`);
        continue;
      }
      item.prefix = r.prefix; item.why = r.why; item.parent = r.parent;
      if (part && (part.startTimecode || part.endTimecode)) {
        item.note = `the lineup marks part ${part.partNumber || ''}; the whole file is routed`;
      }
      const name = routingName(r.prefix, r.parent.name);
      const dest = fs.join(destDir, name);
      item.dest = dest; item.name = name;
      wanted.add(name);

      const prev = state.written[dest];
      if (prev && prev.parentSha1 === r.parent.sha1 && await fs.exists(dest)) {
        item.status = 'ready';
        continue;
      }
      if (nowMs < prevEndMs && !config.date) {
        item.status = 'waiting'; item.reason = 'last week\'s broadcast from this folder is not over yet'; allReady = false;
        continue;
      }

      let found;
      try {
        found = await findInBackup(r.parent);
      } catch (ex) {
        problem('backup-missing', ex.message);
        item.status = 'problem'; item.reason = ex.message; allReady = false;
        continue;
      }
      if (!found) {
        item.status = 'waiting'; item.reason = `${r.parent.name} (sha1 ${r.parent.sha1}) is not in the backup yet`; allReady = false;
        continue;
      }
      item.src = found.entry.path;
      const changed = !!prev && prev.parentSha1 !== r.parent.sha1;
      if (dryRun) {
        item.status = 'waiting'; item.reason = `would ${changed ? 're-convert (the file changed)' : 'convert'} ${found.entry.name}`;
        allReady = false;
        continue;
      }
      if (conversions >= maxConversions) {
        item.status = 'waiting'; item.reason = 'queued for the next run'; allReady = false;
        continue;
      }
      conversions += 1;
      log(`converting ${found.entry.path} -> ${dest}`);
      const res = await deps.convert(found.entry.path, dest);
      if (!res || !res.ok) {
        item.status = 'problem'; item.reason = `conversion failed: ${(res && res.error) || 'unknown'}`; allReady = false;
        problem(`convert:${dest}`, `${day.date} ${label}: conversion of ${found.entry.name} failed: ${(res && res.error) || 'unknown'}`);
        continue;
      }
      state.written[dest] = {date: day.date, prefix: r.prefix, parentSha1: r.parent.sha1, parentName: r.parent.name,
        src: found.entry.path, writtenAt: now.toISOString()};
      item.status = 'ready';
      events.push({kind: changed ? 'replaced' : 'routed',
        text: `${day.date} ${changed ? 're-converted (the file changed)' : 'routed'} ${name} (${r.why})`});
    }

    // 4. All of the day is in place: remove the other lesson files of this weekday folder.
    if (allReady && day.lessons.length) {
      day.status = 'ready';
      if (replaceOld) {
        for (const e of (await fs.list(destDir)) || []) {
          if (e.isDir || !isLessonFile(e.name) || wanted.has(e.name)) continue;
          const p = fs.join(destDir, e.name);
          if (dryRun) { events.push({kind: 'would-remove', text: `would remove ${p}`}); continue; }
          await fs.remove(p);
          delete state.written[p];
          events.push({kind: 'removed', text: `${day.date} removed ${e.name} from ${weekdayFolder}`});
        }
      }
    } else if (day.lessons.some(l => l.status === 'problem')) {
      day.status = 'problem';
    }
    if (day.status !== 'ready' && startMs - nowMs < LATE_ALERT_MS) {
      const missing = day.lessons.filter(l => l.status !== 'ready').map(l => `${l.lesson.sourceRef || l.lesson.id}: ${l.reason}`);
      problem(`late:${day.date}`, `${day.date} airs at ${session.start} and is not in the routing folder: ${missing.join('; ')}`);
    }
  }

  // Forget files written for days that have passed.
  Object.keys(state.written).forEach(p => { if (state.written[p].date < today) delete state.written[p]; });

  const newProblems = Object.keys(problems).filter(k => !prevProblems[k]).map(k => problems[k]);
  const resolved = Object.keys(prevProblems).filter(k => !problems[k]).map(k => prevProblems[k].text || prevProblems[k]);
  const stillSince = {};
  Object.keys(problems).forEach(k => {
    stillSince[k] = {text: problems[k], since: (prevProblems[k] && prevProblems[k].since) || now.toISOString()};
  });
  if (!dryRun) {
    state.problems = stillSince;
    state.lastRun = {at: now.toISOString(), ok: true};
  }

  const lessons = days.flatMap(d => d.lessons);
  const summary = {
    days: days.length,
    lessons: lessons.length,
    ready: lessons.filter(l => l.status === 'ready').length,
    waiting: lessons.filter(l => l.status === 'waiting').length,
    problem: lessons.filter(l => l.status === 'problem').length,
    conversions,
    problems: Object.keys(problems).length,
  };
  return {state, days, events, problems, newProblems, resolved, summary};
};

// ---------------------------------------------------------------------------- report

export const formatReport = (result) => {
  const lines = [];
  if (result.events.length) {
    lines.push('WHAT HAPPENED');
    result.events.forEach(e => lines.push(`  - ${e.text}`));
    lines.push('');
  }
  if (result.newProblems.length) {
    lines.push('NEW PROBLEMS');
    result.newProblems.forEach(t => lines.push(`  - ${t}`));
    lines.push('');
  }
  if (result.resolved.length) {
    lines.push('RESOLVED');
    result.resolved.forEach(t => lines.push(`  - ${t}`));
    lines.push('');
  }
  lines.push('UPCOMING OLD LESSONS (routing folder)');
  result.days.forEach(d => {
    lines.push('');
    lines.push(`${d.date} ${d.weekday}${d.session ? ` (broadcast ${d.session.start}-${d.session.end || '?'})` : ''}: ${d.status || '-'}`);
    if (d.destDir) lines.push(`  folder: ${d.destDir}`);
    d.lessons.forEach(l => {
      lines.push(`  ${l.status || '-'}  ${l.lesson.sourceRef || l.lesson.id} [rec ${String(l.lesson.recordingDate || '').slice(0, 10)}]`);
      if (l.name) lines.push(`      ${l.name}  (${l.prefix}: ${l.why})`);
      if (l.src) lines.push(`      from ${l.src}`);
      if (l.reason && l.status !== 'ready') lines.push(`      ${l.reason}`);
      if (l.note) lines.push(`      note: ${l.note}`);
    });
    d.notes.forEach(n => lines.push(`  ${n}`));
  });
  return lines.join('\n');
};

// Email only when something happened or a problem appeared or went away.
export const buildEmail = (result) => {
  if (!result.events.length && !result.newProblems.length && !result.resolved.length) return null;
  const s = result.summary;
  const what = result.newProblems.length ? 'problem'
    : result.events.some(e => e.kind === 'routed' || e.kind === 'replaced') ? `${s.conversions} routed`
      : result.events.length ? 'updated' : 'resolved';
  return {subject: `Lineup routing: ${what}`, text: formatReport(result)};
};

// ffmpeg filters that fit a video stream into 1920x1080 without stretching it: the picture keeps its
// display aspect ratio and the rest is black (4:3 gets bars on the sides).
export const fitFilters = (v) => {
  const square = !v.sample_aspect_ratio || ['1:1', '0:1'].includes(v.sample_aspect_ratio);
  if (Number(v.width) === 1920 && Number(v.height) === 1080 && square) return [];
  return [
    "scale=w='trunc(min(1920,1080*dar)/2)*2':h='trunc(min(1080,1920/dar)/2)*2':flags=lanczos",
    'pad=1920:1080:(ow-iw)/2:(oh-ih)/2',
    'setsar=1',
  ];
};

// Old SD masters are often interlaced pictures in a file flagged progressive, so the flag is not
// enough: the frames are measured with ffmpeg's idet filter. parseIdet adds its totals to `counts`.
export const parseIdet = (text, counts = {tff: 0, bff: 0, progressive: 0}) => {
  const re = /Multi frame detection:\s*TFF:\s*(\d+)\s*BFF:\s*(\d+)\s*Progressive:\s*(\d+)/g;
  for (const m of String(text || '').matchAll(re)) {
    counts.tff += Number(m[1]);
    counts.bff += Number(m[2]);
    counts.progressive += Number(m[3]);
  }
  return counts;
};

// The deinterlace filter for a video stream (25i -> 25p), or null. It goes before any scaling.
export const deinterlaceFilter = (v, {tff, bff, progressive}) => {
  const measured = tff + bff > 0.3 * (tff + bff + progressive);
  const flagged = !!v.field_order && !['progressive', 'unknown'].includes(v.field_order);
  if (!measured && !flagged) return null;
  const parity = measured ? (tff >= bff ? 'tff' : 'bff') : 'auto';
  return `bwdif=mode=send_frame:parity=${parity}:deint=all`;
};
