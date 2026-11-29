// Bridge between lineup.kab.info (where production marks lesson parts) and the workflow DB.
//
// The two systems use different timebases. A lineup lesson's timecodes are relative to the
// *published* kabbalahmedia file named by its videoLink; wf-playout plays source.converted from
// the workflow DB, which for most of the catalogue is the full capture that published file was
// cut out of. Everything here exists to (a) find which workflow source holds a lineup lesson and
// (b) bound the offset of the published file inside it, so an operator has a couple of minutes to
// scrub rather than three hours.
//
// There is no offset recorded on either side — the workflow DB has no record for the published
// parts of the _full era, and kmedia's content-unit `properties` is null. It has to be set by hand.

import {getWorkflowData, LINEUP_URL} from "./tools";

// Not env-driven: DefinePlugin only substitutes keys present in .env, so a missing key would
// compile into request URLs as the literal "undefined". Same reasoning as SRC_HLS_URL.
export const KMEDIA_BACKEND = 'https://kabbalahmedia.info/backend';

// Durations either side are rounded differently (kmedia truncates to whole seconds), so a match
// is never exact. Two seconds is comfortably below the shortest gap we have measured.
const EXACT_TOLERANCE_SEC = 2;

// How far the full file's first splice may sit from the p0 part's duration and still be read as
// the p0/p1 boundary. Measured deltas across six dates: 0.0, 0.2, 0.4, 2.1, 6.8.
const SPLICE_TOLERANCE_SEC = 7;

const WF_TIMEOUT_MS = 15000;

// getWorkflowData swallows failures without invoking its callback, so a dead backend would leave
// the panel spinning forever. Resolve to an empty list instead.
const wfFind = (path) => new Promise(resolve => {
  let done = false;
  const finish = (value) => { if (!done) { done = true; resolve(value); } };
  setTimeout(() => finish([]), WF_TIMEOUT_MS);
  try {
    getWorkflowData(path, (data) => finish(Array.isArray(data) ? data : []));
  } catch (ex) {
    console.log(':: lineup: workflow lookup failed', path, ex);
    finish([]);
  }
});

const kmGet = (path) => fetch(`${KMEDIA_BACKEND}/${path}`)
  .then(r => (r.ok ? r.json() : null))
  .catch(ex => { console.log(':: lineup: kmedia lookup failed', path, ex); return null; });

// ---------------------------------------------------------------------------- pure helpers

// '0:46:04' / '01:46:04' -> ms. Null for anything else — a bad timecode must not silently
// become the top of the file.
export const parseTimecode = (tc) => {
  if (typeof tc !== 'string') return null;
  const m = tc.trim().match(/^(\d+):([0-5]\d):([0-5]\d)$/);
  if (!m) return null;
  return ((Number(m[1]) * 3600) + (Number(m[2]) * 60) + Number(m[3])) * 1000;
};

export const cuUidFromKmPageLink = (link) =>
  (typeof link === 'string' ? (link.match(/\/cu\/([A-Za-z0-9_-]+)/) || [])[1] : undefined) || null;

export const kmFileIdFromVideoLink = (link) => {
  if (typeof link !== 'string') return null;
  const tail = link.split('?')[0].split('/').filter(Boolean).pop();
  return tail || null;
};

// 'heb_o_rav_2015-10-16_lesson_congress_n5.mp4' -> 'rav_2015-10-16_lesson_congress_n5'
export const stemFromKmFileName = (name) => {
  if (typeof name !== 'string') return null;
  return name.replace(/\.[A-Za-z0-9]+$/, '').replace(/^[a-z]{3}_[os]_/, '') || null;
};

// Trailing '_n2_p1' -> {n: 2, p: 1}. Congress-era names have no _pY and yield null.
export const parseNP = (name) => {
  const m = (typeof name === 'string' ? name : '').match(/_n(\d+)_p(\d+)(?:\.[A-Za-z0-9]+)?$/);
  return m ? {n: Number(m[1]), p: Number(m[2])} : null;
};

// 'heb_o_rav_2019-06-14_lesson_bs-pticha_n1_p1.mp4' -> {lecturer, date}
const parseKmFileName = (name) => {
  const m = (typeof name === 'string' ? name : '')
    .match(/^[a-z]{3}_[os]_(norav|rav)_(\d{4}-\d{2}-\d{2})_/);
  return m ? {lecturer: m[1], date: m[2]} : null;
};

// The published Hebrew original, excluding the _hd rendition — see resolveWfSource.
const isHebOriginal = (name) =>
  /^heb_o_.*\.mp4$/.test(name || '') && !/_hd\.mp4$/.test(name || '');

const hasConverted = (r) => !!(r && r.source && r.source.converted && r.source.converted.filename);
const isArchiveOnly = (r) => !!(r && r.source && !hasConverted(r) && r.source.trimmed);

export const filePathOf = (record) =>
  record.source.converted.filename.split('/backup/files/sources/')[1] || null;

// The full file is a concatenation of the capture ranges in inpoints/outpoints. Their lengths are
// the segments of its own timeline; the first splice is reliably the p0/p1 boundary.
export const segmentsOf = (record) => {
  const src = (record && record.source) || {};
  const inp = src.inpoints || [];
  const outp = src.outpoints || [];
  const n = Math.min(inp.length, outp.length);
  const segs = [];
  for (let i = 0; i < n; i++) segs.push(outp[i] - inp[i]);
  return segs;
};

// ---------------------------------------------------------------------------- fetches

export const getLineupLessons = (recordingDate) =>
  fetch(`${LINEUP_URL}/api/lessons?recordingDate=${recordingDate}`)
    .then(r => {
      if (!r.ok) throw new Error(`lineup responded ${r.status}`);
      return r.json();
    })
    .then(data => (data && Array.isArray(data.lessons) ? data.lessons : []));

export const getKmContentUnit = (uid) => kmGet(`content_units/${uid}?language=he`);

// Every published LESSON_PART filmed on a date, with its Hebrew original file name — the source
// of the sibling durations the origin bound is built from.
export const getKmPartsForDate = (filmDate) =>
  kmGet(`content_units?start_date=${filmDate}&end_date=${filmDate}&language=he` +
        `&page_size=50&content_type=LESSON_PART&with_files=true`)
    .then(data => {
      const units = (data && data.content_units) || [];
      const parts = [];
      units.forEach(u => {
        (u.files || []).forEach(f => {
          if (!isHebOriginal(f.name)) return;
          const np = parseNP(f.name);
          if (np) parts.push({...np, duration: Number(u.duration) || 0, name: f.name, uid: u.id});
        });
      });
      return parts;
    });

// ---------------------------------------------------------------------------- the join

// Candidate workflow file names for the full capture a published _nX_pY part was cut out of.
// The spelling drifted over the years: lesson_full (2016), lesson_full_n1 (2017),
// lesson_n1_full (2018+).
const fullFileCandidates = (kmName, np) => {
  const parsed = parseKmFileName(kmName);
  if (!parsed || !np) return [];
  const {date} = parsed;
  const names = [];
  // The full capture is filed under 'rav' even when the part itself is 'norav' (achana).
  ['rav', 'norav'].forEach(lecturer => {
    names.push(`mlt_s_${lecturer}_${date}_lesson_n${np.n}_full`);
    names.push(`mlt_s_${lecturer}_${date}_lesson_full_n${np.n}`);
    if (np.n === 1) names.push(`mlt_s_${lecturer}_${date}_lesson_full`);
  });
  return names;
};

// Resolve a lineup lesson to the workflow source that actually holds its content.
// -> {status: 'matched'|'archive-only'|'not-found', record, kmFile, kmName, np, tried}
export const resolveWfSource = async (lesson) => {
  const cuUid = cuUidFromKmPageLink(lesson && lesson.kmPageLink);
  const fileId = kmFileIdFromVideoLink(lesson && lesson.videoLink);
  const tried = [];
  let archiveSeen = null;

  const take = (records) => {
    const match = (records || []).find(hasConverted);
    if (match) return match;
    if (!archiveSeen) archiveSeen = (records || []).find(isArchiveOnly) || null;
    return null;
  };

  // The file the production team actually scrubbed — it defines the lineup timebase.
  const cu = cuUid ? await getKmContentUnit(cuUid) : null;
  const kmFiles = (cu && cu.files) || [];
  // Fall back to the Hebrew original when the videoLink names a file the unit no longer lists.
  // The _hd rendition must be skipped: its '_n1_p2_hd.mp4' tail defeats parseNP, which would
  // silently cost us the _full-era join.
  const kmFile = kmFiles.find(f => f.id === fileId)
    || kmFiles.find(f => isHebOriginal(f.name))
    || null;
  // The videoLink often names the _hd rendition; its '_hd' tail would defeat parseNP and the stem
  // join, so parse the name as if it were the plain original.
  const kmName = kmFile && kmFile.name && kmFile.name.replace(/_hd(\.[A-Za-z0-9]+)$/, '$1');
  const np = parseNP(kmName);
  const filmDate = (parseKmFileName(kmName) || {}).date
    || (cu && cu.film_date && String(cu.film_date).slice(0, 10))
    || ((lesson && lesson.recordingDate) || '').slice(0, 10)
    || null;

  // 1. The modern per-part era, where the workflow line uid is the content-unit uid.
  if (cuUid) {
    tried.push(`uid=${cuUid}`);
    const found = take(await wfFind(`source/js/line?uid=${cuUid}`));
    if (found) return {status: 'matched', record: found, kmFile, kmName, np, tried};
  }

  // 2. Congress-era: the workflow line uid differs from the content-unit uid, but the file-name
  //    stem is identical once the language/type prefix is stripped.
  const stem = stemFromKmFileName(kmName);
  if (stem) {
    for (const prefix of ['mlt_s', 'heb_s', 'mlt_o', 'heb_o']) {
      const name = `${prefix}_${stem}`;
      tried.push(name);
      const found = take(await wfFind(`source/find?key=file_name&value=${name}`));
      if (found) return {status: 'matched', record: found, kmFile, kmName, np, tried};
    }
  }

  // 3. _full era: the published part has no workflow record of its own; find its parent capture.
  for (const name of fullFileCandidates(kmName, np)) {
    tried.push(name);
    const found = take(await wfFind(`source/find?key=file_name&value=${name}`));
    if (found) return {status: 'matched', record: found, kmFile, kmName, np, tried};
  }

  // 4. Last resort: take the day's full lesson capture from the workflow catalogue by date.
  //    Prefer the matching lesson number, then n1, then any full capture of that day.
  if (filmDate) {
    tried.push(`date=${filmDate} (full lesson)`);
    const dayFiles = (await wfFind(`source/find?key=date&value=${filmDate}`)).filter(hasConverted);
    const isFull = (r) => /_lesson(_n\d+)?_full(_n\d+)?$/.test(r.file_name || '');
    const lessonN = (r) => {
      const m = (r.file_name || '').match(/_n(\d+)/);
      return m ? Number(m[1]) : 1;
    };
    const wantN = (np && np.n) || 1;
    const fulls = dayFiles.filter(isFull);
    const found = fulls.find(r => lessonN(r) === wantN)
      || fulls.find(r => lessonN(r) === 1)
      || fulls[0];
    if (found) return {status: 'matched', record: found, kmFile, kmName, np, tried};
  }

  if (archiveSeen) return {status: 'archive-only', record: archiveSeen, kmFile, kmName, np, tried};
  return {status: 'not-found', record: null, kmFile, kmName, np, tried};
};

// ---------------------------------------------------------------------------- the origin bound

// Where does the published file start inside the workflow file?
// -> {originMs, lowerMs, upperMs, basis, gapBudgetMs}
//    basis 'exact'   the workflow file *is* the published file; origin 0.
//    basis 'splice'  the full file's first splice matches the p0 part; strong guess for p1.
//    basis 'bounded' origin is at least the preceding parts' durations, at most that plus the gap.
//    basis 'unknown' no siblings, or the parts do not fit the file — operator is on their own.
export const computeOriginHint = (record, kmFile, siblings, np) => {
  const none = {originMs: 0, lowerMs: null, upperMs: null, basis: 'unknown', gapBudgetMs: null};
  if (!hasConverted(record)) return none;

  const fullSec = Number(record.source.converted.duration) || 0;
  const kmSec = Number(kmFile && kmFile.duration) || 0;

  if (kmSec && Math.abs(fullSec - kmSec) <= EXACT_TOLERANCE_SEC) {
    return {originMs: 0, lowerMs: 0, upperMs: 0, basis: 'exact', gapBudgetMs: 0};
  }

  if (!np || !Array.isArray(siblings) || siblings.length === 0) return none;

  const family = siblings.filter(s => s.n === np.n);
  if (family.length === 0) return none;

  const sumAllSec = family.reduce((sum, s) => sum + s.duration, 0);
  const gapBudgetSec = fullSec - sumAllSec;
  // Negative means a sibling was captured separately and is not inside this file at all
  // (2017-06-14 n2 computes -580s). Any bound built on it would be fiction.
  if (gapBudgetSec < 0) return none;

  const lowerSec = family.filter(s => s.p < np.p).reduce((sum, s) => sum + s.duration, 0);
  const lowerMs = Math.round(lowerSec * 1000);
  const upperMs = Math.round((lowerSec + gapBudgetSec) * 1000);
  const gapBudgetMs = Math.round(gapBudgetSec * 1000);

  const segs = segmentsOf(record);
  const p0 = family.find(s => s.p === 0);
  if (np.p === 1 && segs.length > 0 && p0 && Math.abs(segs[0] - p0.duration) <= SPLICE_TOLERANCE_SEC) {
    return {originMs: Math.round(segs[0] * 1000), lowerMs, upperMs, basis: 'splice', gapBudgetMs};
  }

  return {originMs: lowerMs, lowerMs, upperMs, basis: 'bounded', gapBudgetMs};
};

// Everything a lineup lesson needs before it can be previewed: the workflow source and the bound.
export const resolveLesson = async (lesson) => {
  const resolved = await resolveWfSource(lesson);
  if (resolved.status !== 'matched') return {...resolved, hint: null};
  const filmDate = (lesson.recordingDate || '').slice(0, 10);
  const siblings = resolved.np && filmDate ? await getKmPartsForDate(filmDate) : [];
  const hint = computeOriginHint(resolved.record, resolved.kmFile, siblings, resolved.np);
  return {...resolved, siblings, hint};
};
