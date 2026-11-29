// Collection sync: keeps one saved playlist per recorded-lesson slot (e.g. the evening Zohar
// lesson) in shidur/playlist, filled with lessons from a kabbalahmedia collection.
//
// Shared verbatim by the browser panel (CollectionSchedule.js, via webpack) and the cron job
// (scripts/collection-sync.mjs, via Node). It therefore imports nothing: no tools.js (whose env
// values only exist after DefinePlugin), no DOM. Every network call goes through injected deps.
//
// Sources of truth, in order:
//   1. study.kli.one  - names the exact unit for each slot, but only ~1-2 days ahead. Its
//                       assignment always wins: the study team skips lessons, so counting
//                       positions ourselves would drift from theirs.
//   2. events.kli.one - the calendar, years ahead. Dates past the study horizon get a
//                       *projected* lesson: the next one in collection order.
//   3. kabbalahmedia  - the collection's ordered content units.
//   4. wfdb           - the playable converted file. Archive records carry line.uid === unit id.
//
// Ownership: every playlist this writes carries {sync: {key, fingerprint}}. PlayBrowser's
// savePlaylist writes only {autoplay, playlist, date, total}, so a manual save drops the marker -
// that is how an operator edit is detected, and an edited playlist is never touched again.

export const STUDY_API = 'https://study.kli.one/api';
export const CALENDAR_URL = 'https://events.kli.one/api/events';
export const KMEDIA_BACKEND = 'https://kabbalahmedia.info/backend';
export const SRC_HLS_URL = 'https://src.bbdomain.org';
// Schedules are not kept in JSDB (it accepts writes outside shidur/playlist but does not keep
// them). The sync job stores them on the playout Mac; see scripts/collection-sync.mjs.
export const SCHEDULE_FILE = '/opt/backup/state/collection_schedule.json';
export const PLAYLISTS_PATH = 'shidur/playlist';

const TZ = 'Asia/Jerusalem';
const STUDY_PAGE = 500;
const STUDY_MAX_PAGES = 10;

export const DEFAULT_SCHEDULE = {
  collectionId: 'l3SN6LvG',
  studyType: 'zohar_lesson',
  calendarTitle: 'Zohar Lesson',
  namePrefix: 'zohar',
  lookaheadDays: 14,
  autoplay: false,
};

// ---------------------------------------------------------------------------- pure helpers

// 'YYYY-MM-DD' in Israel, whatever the machine's timezone.
export const israelToday = (now = new Date()) => now.toLocaleDateString('sv', {timeZone: TZ});

// 'HH:MM' in Israel.
export const israelNowHm = (now = new Date()) =>
  now.toLocaleTimeString('sv', {timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false});

export const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// '2:40' -> '02:40'; anything unparseable -> null.
export const normHm = (hm) => {
  const m = String(hm || '').trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
};

// Israel wall-clock date+time -> Date. Two passes so the offset is the one in force at that
// instant, not now (DST).
export const israelLocalToDate = (ymd, hm) => {
  const [y, mo, d] = ymd.split('-').map(Number);
  const [h, mi] = (normHm(hm) || '00:00').split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (ms) => {
    const parts = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms)).forEach(p => { parts[p.type] = p.value; });
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return asUtc - ms;
  };
  let guess = wall - offsetAt(wall);
  guess = wall - offsetAt(guess);
  return new Date(guess);
};

// Same output as toHms in tools.js.
export const toHms = (totalSec) => {
  const d = Math.floor(totalSec / (3600 * 24));
  const h = Math.floor(totalSec / 3600) % 24;
  const m = Math.floor(totalSec / 60) % 60;
  const s = Math.max(0, Math.round(totalSec % 60));
  const p = (n) => (n < 10 ? `0${n}` : `${n}`);
  return `${d > 0 ? `${d}d ` : ''}${p(h)}:${p(m)}:${p(s)}`;
};

export const collectionIdFromInput = (input) => {
  const s = String(input || '').trim();
  const m = s.match(/\/c\/([A-Za-z0-9]+)/) || s.match(/[?&]c=([A-Za-z0-9]+)/);
  if (m) return m[1];
  return /^[A-Za-z0-9]{6,12}$/.test(s) ? s : null;
};

export const parseLessonLink = (link) => {
  const s = typeof link === 'string' ? link : '';
  return {
    unitId: (s.match(/\/cu\/([A-Za-z0-9]+)/) || [])[1] || null,
    collectionId: (s.match(/[?&]c=([A-Za-z0-9]+)/) || [])[1] || null,
  };
};

export const scheduleKey = (collectionId, studyType) => `${collectionId}-${studyType}`;

export const playlistNameFor = (date, namePrefix) => `${date}_${namePrefix}`;

// JSON with sorted keys, so a fingerprint survives a store that reorders keys (jsonb).
export const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

// FNV-1a 32-bit over the canonical JSON. Identical in Node and the browser.
export const fingerprint = (value) => {
  const str = canonicalJson(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const hasConverted = (r) => !!(r && r.source && r.source.converted && r.source.converted.filename);

// The standard playlist item shape (see addToPlaylist / buildLineupRows in PlayBrowser.js),
// covering the whole file: in 0, out and end_hafaka at the last whole second.
export const buildRow = (record, meta) => {
  const c = record.source.converted;
  const file_path = c.filename.split('/backup/files/sources/')[1] || null;
  const durMs = Math.floor(Number(c.duration) || 0) * 1000;
  return {
    source_id: record.source_id,
    sha1: record.sha1,
    file_name: record.file_name,
    uid: (record.line && record.line.uid) || null,
    file_uid: c.file_uid,
    duration: c.duration,
    file_path,
    hls_path: `${SRC_HLS_URL}/${file_path}/clipFrom/0/clipTo/${durMs}/master.m3u8`,
    isHls: true,
    inpoint: [0],
    outpoint: [durMs],
    end_hafaka: durMs,
    sadnaInOuts: [],
    shiftAudio: 0,
    shiftVideo: 0,
    collection: meta,
  };
};

// ---------------------------------------------------------------------------- fetchers
// fetchJson(url) must resolve to parsed JSON and reject on network/HTTP failure. A rejection
// aborts the whole sync before anything is written - a dead API must never look like
// "the schedule changed, delete everything".

export const getKmCollection = async (fetchJson, collectionId) => {
  const data = await fetchJson(`${KMEDIA_BACKEND}/collections/${collectionId}?language=he`);
  const units = ((data && data.content_units) || [])
    .map(u => ({
      id: u.id,
      position: Number(u.name_in_collection),
      film_date: u.film_date,
      name: u.name,
      duration: u.duration,
    }))
    .filter(u => Number.isFinite(u.position))
    .sort((a, b) => a.position - b.position);
  return {id: collectionId, name: (data && data.name) || collectionId, units};
};

// -> {slots: [{date, start, end, eventId, unitId|null, state}], horizon}
//    state 'assigned'       the event names a unit of this collection
//          'pending'        the event exists but has no recorded lesson yet (project into it)
//          'other'          the event plays something else - not ours, do not project into it
//    horizon: the last date the study service has published anything for (any type).
export const getStudySlots = async (fetchJson, {studyType, collectionId, fromDate, toDate}) => {
  const events = [];
  for (let page = 0; page < STUDY_MAX_PAGES; page++) {
    const offset = page * STUDY_PAGE;
    const data = await fetchJson(`${STUDY_API}/events?public=true&limit=${STUDY_PAGE}&offset=${offset}` +
      `&language=he&hide_from_lessons_tab=false&sort=asc&from_date=${fromDate}`);
    const batch = (data && data.events) || [];
    events.push(...batch);
    if (batch.length < STUDY_PAGE || events.length >= (data.total || 0)) break;
  }

  let horizon = null;
  events.forEach(e => {
    const d = String(e.date || '').slice(0, 10);
    if (d && (!horizon || d > horizon)) horizon = d;
  });

  const ours = events
    .filter(e => e.type === studyType)
    .map(e => ({...e, day: String(e.date || '').slice(0, 10)}))
    .filter(e => e.day >= fromDate && e.day <= toDate)
    .sort((a, b) => (a.day + normHm(a.start_time)).localeCompare(b.day + normHm(b.start_time)));

  const slots = [];
  const warnings = [];
  const seen = new Set();
  for (const e of ours) {
    if (seen.has(e.day)) {
      warnings.push(`${e.day}: more than one ${studyType} event; using the first`);
      continue;
    }
    seen.add(e.day);
    const parts = ((await fetchJson(`${STUDY_API}/events/${e.id}/parts`)) || {}).parts || [];
    const recorded = parts.filter(p => p.part_type === 'recorded_lesson' && p.lesson_link);
    const links = recorded.map(p => ({...parseLessonLink(p.lesson_link), language: p.language}));
    const mine = links.filter(l => l.collectionId === collectionId && l.unitId);
    let state = 'pending';
    let unitId = null;
    if (mine.length) {
      state = 'assigned';
      const distinct = [...new Set(mine.map(l => l.unitId))];
      const he = mine.find(l => l.language === 'he');
      unitId = (he || mine[0]).unitId;
      if (distinct.length > 1) {
        warnings.push(`${e.day}: languages disagree on the lesson (${distinct.join(', ')}); using ${unitId}`);
      }
    } else if (links.length) {
      state = 'other';
    }
    slots.push({
      date: e.day, start: normHm(e.start_time), end: normHm(e.end_time),
      eventId: e.id, unitId, state,
    });
  }
  return {slots, horizon, warnings};
};

// The calendar is one ~7 MB document; fetch it once per run.
export const getCalendarSlots = async (fetchJson, {title, fromDate, toDate}, cache) => {
  const all = cache && cache.calendar ? cache.calendar : await fetchJson(CALENDAR_URL);
  if (cache) cache.calendar = all;
  const byDate = new Map();
  (Array.isArray(all) ? all : [])
    .filter(e => !e.private && e.title && e.title.en === title && e.date >= fromDate && e.date <= toDate)
    .sort((a, b) => (a.date + normHm(a.startTime)).localeCompare(b.date + normHm(b.startTime)))
    .forEach(e => {
      if (!byDate.has(e.date)) byDate.set(e.date, {date: e.date, start: normHm(e.startTime), end: normHm(e.endTime)});
    });
  return [...byDate.values()];
};

// -> {record|null, via}. Missing is a normal answer; a network failure rejects.
export const resolveUnit = async (fetchJson, wfBase, unitId) => {
  const byUid = await fetchJson(`${wfBase}/source/js/line?uid=${unitId}`);
  const hit = (Array.isArray(byUid) ? byUid : []).find(hasConverted);
  if (hit) return {record: hit, via: 'uid'};

  const cu = await fetchJson(`${KMEDIA_BACKEND}/content_units/${unitId}?language=he`);
  const file = ((cu && cu.files) || [])
    .find(f => /^heb_o_.*\.mp4$/.test(f.name || '') && !/_hd\.mp4$/.test(f.name || ''));
  if (file) {
    const stem = file.name.replace(/\.mp4$/, '').replace(/^heb_o_/, '');
    const byName = await fetchJson(`${wfBase}/source/find?key=file_name&value=mlt_s_${stem}`);
    const named = (Array.isArray(byName) ? byName : []).find(hasConverted);
    if (named) return {record: named, via: 'file_name'};
  }
  return {record: null, via: null};
};

// ---------------------------------------------------------------------------- the sync

// Decide which unit plays on which date. Pure apart from the fetches.
const planSlots = async (s, deps, today, cache) => {
  const {fetchJson} = deps;
  const warnings = [];
  const from = s.startDate && s.startDate > today ? s.startDate : today;
  const to = addDays(today, Number(s.lookaheadDays) || DEFAULT_SCHEDULE.lookaheadDays);

  const [collection, study, calendar] = await Promise.all([
    getKmCollection(fetchJson, s.collectionId),
    getStudySlots(fetchJson, {studyType: s.studyType, collectionId: s.collectionId, fromDate: from, toDate: to}),
    getCalendarSlots(fetchJson, {title: s.calendarTitle, fromDate: from, toDate: to}, cache),
  ]);
  warnings.push(...study.warnings);
  if (!collection.units.length) throw new Error(`collection ${s.collectionId} has no units`);

  const byId = new Map(collection.units.map(u => [u.id, u]));
  const byPos = new Map(collection.units.map(u => [u.position, u]));

  // Merge. The calendar decides which dates have a slot; the study service decides which lesson
  // plays on them. A date missing from the study service means "not published yet", never
  // "cancelled": its public listing omits events whose parts are not filled in, so the morning
  // lesson for a day can be listed while that day's Zohar event is not.
  const slots = new Map();
  study.slots.forEach(sl => {
    if (sl.state === 'other') {
      warnings.push(`${sl.date}: study service plays a different collection; slot left alone`);
      return;
    }
    slots.set(sl.date, {...sl, source: sl.state === 'assigned' ? 'study' : 'projected'});
  });
  calendar.forEach(c => {
    if (slots.has(c.date) || study.slots.some(sl => sl.date === c.date)) return;
    slots.set(c.date, {...c, eventId: null, unitId: null, state: 'calendar', source: 'projected'});
  });

  const ordered = [...slots.values()].sort((a, b) => a.date.localeCompare(b.date));
  const airedByDate = new Map((s.aired || []).map(a => [a.date, a]));
  const airedPositions = (s.aired || [])
    .filter(a => a.date < from).map(a => a.position).filter(Number.isFinite);
  let lastPos = airedPositions.length ? Math.max(...airedPositions) : null;
  let firstStudyChecked = false;

  const planned = [];
  for (const sl of ordered) {
    let unit = null;
    const aired = airedByDate.get(sl.date);
    if (aired && byId.has(aired.unitId)) {
      // Already on air (a slot that started earlier today): it keeps its lesson.
      unit = byId.get(aired.unitId);
      firstStudyChecked = true;
    } else if (sl.source === 'study') {
      unit = byId.get(sl.unitId);
      if (!unit) {
        warnings.push(`${sl.date}: study unit ${sl.unitId} is not in collection ${s.collectionId}; slot skipped`);
        continue;
      }
      if (lastPos !== null && unit.position <= lastPos) {
        warnings.push(`${sl.date}: study service assigns #${unit.position}, but #${lastPos} is already planned for an earlier date`);
      }
      if (lastPos !== null && unit.position > lastPos + 1) {
        // Deliberate skips happen, but so do stale assignments after a collection reorder.
        const skipped = [];
        for (let p = lastPos + 1; p < unit.position; p++) {
          const u = byPos.get(p);
          skipped.push(`#${p}${u ? ` ${u.name}` : ''}`);
        }
        warnings.push(`${sl.date}: study service jumps from #${lastPos} to #${unit.position}, skipping ${skipped.join('; ')}`);
      }
      if (!firstStudyChecked && lastPos === null && Number(s.startLesson) && unit.position !== Number(s.startLesson)) {
        warnings.push(`start lesson is #${s.startLesson} but the study service assigns #${unit.position} on ${sl.date}; following the study service`);
      }
      firstStudyChecked = true;
    } else {
      const pos = lastPos === null ? Number(s.startLesson) : lastPos + 1;
      unit = byPos.get(pos);
      if (!unit) {
        warnings.push(`${sl.date}: no lesson #${pos} in the collection (end of collection?)`);
        break;
      }
    }
    lastPos = unit.position;
    planned.push({slot: sl, unit});
  }
  return {collection, planned, warnings, windowEnd: to};
};

// schedule -> {schedule (updated), rows, summary}. With deps.dryRun nothing is written.
// deps: {fetchJson, jsdb: {get(path), put(path, data), del(path)}, wfBase, by, now?, dryRun?, log?,
//        saveSchedule?(schedule)} - jsdb holds the playlists; saveSchedule persists the schedule
//        record (omitted for a one-off run, which then keeps no history).
export const runSync = async (schedule, deps) => {
  const now = deps.now || new Date();
  const today = israelToday(now);
  const nowHm = israelNowHm(now);
  const log = deps.log || (() => {});
  const cache = {};

  const s = JSON.parse(JSON.stringify({...DEFAULT_SCHEDULE, ...schedule}));
  s.key = s.key || scheduleKey(s.collectionId, s.studyType);
  s.aired = s.aired || [];
  s.planned = s.planned || [];

  // 1. Freeze the past. A slot that has already started today is frozen too.
  const isPast = (p) => p.date < today || (p.date === today && p.start && p.start <= nowHm);
  const newlyAired = s.planned.filter(isPast);
  s.aired.push(...newlyAired.map(({date, position, unitId, playlistName, source}) =>
    ({date, position, unitId, playlistName, source})));
  const owned = new Map(s.planned.filter(p => !isPast(p) && !p.foreign).map(p => [p.playlistName, p]));

  // 2-3. Who plays when.
  const {collection, planned, warnings, windowEnd} = await planSlots(s, deps, today, cache);
  s.collectionName = collection.name;
  const upcoming = planned.filter(({slot}) => !isPast(slot));
  // Today's slot once it has started: frozen, but listed so the operator sees why it is not
  // being written.
  const onAir = planned.filter(({slot}) => slot.date === today && isPast(slot));

  // The playlist a slot should have: one row covering the whole file, dated at the slot start.
  const buildDesired = (record, slot, unit) => {
    const row = buildRow(record, {
      id: s.collectionId, name: collection.name, position: unit.position, unitId: unit.id,
      source: slot.source, studyEventId: slot.eventId || null,
      slotDate: slot.date, slotStart: slot.start, slotEnd: slot.end,
    });
    const playlist = [row];
    const fp = fingerprint(playlist);
    const desired = {
      autoplay: !!s.autoplay,
      playlist,
      date: israelLocalToDate(slot.date, slot.start || '00:00').toUTCString(),
      total: toHms(row.end_hafaka / 1000),
      sync: {key: s.key, fingerprint: fp, source: slot.source},
    };
    return {row, desired, fp};
  };

  // 4-5. Resolve each slot to a workflow file and build the playlist it should have.
  const rows = [];
  const missing = [];
  for (const {slot, unit} of upcoming) {
    const playlistName = playlistNameFor(slot.date, s.namePrefix);
    const {record, via} = await resolveUnit(deps.fetchJson, deps.wfBase, unit.id);
    const base = {
      date: slot.date, start: slot.start, end: slot.end, source: slot.source,
      position: unit.position, unitId: unit.id, unitName: unit.name, unitDuration: unit.duration,
      playlistName,
    };
    if (!record) {
      missing.push({date: slot.date, position: unit.position, unitId: unit.id});
      rows.push({...base, wf: null, desired: null});
      continue;
    }
    const {row, desired, fp} = buildDesired(record, slot, unit);
    rows.push({...base, wf: {file_name: record.file_name, file_path: row.file_path, via}, desired, fp});
  }

  // 6. Reconcile against the store.
  const db = (await deps.jsdb.get(PLAYLISTS_PATH)) || {};

  // Adopt our own playlists that `planned` does not know about. That happens when a run wrote
  // playlists but then failed to save the schedule record (or the record was deleted). The marker
  // carries this schedule's key and still matches the content, so the playlist is provably ours
  // and unedited.
  Object.keys(db).forEach(name => {
    const existing = db[name];
    if (owned.has(name) || !existing || !existing.sync || existing.sync.key !== s.key) return;
    // Only names this schedule would produce: a prefix change must not adopt (and then delete)
    // playlists written under the old prefix.
    if (!/^\d{4}-\d{2}-\d{2}_/.test(name) || name.slice(11) !== s.namePrefix) return;
    if (fingerprint(existing.playlist || []) !== existing.sync.fingerprint) return;
    const meta = ((existing.playlist || [])[0] || {}).collection || {};
    const date = meta.slotDate || name.slice(0, 10);
    const entry = {
      date, start: meta.slotStart || null, position: meta.position, unitId: meta.unitId,
      playlistName: name, source: existing.sync.source || meta.source, fingerprint: existing.sync.fingerprint,
    };
    if (isPast(entry)) return;
    owned.set(name, entry);
    warnings.push(`adopted ${name}: written by this schedule but missing from its record`);
  });
  const isUnedited = (existing, ownedEntry) => !!(existing && ownedEntry && ownedEntry.fingerprint &&
    existing.sync && existing.sync.key === s.key &&
    existing.sync.fingerprint === ownedEntry.fingerprint &&
    fingerprint(existing.playlist || []) === ownedEntry.fingerprint);

  // What `planned` must remember for a slot: for a playlist the sync did not (re)write, the lesson
  // actually inside it, not the one wanted - otherwise the next run compares wanted against
  // wanted and hides the mismatch. A same-named playlist the sync never wrote stays foreign, so
  // it can never be adopted as ours.
  const settle = (entry, action, prev) => {
    if (action !== 'conflict' && action !== 'kept') return entry;
    if (!prev) return {...entry, fingerprint: null, foreign: true};
    return {...entry, unitId: prev.unitId, position: prev.position, start: prev.start, source: prev.source,
      fingerprint: prev.fingerprint};
  };

  const conflicts = [];
  const ops = [];   // {op: 'put'|'del', name, data?}
  const nextPlanned = [];
  const wanted = new Set();

  for (const r of rows) {
    wanted.add(r.playlistName);
    const existing = db[r.playlistName];
    const prev = owned.get(r.playlistName);
    const plannedEntry = {
      date: r.date, start: r.start, position: r.position, unitId: r.unitId,
      playlistName: r.playlistName, source: r.source, fingerprint: prev ? prev.fingerprint : null,
    };

    if (!r.desired) {
      // Not in wfdb yet. A previously written playlist for this date now holds the wrong lesson.
      if (existing && prev) {
        if (isUnedited(existing, prev)) {
          r.action = 'delete';
          ops.push({op: 'del', name: r.playlistName});
          plannedEntry.fingerprint = null;
        } else {
          r.action = 'conflict';
          conflicts.push({date: r.date, playlistName: r.playlistName, reason: 'edited by hand; lesson not in workflow yet'});
        }
      } else {
        r.action = 'missing';
      }
      nextPlanned.push(settle(plannedEntry, r.action, prev));
      continue;
    }

    if (!existing) {
      r.action = 'create';
      ops.push({op: 'put', name: r.playlistName, data: r.desired});
      plannedEntry.fingerprint = r.fp;
    } else if (!prev) {
      r.action = 'conflict';
      conflicts.push({date: r.date, playlistName: r.playlistName, reason: 'a playlist with this name already exists and was not created by this schedule'});
    } else if (!isUnedited(existing, prev)) {
      // Edited by hand. Only a problem if the sync now wants a different lesson or slot time.
      if (prev.unitId === r.unitId && prev.start === r.start) {
        r.action = 'kept';
      } else {
        r.action = 'conflict';
        conflicts.push({date: r.date, playlistName: r.playlistName,
          reason: `edited by hand, but the schedule now wants lesson #${r.position}${prev.start !== r.start ? ` at ${r.start}` : ''}`});
      }
    } else if (prev.fingerprint === r.fp && existing.autoplay === r.desired.autoplay && existing.date === r.desired.date) {
      r.action = 'unchanged';
    } else {
      r.action = 'update';
      ops.push({op: 'put', name: r.playlistName, data: r.desired});
      plannedEntry.fingerprint = r.fp;
    }
    nextPlanned.push(settle(plannedEntry, r.action, prev));
  }

  // Playlists this schedule wrote for dates that are no longer slots. Only dates inside the window
  // just checked: a shorter "days ahead" must not read as "those dates were cancelled". Entries
  // beyond it stay owned and are reconsidered when the window reaches them.
  for (const [name, prev] of owned) {
    if (wanted.has(name)) continue;
    if (prev.date > windowEnd) {
      nextPlanned.push(prev);
      continue;
    }
    const existing = db[name];
    const row = {
      date: prev.date, start: prev.start, source: prev.source, position: prev.position,
      unitId: prev.unitId, playlistName: name, wf: null, desired: null,
    };
    if (!existing) continue;
    if (isUnedited(existing, prev)) {
      row.action = 'delete';
      ops.push({op: 'del', name});
    } else {
      row.action = 'conflict';
      conflicts.push({date: prev.date, playlistName: name, reason: 'edited by hand; date is no longer a slot'});
      nextPlanned.push(prev);
    }
    rows.push(row);
  }
  // Today's slot after its start time: an existing playlist is never touched (it may be on air),
  // but a missing one is still created so today is never left without a playlist.
  for (const {slot, unit} of onAir) {
    const playlistName = playlistNameFor(slot.date, s.namePrefix);
    const existing = db[playlistName];
    const base = {
      date: slot.date, start: slot.start, end: slot.end, source: slot.source,
      position: unit.position, unitId: unit.id, unitName: unit.name, unitDuration: unit.duration,
      playlistName,
    };
    if (existing) {
      rows.push({...base, desired: null, action: 'on air',
        wf: {file_name: ((existing.playlist || [])[0] || {}).file_name}});
      // Ours but not yet in the record (e.g. the schedule was saved after the slot started):
      // remember it so the next run moves it into `aired`.
      const alreadyAired = s.aired.some(a => a.date === slot.date);
      if (!alreadyAired && existing.sync && existing.sync.key === s.key) {
        nextPlanned.push({date: slot.date, start: slot.start, position: unit.position, unitId: unit.id,
          playlistName, source: slot.source, fingerprint: existing.sync.fingerprint});
      }
      continue;
    }
    const {record, via} = await resolveUnit(deps.fetchJson, deps.wfBase, unit.id);
    if (!record) {
      missing.push({date: slot.date, position: unit.position, unitId: unit.id});
      rows.push({...base, wf: null, desired: null, action: 'missing'});
      continue;
    }
    const built = buildDesired(record, slot, unit);
    ops.push({op: 'put', name: playlistName, data: built.desired});
    nextPlanned.push({date: slot.date, start: slot.start, position: unit.position, unitId: unit.id,
      playlistName, source: slot.source, fingerprint: built.fp});
    rows.push({...base, wf: {file_name: record.file_name, file_path: built.row.file_path, via},
      desired: built.desired, fp: built.fp, action: 'create'});
  }
  // Housekeeping: delete playlists this schedule wrote for dates that have passed. Only ones
  // still carrying our marker - a hand-edited playlist has lost it and is left alone, as is
  // anything this schedule did not write. Today's playlist survives until tomorrow's run.
  Object.keys(db).forEach(name => {
    const existing = db[name];
    if (!existing || !existing.sync || existing.sync.key !== s.key) return;
    const meta = ((existing.playlist || [])[0] || {}).collection || {};
    const date = meta.slotDate || (/^\d{4}-\d{2}-\d{2}/.test(name) ? name.slice(0, 10) : null);
    if (!date || date >= today) return;
    ops.push({op: 'del', name});
    rows.push({
      date, start: meta.slotStart || null, source: existing.sync.source || meta.source || 'study',
      position: meta.position, unitId: meta.unitId, playlistName: name,
      wf: {file_name: ((existing.playlist || [])[0] || {}).file_name}, desired: null, action: 'cleanup',
    });
  });
  rows.sort((a, b) => a.date.localeCompare(b.date));

  const count = (a) => rows.filter(r => r.action === a).length;
  const summary = {
    at: now.toISOString(), by: deps.by || 'ui', dryRun: !!deps.dryRun,
    created: count('create'), updated: count('update'), deleted: count('delete'),
    unchanged: count('unchanged'), kept: count('kept'), cleaned: count('cleanup'), conflicts, missing, warnings, error: null,
  };

  // 7. Write. Playlists first, the schedule record last: a crash in between leaves the record
  //    describing the previous state, and the next run re-derives the same operations.
  if (!deps.dryRun) {
    for (const o of ops) {
      if (o.op === 'put') await deps.jsdb.put(`${PLAYLISTS_PATH}/${o.name}`, o.data);
      else await deps.jsdb.del(`${PLAYLISTS_PATH}/${o.name}`);
      log(`${o.op === 'put' ? 'wrote' : 'deleted'} ${o.name}`);
    }
    s.planned = nextPlanned.sort((a, b) => a.date.localeCompare(b.date));
    s.lastSync = summary;
    if (deps.saveSchedule) await deps.saveSchedule(s);
  } else {
    s.lastSync = summary;
  }

  return {schedule: s, rows, summary, ops};
};

// Record a failed run without touching anything else.
export const recordFailure = async (schedule, deps, error) => {
  const s = {...schedule, lastSync: {
    ...(schedule.lastSync || {}),
    at: (deps.now || new Date()).toISOString(), by: deps.by || 'ui', error: String(error && error.message || error),
  }};
  if (!deps.dryRun && deps.saveSchedule) await deps.saveSchedule(s);
  return s;
};
