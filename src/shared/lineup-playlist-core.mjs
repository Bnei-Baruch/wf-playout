// Lineup playlists: builds the playout playlists for upcoming broadcast days straight from the
// lineup service (lineup.kab.info), ahead of time. See LINEUP-PLAYLISTS-README.md.
//
// Runs in Node (scripts/lineup-playlists.mjs, hourly on the playout Mac). Like collection-core it
// imports no tools.js (DefinePlugin env) and does all network I/O through injected deps; the
// editor imports its small pure helpers through lineup.js.
//
// The shape of a broadcast day, from GET /api/lineup/{weekStart}:
//   days[]   one per session: dayOfWeek, sessionIndex, broadcastStartTime/EndTime ('02:40')
//   slots[]  ordered by sortOrder. Only 'recorded_lesson' slots play from a file; every other
//            slot type (workshop, song, narrator_read, article_reading, ...) is a break.
// Back-to-back recorded_lesson slots become ONE playlist with one item per slot; a break between
// them starts a new playlist. Playlists are numbered 01, 02 ... per Israel calendar day, counting
// only lessons this job handles (recorded after RECORDED_AFTER).
//
// Names:
//   YYYY-MM-DD_NN  staged, written days ahead so they can be checked in the editor
//   NN             what playout and Companion read for the day on air; the next day's staged set is
//                  copied here once the previous session has ended ("promotion")
//
// What plays is in -> out: lesson-controller's /api/playlists totals sum(out - in) and Companion
// shows that, ignoring end_hafaka. So out is set to the end of the lineup part, equal to end_hafaka.
//
// Files: each lesson must have its 'mlt_s_' part file in the workflow DB (line.uid = the
// kabbalahmedia unit). A missing one is requested from partcut (POST /lesson), and the job is
// followed on later runs.

import {
  israelToday, addDays, israelLocalToDate, toHms, fingerprint, normHm,
} from './collection-core.mjs';
import {snapMs} from './keyframes.js';
import {buildHlsPath} from './hls-path.js';

export const LINEUP_API = 'https://lineup.kab.info';
export const PLAYLISTS_PATH = 'shidur/playlist';
export const STATE_FILE = '/opt/backup/state/lineup_playlists.json';
export const SYNC_KEY = 'lineup';

// Lessons recorded on or before this date are not handled (no mlt_s part files for that era).
export const RECORDED_AFTER = '2009-01-25';
// Companion shows numbered playlists 01..12 only.
export const MAX_NUMBERED = 12;
// How far the workflow file's length may be from the lineup's published length. One limit for every
// slot, parts included.
export const LENGTH_TOLERANCE_SEC = 5;
// How far before the lineup's start a stored playlist may start: the in point sits on a keyframe.
export const EARLY_START_MS = 1500;
export const DEFAULT_LOOKAHEAD_DAYS = 7;
// A group still not ready this close to its session start gets one escalation email.
export const LATE_ALERT_MS = 6 * 3600 * 1000;
// A session counts as on air until this long after its scheduled end (broadcasts run long).
export const ON_AIR_GRACE_MS = 15 * 60 * 1000;
// A session with no end time is assumed to run this long.
const DEFAULT_SESSION_MS = 3 * 3600 * 1000;
// partcut said done but the workflow DB still has no mlt_s record after this long: a problem.
const PARTCUT_DONE_GRACE_MS = 6 * 3600 * 1000;
// A hand-made NN dated within this long before the day's first session is someone's preparation
// for that day and is never replaced; anything older is left over from an earlier day.
const FOREIGN_FRESH_MS = 24 * 3600 * 1000;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---------------------------------------------------------------------------- pure helpers
// Shared with the editor through src/shared/lineup.js.

// '0:46:04' / '01:46:04' -> ms. Null for anything else - a bad timecode must not silently
// become the top of the file.
export const parseTimecode = (tc) => {
  if (typeof tc !== 'string') return null;
  const m = tc.trim().match(/^(\d+):([0-5]\d):([0-5]\d)$/);
  if (!m) return null;
  return ((Number(m[1]) * 3600) + (Number(m[2]) * 60) + Number(m[3])) * 1000;
};

// A cut mark is read as the lineup reads it: '42:49' is minutes:seconds, '0:42:49' h:mm:ss.
const parseCutMark = (tc) => {
  const m = String(tc).trim().match(/^(\d+):([0-5]\d)$/);
  return m ? ((Number(m[1]) * 60) + Number(m[2])) * 1000 : parseTimecode(String(tc));
};

const hasMark = (v) => v !== null && v !== undefined && String(v).trim() !== '';

// The cut marked for a slot with no part: the slot's pair when it has both, else the lesson's,
// else whatever single mark there is. Null when nothing is marked.
export const cutMarksOf = ({slot, lesson}) => {
  const pairOf = (o) => ({start: o && o.startTimecode, end: o && o.endTimecode});
  const s = pairOf(slot);
  const l = pairOf(lesson);
  if (hasMark(s.start) && hasMark(s.end)) return s;
  if (hasMark(l.start) || hasMark(l.end)) return l;
  return hasMark(s.start) || hasMark(s.end) ? s : null;
};

export const cuUidFromKmPageLink = (link) =>
  (typeof link === 'string' ? (link.match(/\/cu\/([A-Za-z0-9_-]+)/) || [])[1] : undefined) || null;

export const hasConverted = (r) => !!(r && r.source && r.source.converted && r.source.converted.filename);

export const filePathOf = (record) =>
  record.source.converted.filename.split('/backup/files/sources/')[1] || null;

// The part file partcut publishes for one lesson unit.
export const isMltSPart = (r) => /^mlt_s_/.test((r && r.file_name) || '') && hasConverted(r);

// Sunday of the Israel week containing ymd: the lineup's weekStart.
export const weekStartOf = (ymd) => addDays(ymd, -new Date(`${ymd}T12:00:00Z`).getUTCDay());

export const numberName = (n) => String(n).padStart(2, '0');
export const stagedName = (date, nn) => `${date}_${nn}`;
const isNumberName = (name) => /^\d{2}$/.test(name);
const stagedNameRe = /^(\d{4}-\d{2}-\d{2})_(\d{2})$/;

const recordedOn = (lesson) => String((lesson && lesson.recordingDate) || '').slice(0, 10);
export const isEligible = (lesson) => {
  const d = recordedOn(lesson);
  return !!d && d > RECORDED_AFTER;
};

// Unedited = still carries our marker and the content is what the marker says we wrote.
const isOursUnedited = (p) => !!(p && p.sync && p.sync.key === SYNC_KEY &&
  fingerprint(p.playlist || []) === p.sync.fingerprint);

const fmtMs = (ms) => (ms === null || ms === undefined ? '-' : toHms(Math.round(ms / 1000)));

// ---------------------------------------------------------------------------- plan

// weeks: [{weekStart: 'YYYY-MM-DD', data}] (data null when the lineup has no such week).
// -> days: [{date, weekday, sessions[], groups[], skipped[], warnings[]}], dates ascending.
//    A group is one future playlist: {date, number, name, staged, startAt, sessionStart, members[]}
//    where a member is {slot, lesson, part}.
export const planDays = (weeks) => {
  const byDate = new Map();
  const dayOf = (date) => {
    if (!byDate.has(date)) {
      byDate.set(date, {date, weekday: WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()],
        sessions: [], groups: [], skipped: [], warnings: []});
    }
    return byDate.get(date);
  };

  weeks.forEach(({weekStart, data}) => {
    ((data && data.days) || []).forEach(d => {
      const date = addDays(weekStart, Number(d.dayOfWeek) || 0);
      const start = normHm(d.broadcastStartTime);
      const end = normHm(d.broadcastEndTime);
      // The lineup keeps placeholder sessions (e.g. Saturday's sessionIndex 1) with no times and
      // no slots. Left in, one would sort first at 00:00 and move the day's promotion deadline.
      if (!start && !(d.slots || []).length) return;
      const startAt = israelLocalToDate(date, start || '00:00');
      let endAt = end ? israelLocalToDate(date, end) : new Date(startAt.getTime() + DEFAULT_SESSION_MS);
      if (endAt <= startAt) endAt = new Date(endAt.getTime() + 24 * 3600 * 1000);   // past midnight
      dayOf(date).sessions.push({
        date, sessionIndex: Number(d.sessionIndex) || 0, label: d.sessionLabel || null,
        start, end, startAt, endAt,
        slots: (d.slots || []).slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)),
      });
    });
  });

  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  days.forEach(day => {
    day.sessions.sort((a, b) => a.startAt - b.startAt || a.sessionIndex - b.sessionIndex);
    const seenSkipped = new Set();
    const runs = [];
    day.sessions.forEach(session => {
      let run = null;
      const close = () => { if (run && run.members.length) runs.push(run); run = null; };
      session.slots.forEach(slot => {
        if (slot.slotType !== 'recorded_lesson') { close(); return; }
        const lesson = slot.lesson;
        if (!lesson) {
          day.warnings.push(`${session.start || ''} slot ${slot.sortOrder}: recorded lesson with no lesson assigned yet`);
          return;
        }
        if (!isEligible(lesson)) {
          if (!seenSkipped.has(lesson.id)) {
            seenSkipped.add(lesson.id);
            day.skipped.push({sourceRef: lesson.sourceRef, recordingDate: recordedOn(lesson), kmPageLink: lesson.kmPageLink});
          }
          if (run) run.droppedOld = true;
          return;
        }
        const part = slot.lessonPart ||
          (slot.lessonPartId ? ((lesson.parts || []).find(p => p.id === slot.lessonPartId) || null) : null);
        if (!run) run = {session, members: [], droppedOld: false};
        run.members.push({slot, lesson, part});
      });
      close();
    });
    runs.forEach((run, i) => {
      const number = numberName(i + 1);
      day.groups.push({
        date: day.date, number, name: number, staged: stagedName(day.date, number),
        startAt: run.session.startAt, sessionStart: run.session.start,
        members: run.members, droppedOld: run.droppedOld,
      });
    });
    if (runs.length > MAX_NUMBERED) {
      day.warnings.push(`${runs.length} playlists needed; Companion shows only 01-${numberName(MAX_NUMBERED)}`);
    }
  });
  return days;
};

// The stretch of the file a slot plays, on the mlt_s part file's own timeline (origin 0).
// -> {inMs, endMs, cut?} or {error}
export const clipFor = (member, fileMs) => {
  const {part, lesson} = member;
  let inMs;
  let endMs;
  let cut = false;
  if (part) {
    inMs = parseTimecode(part.startTimecode);
    endMs = parseTimecode(part.endTimecode);
    if (inMs === null || endMs === null || endMs <= inMs) {
      return {error: `part ${part.partNumber || ''} has unreadable timecodes (${part.startTimecode} -> ${part.endTimecode})`};
    }
  } else {
    inMs = 0;
    endMs = Math.floor(Number(lesson.videoDurationSec) || 0) * 1000 || fileMs;
    const marks = cutMarksOf(member);
    if (marks) {
      cut = true;
      const from = hasMark(marks.start) ? parseCutMark(marks.start) : 0;
      const to = hasMark(marks.end) ? parseCutMark(marks.end) : endMs;
      if (from === null || to === null || to <= from) {
        return {error: `unreadable cut in the lineup (${marks.start || '-'} -> ${marks.end || '-'})`};
      }
      inMs = from;
      endMs = to;
    }
  }
  if (inMs >= fileMs) {
    return {error: `${cut ? 'the cut' : 'part'} starts at ${fmtMs(inMs)}, after the end of the file (${fmtMs(fileMs)})`};
  }
  return {inMs, endMs: Math.min(endMs, fileMs), ...(cut ? {cut} : {})};
};

// What a stored playlist gets wrong against the lineup's slots: the same lessons in the same order,
// each ending exactly where the lineup ends it and starting no later, and at most EARLY_START_MS
// earlier. -> [text], empty when it matches.
export const mismatchesOf = (name, playlist, members) => {
  const rows = (playlist && playlist.playlist) || [];
  const wrong = (text) => `${name} does not match the lineup: ${text}`;
  const sameLesson = (row, {lesson}) => (row.lineup && row.lineup.lessonId
    ? row.lineup.lessonId === lesson.id
    : !!row.uid && row.uid === cuUidFromKmPageLink(lesson.kmPageLink));
  if (rows.length !== members.length || rows.some((row, i) => !sameLesson(row, members[i]))) {
    const held = rows.map(r => (r.lineup && r.lineup.sourceRef) || r.file_name || r.uid).join(' + ');
    const said = members.map(m => m.lesson.sourceRef || m.lesson.id).join(' + ');
    return [wrong(`holds ${held || 'nothing'} but the lineup says ${said || 'nothing'}`)];
  }
  const out = [];
  rows.forEach((row, i) => {
    const item = rows.length > 1 ? ` (item ${i + 1})` : '';
    const clip = clipFor(members[i], Math.floor(Number(row.duration) * 1000) || Infinity);
    if (clip.error) { out.push(wrong(`${clip.error}${item}`)); return; }
    // inpoint/outpoint are arrays (one entry per pair), scalars in old playlists.
    const inMs = Number([].concat(row.inpoint)[0]);
    const outMs = Number([].concat(row.outpoint).pop());
    const early = clip.inMs - inMs;
    if (outMs === clip.endMs && early >= 0 && early <= EARLY_START_MS) return;
    out.push(wrong(`plays ${fmtMs(inMs)} -> ${fmtMs(outMs)} but the lineup says ` +
      `${fmtMs(clip.inMs)} -> ${fmtMs(clip.endMs)}${item}`));
  });
  return out;
};

// ---------------------------------------------------------------------------- the run

// state: the persisted record (see STATE shape in the README); a copy is returned updated.
// deps: {
//   fetchJson(url)          parsed JSON; rejects on failure, with err.status on an HTTP error
//   wfBase, lineupBase?     workflow DB and lineup service base URLs
//   jsdb: {get(path), put(path, data), del(path)}
//   partcut: {submit(uid) -> {ok, status, data|error}, job(id) -> json|null (404)} | null
//   getKeyframes(file_path, durationSec) -> {ok, times}
//   now?, dryRun?, log?
// }
// opts: {lookaheadDays?, date? (one broadcast day only), promoteDate? (force promotion of a day)}
// -> {state, days, ops, events, problems, newProblems, summary}
export const runLineupPlaylists = async (prevState, deps, opts = {}) => {
  const now = deps.now || new Date();
  const nowMs = now.getTime();
  const log = deps.log || (() => {});
  const lineupBase = deps.lineupBase || LINEUP_API;
  const dryRun = !!deps.dryRun;
  const today = israelToday(now);

  const state = JSON.parse(JSON.stringify(prevState || {}));
  state.partcut = state.partcut || {};
  state.staged = state.staged || {};
  state.promoted = state.promoted || {date: null, names: {}};
  const prevProblems = state.problems || {};

  const events = [];    // things that happened this run: {kind, text}
  const problems = {};  // key -> text, everything wrong right now
  const problem = (key, text) => { problems[key] = text; };

  // 1. The lineup. Yesterday's week too when today is Sunday, so a session that runs past
  //    midnight into today is still known (it decides whether something is on air).
  const from = opts.date || today;
  const to = opts.date || addDays(today, Number(opts.lookaheadDays) || DEFAULT_LOOKAHEAD_DAYS);
  const weekStarts = new Set([weekStartOf(addDays(from, -1)), weekStartOf(from), weekStartOf(to)]);
  const weeks = [];
  for (const ws of [...weekStarts].sort()) {
    try {
      weeks.push({weekStart: ws, data: await deps.fetchJson(`${lineupBase}/api/lineup/${ws}`)});
    } catch (ex) {
      if (ex && ex.status === 404) { weeks.push({weekStart: ws, data: null}); continue; }
      throw ex;   // a dead lineup service must never read as "nothing is scheduled"
    }
  }
  const allDays = planDays(weeks);
  const allSessions = allDays.flatMap(d => d.sessions);
  const firstStartOf = (day) => (day.sessions.length ? day.sessions[0].startAt : null);

  // Days this run builds. Without --date, only days whose first session is still ahead: a day
  // on air is frozen.
  const days = allDays.filter(d => {
    if (d.date < from || d.date > to) return false;
    if (opts.date) return true;
    const first = firstStartOf(d);
    return !!first && first.getTime() > nowMs;
  });

  // 2. Resolve every lesson of every group to its mlt_s file, asking partcut for missing ones.
  const wfCache = new Map();
  const wfFind = async (cu) => {
    if (!wfCache.has(cu)) {
      const list = await deps.fetchJson(`${deps.wfBase}/source/js/line?uid=${cu}`);
      wfCache.set(cu, (Array.isArray(list) ? list : []).find(isMltSPart) || null);
    }
    return wfCache.get(cu);
  };

  const partcutStep = async (cu, lesson) => {
    const ref = lesson.sourceRef || cu;
    const entry = state.partcut[cu];
    if (!deps.partcut) return {status: 'problem', reason: 'no mlt_s file, and partcut is not configured (PARTCUT_URL/PARTCUT_TOKEN)'};
    if (entry && entry.refused) {
      problem(`partcut-refused:${cu}`, `partcut refused ${cu} (${ref}): ${entry.error}`);
      return {status: 'problem', reason: `partcut refused: ${entry.error}`};
    }
    if (!entry || !entry.job) {
      if (dryRun) return {status: 'waiting', reason: 'no mlt_s file; would ask partcut'};
      let res;
      try {
        res = await deps.partcut.submit(cu);
      } catch (ex) {
        problem('partcut-unreachable', `partcut unreachable: ${ex.message}`);
        return {status: 'waiting', reason: 'no mlt_s file; partcut unreachable, will retry'};
      }
      if (res.ok && res.data && res.data.job) {
        state.partcut[cu] = {job: res.data.job, status: 'queued', submittedAt: now.toISOString(), sourceRef: ref};
        events.push({kind: 'partcut', text: `asked partcut for ${cu} (${ref}): job ${res.data.job}`});
        log(`partcut job ${res.data.job} for ${cu}`);
        return {status: 'waiting', reason: `partcut job ${res.data.job} queued`};
      }
      if (res.status === 400) {
        state.partcut[cu] = {refused: true, error: res.error || 'HTTP 400', at: now.toISOString(), sourceRef: ref};
        events.push({kind: 'partcut', text: `partcut refused ${cu} (${ref}): ${res.error || 'HTTP 400'}`});
        problem(`partcut-refused:${cu}`, `partcut refused ${cu} (${ref}): ${res.error || 'HTTP 400'}`);
        return {status: 'problem', reason: `partcut refused: ${res.error || 'HTTP 400'}`};
      }
      problem('partcut-unreachable', `partcut answered ${res.status} for ${cu}: ${res.error || ''}`.trim());
      return {status: 'waiting', reason: `no mlt_s file; partcut answered ${res.status}, will retry`};
    }

    let job;
    try {
      job = await deps.partcut.job(entry.job);
    } catch (ex) {
      problem('partcut-unreachable', `partcut unreachable: ${ex.message}`);
      return {status: 'waiting', reason: `partcut job ${entry.job} (status unknown: partcut unreachable)`};
    }
    if (!job) {
      // partcut forgot the job (its store was reset): ask again next run.
      delete state.partcut[cu];
      return {status: 'waiting', reason: `partcut job ${entry.job} is gone; will ask again`};
    }
    const was = entry.status;
    entry.status = job.status;
    entry.step = job.step || null;
    if (['queued', 'waiting', 'running'].includes(job.status)) {
      return {status: 'waiting', reason: `partcut job ${entry.job} ${job.status}${job.step ? ` (${job.step})` : ''}`};
    }
    if (job.status === 'done') {
      if (was !== 'done') {
        entry.finishedAt = job.finished || now.toISOString();
        events.push({kind: 'partcut', text: `partcut job ${entry.job} done for ${cu} (${ref})`});
      }
      const since = Date.parse(entry.finishedAt);
      if (Number.isFinite(since) && nowMs - since > PARTCUT_DONE_GRACE_MS) {
        problem(`partcut-no-file:${cu}`, `partcut job ${entry.job} finished for ${cu} (${ref}) but the workflow DB still has no mlt_s file`);
        return {status: 'problem', reason: `partcut done, but no mlt_s file in the workflow DB`};
      }
      return {status: 'waiting', reason: `partcut job ${entry.job} done; waiting for the workflow DB`};
    }
    // done_with_exceptions / failed: report, never resubmit on our own.
    const part = (job.result && job.result[cu]) || {};
    const why = [job.status, part.status, part.reason, job.error].filter(Boolean).join(': ');
    if (was !== job.status) {
      entry.finishedAt = job.finished || now.toISOString();
      events.push({kind: 'partcut', text: `partcut job ${entry.job} for ${cu} (${ref}) ended ${why}`});
    }
    problem(`partcut-failed:${cu}`,
      `partcut job ${entry.job} for ${cu} (${ref}) ended ${why}. To retry: node scripts/lineup-playlists.mjs --retry ${cu}`);
    return {status: 'problem', reason: `partcut ${why}`};
  };

  const resolveMember = async (member) => {
    const {lesson} = member;
    const cu = cuUidFromKmPageLink(lesson.kmPageLink);
    if (!cu) return {status: 'problem', reason: 'lesson has no kabbalahmedia unit link'};
    const record = await wfFind(cu);
    if (!record) return {cu, ...(await partcutStep(cu, lesson))};
    const fileSec = Number(record.source.converted.duration) || 0;
    const lineupSec = Number(lesson.videoDurationSec) || 0;
    if (lineupSec && Math.abs(fileSec - lineupSec) > LENGTH_TOLERANCE_SEC) {
      return {cu, record, status: 'problem',
        reason: `${record.file_name} is ${fmtMs(fileSec * 1000)} but the lineup lesson is ${fmtMs(lineupSec * 1000)}`};
    }
    return {cu, record, status: 'ready'};
  };

  const buildRow = async (member, record, group) => {
    const c = record.source.converted;
    const file_path = filePathOf(record);
    const fileMs = Math.floor((Number(c.duration) || 0) * 1000);
    const clip = clipFor(member, fileMs);
    if (clip.error) return {error: clip.error};
    let inMs = clip.inMs;
    const kf = deps.getKeyframes ? await deps.getKeyframes(file_path, Number(c.duration)) : null;
    if (kf && kf.ok && kf.times) {
      const snapped = snapMs(kf.times, inMs);
      // Never let a snap collapse the clip (same guard as PlayBrowser.snapPairIn).
      if (clip.endMs - snapped >= 100) inMs = snapped;
    }
    const {slot, lesson, part} = member;
    return {
      row: {
        source_id: record.source_id, sha1: record.sha1, file_name: record.file_name,
        uid: (record.line && record.line.uid) || null, file_uid: c.file_uid, duration: c.duration,
        file_path,
        hls_path: buildHlsPath(file_path, {inMs, outMs: clip.endMs}),
        isHls: true,
        inpoint: [inMs],
        outpoint: [clip.endMs],
        end_hafaka: clip.endMs,
        sadnaInOuts: [],
        shiftAudio: 0,
        shiftVideo: 0,
        lineup: {
          lessonId: lesson.id, partId: part ? part.id : null, partNumber: part ? part.partNumber : null,
          sourceRef: lesson.sourceRef || null, originMs: 0, slotId: slot.id,
          broadcastDate: group.date, sessionStart: group.sessionStart,
          openingStatement: (part && part.openingStatement) || null,
          closingStatement: (part && part.closingStatement) || null,
        },
      },
      keyframes: !!(kf && kf.ok),
    };
  };

  for (const day of days) {
    day.warnings.forEach((w, i) => problem(`warn:${day.date}:${i}:${w}`, `${day.date}: ${w}`));
    for (const group of day.groups) {
      const lessons = [];
      let status = 'ready';
      const reasons = [];
      for (const m of group.members) {
        const r = await resolveMember(m);
        lessons.push({member: m, ...r});
        if (r.status !== 'ready') {
          reasons.push(`${m.lesson.sourceRef || r.cu || m.lesson.id}: ${r.reason}`);
          if (r.status === 'problem' || status === 'ready') status = r.status === 'problem' ? 'problem' : 'waiting';
        }
      }
      group.lessons = lessons;
      if (status === 'ready') {
        const rows = [];
        for (const l of lessons) {
          const built = await buildRow(l.member, l.record, group);
          if (built.error) { status = 'problem'; reasons.push(`${l.member.lesson.sourceRef}: ${built.error}`); break; }
          rows.push(built.row);
          l.keyframes = built.keyframes;
        }
        if (status === 'ready') {
          const fp = fingerprint(rows);
          group.desired = {
            autoplay: false,
            playlist: rows,
            date: group.startAt.toUTCString(),
            total: toHms(rows.reduce((sum, r) => sum + (r.outpoint[0] - r.inpoint[0]), 0) / 1000),
            sync: {key: SYNC_KEY, fingerprint: fp, date: group.date, number: group.number,
              slotKey: group.members.map(m => m.slot.id).join('+')},
          };
          group.fp = fp;
        }
      }
      group.status = status;
      group.reason = reasons.join('; ');
      if (status === 'problem') problem(`group:${group.staged}`, `${group.staged}: ${group.reason}`);
      if (status === 'waiting' && group.startAt.getTime() - nowMs < LATE_ALERT_MS) {
        problem(`late:${group.staged}`,
          `${group.staged} airs at ${group.sessionStart} on ${group.date} and is still not ready: ${group.reason}`);
      }
    }
  }

  // 3. Reconcile the staged playlists against the store.
  const db = (await deps.jsdb.get(PLAYLISTS_PATH)) || {};
  const view = {...db};   // the store as it will be after this run's ops
  const ops = [];
  const put = (name, data) => { ops.push({op: 'put', name, data}); view[name] = data; };
  const del = (name) => { ops.push({op: 'del', name}); delete view[name]; };

  const builtDates = new Set(days.map(d => d.date));
  for (const day of days) {
    const wanted = new Set();
    for (const g of day.groups) {
      wanted.add(g.staged);
      const existing = db[g.staged];
      const ours = state.staged[g.staged];
      if (!g.desired) {
        // Not ready. A playlist we wrote earlier for a different set of slots is now wrong.
        if (existing && isOursUnedited(existing) && existing.sync.slotKey !== g.members.map(m => m.slot.id).join('+')) {
          del(g.staged);
          delete state.staged[g.staged];
          g.action = 'deleted';
        } else {
          g.action = existing ? 'kept' : 'none';
        }
        continue;
      }
      if (!existing) {
        put(g.staged, g.desired);
        state.staged[g.staged] = {fp: g.fp};
        g.action = 'created';
      } else if (isOursUnedited(existing)) {
        if (existing.sync.fingerprint === g.fp && existing.date === g.desired.date) {
          g.action = 'unchanged';
        } else {
          put(g.staged, g.desired);
          state.staged[g.staged] = {fp: g.fp};
          g.action = 'updated';
        }
      } else if (ours) {
        g.action = 'edited';   // saved by hand in the editor: the operator's version wins
      } else {
        g.action = 'conflict';
        problem(`conflict:${g.staged}`, `${g.staged} already exists and was not written by this job; left alone`);
      }
    }
    // Our staged playlists for this day that the lineup no longer wants.
    Object.keys(db).forEach(name => {
      const m = name.match(stagedNameRe);
      if (!m || m[1] !== day.date || wanted.has(name)) return;
      if (isOursUnedited(db[name])) {
        del(name);
        delete state.staged[name];
        events.push({kind: 'staged', text: `deleted ${name}: no longer in the lineup`});
      }
    });
  }
  days.forEach(d => d.groups.forEach(g => {
    if (g.action === 'created' || g.action === 'updated' || g.action === 'deleted') {
      events.push({kind: 'staged', text: `${g.action} ${g.staged}`});
    }
  }));

  // Cleanup: our staged playlists for days that have passed.
  Object.keys(db).forEach(name => {
    const m = name.match(stagedNameRe);
    if (!m || m[1] >= today || builtDates.has(m[1])) return;
    if (db[name] && db[name].sync && db[name].sync.key === SYNC_KEY) {
      del(name);
      delete state.staged[name];
    }
  });
  Object.keys(state.staged).forEach(name => {
    const m = name.match(stagedNameRe);
    if (m && m[1] < today) delete state.staged[name];
  });

  // 4. Promotion: copy the next day's staged set to 01..NN once nothing is on air.
  const onAir = allSessions.some(s => nowMs >= s.startAt.getTime() && nowMs < s.endAt.getTime() + ON_AIR_GRACE_MS);
  // Each broadcast session is its own lineup: its playlists are promoted to 01.. on their own.
  let target = null;    // {day, session}
  const sessionsOf = (day) => day.sessions.map(session => ({day, session}));
  if (opts.promoteDate) {
    // The day's next session that has not ended, else its last one.
    const list = allDays.filter(d => d.date === opts.promoteDate).flatMap(sessionsOf);
    target = list.find(t => t.session.endAt.getTime() > nowMs) || list[list.length - 1] || null;
  } else if (!onAir && !opts.date) {
    // The next session, even one with nothing for us: its 01.. must not keep showing an
    // earlier session's lessons, so our leftovers are cleared below.
    target = allDays.flatMap(sessionsOf).filter(t => t.session.startAt.getTime() > nowMs)
      .sort((a, b) => a.session.startAt - b.session.startAt)[0] || null;
  }
  const promotion = {date: target ? target.day.date : null, session: target ? target.session.start : null, onAir, rows: []};
  if (target) {
    const D = target.day.date;
    const S = target.session.start;
    const firstAt = target.session.startAt;
    // A state written before sessions were told apart has no session: it was the day's first.
    const promotedSession = state.promoted.session || (target.day.sessions[0] && target.day.sessions[0].start);
    const already = state.promoted.date === D && promotedSession === S;
    const written = already ? {...state.promoted.names} : {};
    // When the earlier session of this day started: a playlist dated no later is left over from it.
    const earlier = target.day.sessions.filter(s => s.startAt < firstAt).pop();
    const groups = target.day.groups.filter(g => g.startAt.getTime() === firstAt.getTime());
    const count = Math.min(groups.length, MAX_NUMBERED);
    for (let i = 1; i <= count; i++) {
      const nn = numberName(i);
      const from = groups[i - 1].staged;
      const src = view[from];
      const tgt = db[nn];
      const row = {name: nn, from};
      promotion.rows.push(row);
      if (!src) { row.action = 'not ready'; continue; }
      const copy = {...src, sync: {key: SYNC_KEY, fingerprint: fingerprint(src.playlist || []), date: D, number: nn,
        session: S, promotedFrom: from}};
      if (!tgt) {
        put(nn, copy); written[nn] = copy.sync.fingerprint; row.action = 'promoted';
      } else if (isOursUnedited(tgt)) {
        if (tgt.sync.date === D && tgt.sync.session === S && tgt.sync.fingerprint === copy.sync.fingerprint) {
          row.action = 'unchanged';
          written[nn] = tgt.sync.fingerprint;
        } else {
          put(nn, copy); written[nn] = copy.sync.fingerprint; row.action = 'promoted';
        }
      } else if (already && written[nn]) {
        row.action = 'edited';   // changed by hand after we promoted it: leave it
      } else {
        const tgtAt = Date.parse(tgt.date);
        const stale = Number.isFinite(tgtAt) && (tgtAt < firstAt.getTime() - FOREIGN_FRESH_MS ||
          (!!earlier && tgtAt <= earlier.startAt.getTime()));
        if (stale) {
          put(nn, copy); written[nn] = copy.sync.fingerprint;
          row.action = 'promoted';
          row.note = `replaced a hand-made ${nn} dated ${tgt.date}`;
        } else {
          row.action = 'conflict';
          problem(`promote-conflict:${D}:${nn}`,
            `${nn} for ${D}: a hand-made ${nn} dated ${tgt.date || '(no date)'} is in the way; not replaced`);
        }
      }
    }
    // Numbers above this session's count that we promoted for an earlier one.
    for (let i = count + 1; i <= MAX_NUMBERED; i++) {
      const nn = numberName(i);
      const tgt = db[nn];
      if (tgt && isOursUnedited(tgt) && (tgt.sync.date !== D || tgt.sync.session !== S)) {
        del(nn);
        promotion.rows.push({name: nn, action: 'removed', note: `left over from ${tgt.sync.date}`});
      }
      delete written[nn];
    }
    state.promoted = {date: D, session: S, at: already ? state.promoted.at : now.toISOString(), names: written};
    const done = promotion.rows.filter(r => r.action === 'promoted' || r.action === 'removed');
    if (done.length) {
      events.push({kind: 'promoted', text: `${D} ${S}: ${done.map(r => `${r.name} ${r.action}${r.note ? ` (${r.note})` : ''}`).join(', ')}`});
    }
  }

  // 5. Write. Playlists first, state last (the runner saves it).
  if (!dryRun) {
    for (const o of ops) {
      if (o.op === 'put') await deps.jsdb.put(`${PLAYLISTS_PATH}/${o.name}`, o.data);
      else await deps.jsdb.del(`${PLAYLISTS_PATH}/${o.name}`);
      log(`${o.op === 'put' ? 'wrote' : 'deleted'} ${o.name}`);
    }
  }

  // 6. Check what is stored against the lineup, for every session still ahead - frozen days
  //    included. Report only: nothing here changes or deletes a playlist.
  const check = (key, name, members) => {
    mismatchesOf(name, view[name], members).forEach((text, i) => problem(`match:${key}:${name}:${i}`, text));
  };
  const ahead = (startAt) => startAt.getTime() > nowMs;
  allDays.forEach(day => {
    day.groups.filter(g => ahead(g.startAt) && view[g.staged]).forEach(g => check(day.date, g.staged, g.members));
    // A staged playlist of a session still ahead that the lineup has no group for.
    Object.keys(view).forEach(name => {
      const m = name.match(stagedNameRe);
      if (!m || m[1] !== day.date || day.groups.some(g => g.staged === name)) return;
      if (view[name] && Date.parse(view[name].date) > nowMs) check(day.date, name, []);
    });
  });
  // The promoted 01.., while their session is still ahead.
  const promotedDay = allDays.find(d => d.date === state.promoted.date);
  const promoted = promotedDay && promotedDay.sessions.find(
    s => s.start === (state.promoted.session || promotedDay.sessions[0].start));
  if (promoted && ahead(promoted.startAt)) {
    const groups = promotedDay.groups.filter(g => g.startAt.getTime() === promoted.startAt.getTime());
    for (let i = 1; i <= MAX_NUMBERED; i++) {
      const nn = numberName(i);
      // Past this session's count only what we promoted: anything else there is not ours to judge.
      if (view[nn] && (i <= groups.length || (state.promoted.names || {})[nn])) {
        check(`${promotedDay.date}:${promoted.start}`, nn, groups[i - 1] ? groups[i - 1].members : []);
      }
    }
  }

  // Problems: remember first-seen times so the email only shouts about new ones.
  const nowIso = now.toISOString();
  const nextProblems = {};
  const newProblems = [];
  Object.entries(problems).forEach(([key, text]) => {
    const prev = prevProblems[key];
    nextProblems[key] = {text, since: prev ? prev.since : nowIso};
    if (!prev) newProblems.push(text);
  });
  const resolved = Object.keys(prevProblems).filter(k => !problems[k]).map(k => prevProblems[k].text);
  state.problems = nextProblems;

  const groups = days.flatMap(d => d.groups);
  const summary = {
    at: nowIso, dryRun,
    days: days.length,
    groups: groups.length,
    ready: groups.filter(g => g.status === 'ready').length,
    waiting: groups.filter(g => g.status === 'waiting').length,
    problem: groups.filter(g => g.status === 'problem').length,
    created: groups.filter(g => g.action === 'created').length,
    updated: groups.filter(g => g.action === 'updated').length,
    promotedDate: promotion.date,
    problems: Object.keys(problems).length,
  };
  state.lastRun = {...summary, error: null};

  return {state, days, ops, events, problems: Object.values(problems), newProblems, resolved, promotion, summary};
};

// ---------------------------------------------------------------------------- report

const statusText = (g) => {
  if (g.status === 'ready') {
    const a = g.action && g.action !== 'unchanged' ? ` (${g.action})` : '';
    return `ready${a}`;
  }
  return `${g.status}: ${g.reason}`;
};

// Plain-text status of every upcoming playlist. Shared by the email and --dry-run output.
export const formatReport = (result) => {
  const out = [];
  result.days.forEach(day => {
    const sessions = day.sessions.map(s => `${s.start || '?'}-${s.end || '?'}`).join(', ');
    out.push(`${day.date} ${day.weekday}  (broadcast ${sessions || 'no session'})`);
    if (!day.groups.length) {
      out.push(day.skipped.length
        ? `  no playlists: nothing recorded after ${RECORDED_AFTER}`
        : '  no playlists: no recorded lessons in the lineup yet');
    }
    day.groups.forEach(g => {
      out.push(`  ${g.staged}  ${statusText(g)}`);
      (g.lessons || g.members.map(member => ({member}))).forEach(l => {
        const m = l.member;
        const clip = l.record ? clipFor(m, Math.floor((Number(l.record.source.converted.duration) || 0) * 1000)) : null;
        const what = m.part ? `part ${m.part.partNumber}`
          : cutMarksOf(m) ? 'cut in the lineup' : 'whole lesson';
        out.push(`      ${m.lesson.sourceRef || m.lesson.id}  [rec ${recordedOn(m.lesson)}, ${what}]`);
        if (l.record) {
          out.push(`        ${l.record.file_name}  ${clip && !clip.error ? `${fmtMs(clip.inMs)} -> ${fmtMs(clip.endMs)}` : (clip && clip.error) || ''}`);
        }
      });
      if (g.droppedOld) out.push('      (an older lesson next to it is not included: recorded before the cutoff)');
    });
    day.skipped.forEach(s => out.push(`  not handled (recorded ${s.recordingDate}): ${s.sourceRef || s.kmPageLink}`));
    out.push('');
  });
  const p = result.promotion;
  if (p && p.date) {
    out.push(`Promotion to 01..NN for ${p.date} ${p.session || ''}:`);
    if (!p.rows.length) out.push('  nothing to promote (no playlists for that day)');
    p.rows.forEach(r => out.push(`  ${r.name}  ${r.action}${r.note ? ` - ${r.note}` : ''}`));
    out.push('');
  } else if (p && p.onAir) {
    out.push('Promotion: waiting, a session is on air.');
    out.push('');
  }
  return out.join('\n');
};

// -> {subject, text} or null when there is nothing worth an email.
export const buildEmail = (result) => {
  const {events, newProblems, resolved, problems, summary} = result;
  if (!events.length && !newProblems.length && !resolved.length) return null;
  const parts = [];
  if (summary.created || summary.updated) parts.push(`${summary.created + summary.updated} staged`);
  if (summary.promotedDate && events.some(e => e.kind === 'promoted')) parts.push(`promoted ${summary.promotedDate}`);
  if (events.some(e => e.kind === 'partcut')) parts.push('partcut');
  if (newProblems.length) parts.push(`${newProblems.length} new problem${newProblems.length === 1 ? '' : 's'}`);
  if (!parts.length && resolved.length) parts.push(`${resolved.length} resolved`);
  const subject = `Lineup playlists: ${parts.join(', ')}`;

  const text = [];
  if (newProblems.length) {
    text.push('NEW PROBLEMS', ...newProblems.map(t => `  - ${t}`), '');
  }
  if (events.length) {
    text.push('WHAT HAPPENED', ...events.map(e => `  - ${e.text}`), '');
  }
  if (resolved.length) {
    text.push('RESOLVED', ...resolved.map(t => `  - ${t}`), '');
  }
  const ongoing = problems.filter(t => !newProblems.includes(t));
  if (ongoing.length) {
    text.push('STILL OPEN', ...ongoing.map(t => `  - ${t}`), '');
  }
  text.push('ALL UPCOMING PLAYLISTS', '', formatReport(result));
  return {subject, text: text.join('\n')};
};
