// Tests for src/shared/lineup-routing-core.mjs. No network, shares or ffmpeg: everything is faked.
//   node --test scripts/lineup-routing.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

process.removeAllListeners('warning');
const core = await import('../src/shared/lineup-routing-core.mjs');
const {parseIdet, deinterlaceFilter, fitFilters, prefixFor, routingName, weekdayNumber, findWeekdayFolder, isLessonFile, pickPublished, runLineupRouting} = core;

test('prefixFor', () => {
  assert.equal(prefixFor({sourceRef: 'רב"ש ב\' עמ\' 1468, אגרת כ"ח'}).prefix, 'RAV');
  assert.equal(prefixFor({sourceRef: 'בעל הסולם. תלמוד עשר הספירות, חלק ב\''}).prefix, 'TAS');
  assert.equal(prefixFor({sourceRef: 'x', fileName: 'heb_o_rav_2008-01-09_lesson_bs-tes-02-luah_n1_p2.mp4'}).prefix, 'TAS');
  assert.equal(prefixFor({sourceRef: 'x', collectionNames: ['תע״ס עם הרב״ש']}).prefix, 'RABASH');
  assert.equal(prefixFor({sourceRef: 'שיחות על הדרך, שיחה 3'}).prefix, 'SIHOT');
  assert.equal(prefixFor({sourceRef: 'x', collectionNames: ['שיחות על הדרך']}).prefix, 'SIHOT');
});

test('fitFilters keeps the aspect ratio and pads instead of stretching', () => {
  const pal43 = fitFilters({width: 720, height: 576, sample_aspect_ratio: '787:720'});
  assert.match(pal43[0], /dar/);
  assert.equal(pal43[1], 'pad=1920:1080:(ow-iw)/2:(oh-ih)/2');
  assert.deepEqual(fitFilters({width: 1920, height: 1080, sample_aspect_ratio: '1:1'}), []);
});

test('interlacing is detected from the frames, not only the flag', () => {
  const flagged = {field_order: 'progressive'};
  const counts = parseIdet('[idet] Multi frame detection: TFF:     0 BFF:     0 Progressive:     0 Undetermined: 0\n' +
    '[idet] Multi frame detection: TFF:   751 BFF:     0 Progressive:     0 Undetermined:     0');
  assert.equal(deinterlaceFilter(flagged, counts), 'bwdif=mode=send_frame:parity=tff:deint=all');
  assert.equal(deinterlaceFilter(flagged, {tff: 0, bff: 0, progressive: 2214}), null);
});

test('the opening lessons get PTICHA, and those files count as lesson files', () => {
  assert.equal(prefixFor({sourceRef: 'בעל הסולם. פתיחה לחכמת הקבלה, שיעור 11'}).prefix, 'PTICHA');
  assert.equal(prefixFor({sourceRef: 'x', fileName: 'heb_o_rav_2006-06-01_lesson_bs-pticha_n1-1.mp4'}).prefix, 'PTICHA');
  assert.equal(prefixFor({sourceRef: 'בעל הסולם. פתיחה לפירוש הסולם'}).prefix, 'RAV');
  assert.ok(isLessonFile('PTICHA_2006-06-01_lesson_bs-pticha_n1-1.mp4'));
});

test('routingName keeps the version and part suffixes', () => {
  assert.equal(routingName('RAV', 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4'),
    'RAV_2003-06-01_lesson_rb-igeret-28_n1-1.mp4');
  assert.equal(routingName('TAS', 'heb_o_rav_2008-01-09_lesson_bs-tes-02-luah-sheelot-le-pirush-milot_n1_p2.mp4'),
    'TAS_2008-01-09_lesson_bs-tes-02-luah-sheelot-le-pirush-milot_n1_p2.mp4');
});

test('weekday folders', () => {
  assert.equal(weekdayNumber('2026-12-21'), 2);   // Monday
  assert.equal(weekdayNumber('2026-12-26'), 7);   // Saturday
  const entries = [{name: '1_YOM-RISHON', isDir: true}, {name: '2_YOM-SHENI', isDir: true}, {name: '2_x.mp4', isDir: false}];
  assert.equal(findWeekdayFolder(entries, '2026-12-21'), '2_YOM-SHENI');
  assert.equal(findWeekdayFolder(entries, '2026-12-23'), null);
});

test('only lesson files are ever replaced, never numbered clips', () => {
  assert.ok(isLessonFile('RAV_2003-06-01_lesson_rb-igeret-28_n1-1.mp4'));
  assert.ok(isLessonFile('TAS_2008-01-09_lesson_bs-tes-02_n1_p2.mp4'));
  assert.ok(!isLessonFile('01_clip.mp4'));
  assert.ok(!isLessonFile('3 קליפ סיום.mp4'));
  assert.ok(!isLessonFile('RAV notes.txt'));
});

test('pickPublished prefers the videoLink file, skips _hd', () => {
  const files = [
    {uid: 'a', name: 'heb_o_rav_2003-06-01_lesson_x_n1_hd.mp4', published: true},
    {uid: 'b', name: 'heb_o_rav_2003-06-01_lesson_x_n1.mp4', published: true},
    {uid: 'c', name: 'rus_t_rav_2003-06-01_lesson_x_n1.mp4', published: true},
  ];
  assert.equal(pickPublished(files, 'https://cdn.kab.info/b').uid, 'b');
  assert.equal(pickPublished(files, 'https://cdn.kab.info/a').uid, 'b');
});

test('pickPublished takes the newest of two published versions (censored re-cut)', () => {
  // Real MDB order for unit 4a2xovNP: the old n1 and the corrected n1-1 are both published.
  const files = [
    {id: 2429625, uid: 'old', name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1.mp4', published: true},
    {id: 2598294, uid: 'hd', name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1_hd.mp4', published: true},
    {id: 2598288, uid: 'new', name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4', published: true},
  ];
  assert.equal(pickPublished(files, null).uid, 'new');
  assert.equal(pickPublished([...files].reverse(), null).uid, 'new');
});

test('pickPublished ignores files that are not public (secure, unpublished, removed)', () => {
  // Real MDB for unit jbMP4kp0: the lineup's videoLink (ka0zvDRe) is the old secure=1 file.
  const files = [
    {id: 755676, uid: 'ka0zvDRe', name: 'heb_o_rav_bs-tes-02_2008-01-10_shiur_bb.mp4', published: true, secure: 1},
    {id: 485527, uid: 'gJmruNTx', name: 'heb_o_rav_bs-tes-02_2008-01-10_shiur_bb.mp4', published: true, secure: 0, removed_at: '2018-02-18T17:36:56Z'},
    {id: 2568371, uid: 'i3HyoOz1', name: 'heb_o_rav_2008-01-10_lesson_bs-tes-02-luah-sheelot-le-pirush-milot_n1_p2.mp4', published: false, secure: 0},
    {id: 2568373, uid: 'iTlGdQ0p', name: 'heb_o_rav_2008-01-10_lesson_bs-tes-02-luah-sheelot-le-pirush-milot_n1_p2.mp4', published: true, secure: 0},
  ];
  assert.equal(pickPublished(files, 'https://cdn.kabbalahmedia.info/ka0zvDRe').uid, 'iTlGdQ0p');
  assert.equal(pickPublished(files.slice(0, 3), null), null);
});

// ---------------------------------------------------------------------------- the run

const LINEUP_MONDAY = {
  days: [{
    dayOfWeek: 1, sessionIndex: 0, broadcastStartTime: '02:40', broadcastEndTime: '05:20',
    slots: [
      {id: 's1', sortOrder: 1, slotType: 'recorded_lesson',
        lesson: {id: 'L1', sourceRef: 'רב"ש, אגרת כ"ח', recordingDate: '2003-06-01',
          kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/CU1', videoLink: 'https://cdn.kab.info/F1'}},
      {id: 's2', sortOrder: 2, slotType: 'song'},
      {id: 's3', sortOrder: 3, slotType: 'recorded_lesson',
        lesson: {id: 'L2', sourceRef: 'בעל הסולם. תלמוד עשר הספירות, חלק ב\'', recordingDate: '2008-01-09',
          kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/CU2', videoLink: 'https://cdn.kab.info/F2'}},
      {id: 's4', sortOrder: 4, slotType: 'recorded_lesson',
        lesson: {id: 'L3', sourceRef: 'new lesson', recordingDate: '2015-01-01',
          kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/CU3'}},
    ],
  }],
};

const makeWorld = () => {
  const files = {
    '/backup/2026-12/ShiurBoker/heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4': {sha1: 'aaa', size: 10},
    '/backup/2026-11/ShiurBoker/heb_o_rav_2008-01-09_lesson_bs-tes-02_n1_p2.mp4': {sha1: 'bbb', size: 20},
    '/routing/SHIUR-BOKER/2_YOM-SHENI/RAV_2003-05-01_lesson_old_n1.mov': {},
    '/routing/SHIUR-BOKER/2_YOM-SHENI/TAS_2008-01-01_lesson_old_n1.mp4': {},
    '/routing/SHIUR-BOKER/2_YOM-SHENI/01_clip.mp4': {},
  };
  const dirs = new Set(['/backup', '/backup/2026-12', '/backup/2026-12/ShiurBoker', '/backup/2026-11',
    '/backup/2026-11/ShiurBoker', '/routing', '/routing/SHIUR-BOKER', '/routing/SHIUR-BOKER/1_YOM-RISHON',
    '/routing/SHIUR-BOKER/2_YOM-SHENI']);
  const fs = {
    list: async (dir) => {
      if (!dirs.has(dir)) return null;
      const out = new Map();
      [...dirs, ...Object.keys(files)].forEach(p => {
        if (path.dirname(p) !== dir || p === dir) return;
        out.set(path.basename(p), {name: path.basename(p), isDir: dirs.has(p), size: (files[p] || {}).size || 0, mtimeMs: 1});
      });
      return [...out.values()];
    },
    join: (...p) => path.join(...p),
    exists: async (p) => !!files[p],
    remove: async (p) => { delete files[p]; },
  };
  const mdbData = {
    units: {CU1: {id: 1}, CU2: {id: 2}},
    unitFiles: {
      1: [{id: 11, uid: 'F1', name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1.mp4', published: true, parent_id: 101}],
      2: [{id: 21, uid: 'F2', name: 'heb_o_rav_2008-01-09_lesson_bs-tes-02_n1_p2.mp4', published: true, parent_id: 201}],
    },
    files: {
      101: {id: 101, name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4', sha1: 'aaa', size: 10},
      201: {id: 201, name: 'heb_o_rav_2008-01-09_lesson_bs-tes-02_n1_p2.mp4', sha1: 'bbb', size: 20},
    },
  };
  const mdb = {
    unitByUid: async (uid) => mdbData.units[uid] || null,
    unitFiles: async (id) => mdbData.unitFiles[id] || [],
    file: async (id) => mdbData.files[id] || null,
    unitCollections: async () => [],
  };
  const converted = [];
  const deps = {
    fetchJson: async (url) => {
      if (url.endsWith('/api/lineup/2026-12-20')) return LINEUP_MONDAY;
      const err = new Error('404'); err.status = 404; throw err;
    },
    mdb, fs,
    sha1: async (p) => (files[p] || {}).sha1,
    convert: async (src, dest) => { converted.push([src, dest]); files[dest] = {}; return {ok: true}; },
    // Sunday 20.12 at noon Israel: Monday's broadcast is ahead, last Monday's long over.
    now: new Date('2026-12-20T10:00:00Z'),
  };
  const config = {backupRoot: '/backup', routingRoot: '/routing', date: null, lookaheadDays: 1};
  return {files, deps, config, converted, mdbData};
};

test('routes old lessons, skips new ones, replaces last week\'s files, keeps clips', async () => {
  const w = makeWorld();
  const r = await runLineupRouting({}, w.deps, w.config);
  assert.equal(r.summary.lessons, 2);
  assert.equal(r.summary.ready, 2);
  assert.deepEqual(w.converted.map(c => path.basename(c[1])), [
    'RAV_2003-06-01_lesson_rb-igeret-28_n1-1.mp4',
    'TAS_2008-01-09_lesson_bs-tes-02_n1_p2.mp4',
  ]);
  const left = Object.keys(w.files).filter(p => p.startsWith('/routing/SHIUR-BOKER/2_YOM-SHENI/')).map(p => path.basename(p)).sort();
  assert.deepEqual(left, ['01_clip.mp4', 'RAV_2003-06-01_lesson_rb-igeret-28_n1-1.mp4', 'TAS_2008-01-09_lesson_bs-tes-02_n1_p2.mp4']);

  // Second run: nothing to do.
  w.converted.length = 0;
  const r2 = await runLineupRouting(r.state, w.deps, w.config);
  assert.equal(w.converted.length, 0);
  assert.equal(r2.events.length, 0);

  // The censor's corrected file replaces the published one: the parent changes, so it is re-converted.
  w.mdbData.files[101] = {id: 101, name: 'heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4', sha1: 'ccc', size: 10};
  w.files['/backup/2026-12/ShiurBoker/heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4'].sha1 = 'ccc';
  const r3 = await runLineupRouting(r2.state, w.deps, w.config);
  assert.equal(w.converted.length, 1);
  assert.equal(r3.events[0].kind, 'replaced');
});

test('waits when the parent is not in the backup, and changes nothing', async () => {
  const w = makeWorld();
  w.files['/backup/2026-12/ShiurBoker/heb_o_rav_2003-06-01_lesson_rb-igeret-28_n1-1.mp4'].sha1 = 'other';
  const r = await runLineupRouting({}, w.deps, w.config);
  assert.equal(r.summary.waiting, 1);
  // The day is not complete, so last week's files stay.
  assert.ok(w.files['/routing/SHIUR-BOKER/2_YOM-SHENI/RAV_2003-05-01_lesson_old_n1.mov']);
});

test('dry run converts and removes nothing', async () => {
  const w = makeWorld();
  w.deps.dryRun = true;
  const r = await runLineupRouting({}, w.deps, w.config);
  assert.equal(w.converted.length, 0);
  assert.ok(w.files['/routing/SHIUR-BOKER/2_YOM-SHENI/RAV_2003-05-01_lesson_old_n1.mov']);
  assert.equal(r.summary.waiting, 2);
});

test('does not touch a weekday folder while last week\'s broadcast from it is on', async () => {
  const w = makeWorld();
  // Monday 21.12 at 03:00 Israel: today's broadcast from 2_YOM-SHENI is on; next Monday must wait.
  w.deps.now = new Date('2026-12-21T01:00:00Z');
  w.deps.fetchJson = async (url) => {
    if (url.endsWith('/api/lineup/2026-12-27')) return LINEUP_MONDAY;
    const err = new Error('404'); err.status = 404; throw err;
  };
  w.config.lookaheadDays = 7;
  const r = await runLineupRouting({}, w.deps, w.config);
  assert.equal(w.converted.length, 0);
  assert.ok(r.days.find(d => d.date === '2026-12-28').lessons.every(l => l.status === 'waiting'));
});
