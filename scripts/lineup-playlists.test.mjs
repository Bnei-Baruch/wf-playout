// Tests for src/shared/lineup-playlist-core.mjs. No network: everything is faked.
//   node --test scripts/lineup-playlists.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';

process.removeAllListeners('warning');
const {runLineupPlaylists, clipFor, formatReport} = await import('../src/shared/lineup-playlist-core.mjs');

const lineupSec = (42 * 60) + 59;
const part = {id: 'p1', partNumber: 1, startTimecode: '00:00:00', endTimecode: '00:42:00'};

// One Saturday lesson, with a file `extraSec` longer (or shorter) than the lineup's length.
const run = async ({extraSec = 0, lessonPart = null, slot = {}, lesson = {}}) => {
  const written = {};
  const file = {
    source_id: 's1', sha1: 'x', file_name: 'mlt_s_test_lesson', line: {uid: 'AAAA1111'},
    source: {converted: {filename: '/backup/files/sources/2026/test.mp4', file_uid: 'f1', duration: lineupSec + extraSec}},
  };
  const result = await runLineupPlaylists({}, {
    now: new Date('2026-12-23T08:00:00Z'),
    wfBase: 'http://wf',
    lineupBase: 'http://lineup',
    partcut: null,
    getKeyframes: async () => ({ok: false}),
    jsdb: {get: async () => ({}), put: async (p, data) => { written[p.split('/').pop()] = data; }, del: async () => {}},
    fetchJson: async (url) => {
      if (url.startsWith('http://wf/')) return [file];
      if (!url.endsWith('/2026-12-20')) return {days: []};
      return {days: [{dayOfWeek: 6, sessionIndex: 0, broadcastStartTime: '02:40', broadcastEndTime: '05:20', slots: [{
        id: 'slot1', sortOrder: 1, slotType: 'recorded_lesson', lessonPart, ...slot,
        lesson: {id: 'l1', sourceRef: 'test', recordingDate: '2010-08-29', videoDurationSec: lineupSec,
          kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/AAAA1111', parts: [], ...lesson},
      }]}]};
    },
  });
  const group = result.days.find(d => d.date === '2026-12-26').groups[0];
  const row = written['2026-12-26_01'] && written['2026-12-26_01'].playlist[0];
  return {result, group, written, points: row && [row.inpoint[0] / 1000, row.outpoint[0] / 1000]};
};

const marks = (startTimecode, endTimecode) => ({startTimecode, endTimecode});

test('no marks: the whole lesson, with 5 s of length difference allowed', async () => {
  assert.deepEqual((await run({extraSec: 3})).points, [0, lineupSec]);
  assert.deepEqual((await run({extraSec: -3})).points, [0, lineupSec - 3]);
  const off = await run({extraSec: 6});
  assert.equal(off.group.status, 'problem');
  assert.deepEqual(off.written, {});
});

test('the cut marked in the lineup is played and reported', async () => {
  const r = await run({extraSec: 3, slot: marks('00:00:01', '00:42:49'), lesson: marks('00:00:01', '00:42:49')});
  assert.deepEqual(r.points, [1, (42 * 60) + 49]);
  assert.match(formatReport(r.result), /cut in the lineup/);
});

test("the slot's pair wins; without both, the lesson's; a single mark counts", async () => {
  const lesson = marks('00:00:10', '00:40:00');
  assert.deepEqual((await run({slot: marks('00:00:20', '00:30:00'), lesson})).points, [20, 1800]);
  assert.deepEqual((await run({slot: marks('00:00:20', null), lesson})).points, [10, 2400]);
  assert.deepEqual((await run({slot: marks(null, '00:30:00')})).points, [0, 1800]);
  assert.deepEqual((await run({lesson: marks('00:00:05', '')})).points, [5, lineupSec]);
});

test('42:49 is minutes:seconds, and a cut stops at the end of the file', async () => {
  assert.deepEqual((await run({slot: marks('0:01', '42:49')})).points, [1, (42 * 60) + 49]);
  assert.deepEqual((await run({extraSec: -3, slot: marks('00:00:01', '00:43:30')})).points, [1, lineupSec - 3]);
});

test('an unreadable or reversed cut is a problem', async () => {
  for (const slot of [marks('abc', '00:10:00'), marks('00:20:00', '00:10:00'), marks('00:50:00', null)]) {
    const r = await run({slot});
    assert.equal(r.group.status, 'problem');
    assert.deepEqual(r.written, {});
  }
});

test('a slot with a part plays the part, ignores cut marks and has the same 5 s limit', async () => {
  const slot = marks('00:00:30', '00:01:00');
  assert.equal((await run({extraSec: 6, lessonPart: part})).group.status, 'problem');
  assert.equal((await run({extraSec: -6, lessonPart: part})).group.status, 'problem');
  assert.deepEqual((await run({extraSec: 3, lessonPart: part, slot})).points, [0, 2520]);
  assert.equal(clipFor({part, slot, lesson: {}}, 3000000).cut, undefined);
});

test('each session is promoted from 01 on its own', async () => {
  const file = {
    source_id: 's1', sha1: 'x', file_name: 'mlt_s_test_lesson', line: {uid: 'AAAA1111'},
    source: {converted: {filename: '/backup/files/sources/2026/test.mp4', file_uid: 'f1', duration: lineupSec}},
  };
  const slot = (id) => ({id, sortOrder: 1, slotType: 'recorded_lesson', lesson: {id, sourceRef: id,
    recordingDate: '2010-08-29', videoDurationSec: lineupSec, kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/AAAA1111'}});
  const session = (sessionIndex, start, end, slots) =>
    ({dayOfWeek: 6, sessionIndex, broadcastStartTime: start, broadcastEndTime: end, slots});
  const night = session(0, '02:40', '05:20', [slot('a'), {id: 'w', sortOrder: 2, slotType: 'workshop'}, {...slot('b'), sortOrder: 3}]);
  const afternoon = session(1, '15:45', '17:30', [slot('c')]);
  const store = {};
  let state = {};
  const runAt = async (now) => {
    const r = await runLineupPlaylists(state, {
      now: new Date(now), wfBase: 'http://wf', lineupBase: 'http://lineup', partcut: null,
      getKeyframes: async () => ({ok: false}),
      jsdb: {get: async () => ({...store}), put: async (p, d) => { store[p.split('/').pop()] = d; },
        del: async (p) => { delete store[p.split('/').pop()]; }},
      fetchJson: async (url) => (url.startsWith('http://wf/') ? [file]
        : {days: url.endsWith('/2026-12-20') ? [night, afternoon] : []}),
    });
    state = r.state;
  };
  const numbered = () => Object.keys(store).filter(n => /^\d\d$/.test(n)).sort()
    .map(n => `${n}<-${store[n].sync.promotedFrom}`);

  await runAt('2026-12-25T12:00:00Z');
  assert.deepEqual(numbered(), ['01<-2026-12-26_01', '02<-2026-12-26_02']);
  await runAt('2026-12-26T02:00:00Z');   // 04:00 in Israel: the night session is on air
  assert.deepEqual(numbered(), ['01<-2026-12-26_01', '02<-2026-12-26_02']);
  await runAt('2026-12-26T05:00:00Z');   // 07:00: it has ended
  assert.deepEqual(numbered(), ['01<-2026-12-26_03']);
});

// Writes Saturday's playlists (two sessions), then runs again at `now` with the lineup changed or a
// stored playlist edited. -> {problems, store, before}
const recheck = async ({change = () => {}, edit = () => {}, now = '2026-12-25T13:00:00Z'}) => {
  const file = {
    source_id: 's1', sha1: 'x', file_name: 'mlt_s_test_lesson', line: {uid: 'AAAA1111'},
    source: {converted: {filename: '/backup/files/sources/2026/test.mp4', file_uid: 'f1', duration: lineupSec}},
  };
  const slot = (id) => ({id, sortOrder: 1, slotType: 'recorded_lesson', ...marks('00:00:10', '00:40:00'),
    lesson: {id, sourceRef: id, recordingDate: '2010-08-29', videoDurationSec: lineupSec,
      kmPageLink: 'https://kabbalahmedia.info/he/lessons/cu/AAAA1111'}});
  const days = [
    {dayOfWeek: 6, sessionIndex: 0, broadcastStartTime: '02:40', broadcastEndTime: '05:20', slots: [slot('a')]},
    {dayOfWeek: 6, sessionIndex: 1, broadcastStartTime: '15:45', broadcastEndTime: '17:30', slots: [slot('c')]},
  ];
  const store = {};
  const runAt = (at, state, dryRun) => runLineupPlaylists(state, {
    now: new Date(at), dryRun, wfBase: 'http://wf', lineupBase: 'http://lineup', partcut: null,
    getKeyframes: async () => ({ok: false}),
    jsdb: {get: async () => JSON.parse(JSON.stringify(store)), put: async (p, d) => { store[p.split('/').pop()] = d; },
      del: async (p) => { delete store[p.split('/').pop()]; }},
    fetchJson: async (url) => (url.startsWith('http://wf/') ? [file]
      : {days: url.endsWith('/2026-12-20') ? days : []}),
  });
  const first = await runAt('2026-12-25T12:00:00Z', {});
  change(days);
  edit(store);
  const before = JSON.stringify(store);
  const result = await runAt(now, first.state);
  return {problems: result.problems.filter(p => p.includes('does not match')), store, before};
};

// A hand edit takes the job's marker off, as the editor's save does.
const trim = (name, inMs, outMs) => (store) => {
  const {sync, ...rest} = store[name];
  store[name] = {...rest, playlist: [{...rest.playlist[0], inpoint: [inMs], outpoint: [outMs]}]};
};

test('stored playlists that match the lineup raise nothing', async () => {
  assert.deepEqual((await recheck({})).problems, []);
  assert.deepEqual((await recheck({edit: trim('01', 8500, 2400000)})).problems, []);
});

test('a late start, an early one past 1.5 s or another end is reported and left alone', async () => {
  for (const [inMs, outMs] of [[11000, 2400000], [8000, 2400000], [10000, 2401000], [10000, 2399000]]) {
    const r = await recheck({edit: trim('2026-12-26_02', inMs, outMs)});
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /^2026-12-26_02 does not match the lineup: plays .+ -> .+ but the lineup says 00:00:10 -> 00:40:00/);
    assert.equal(JSON.stringify(r.store), r.before);
  }
});

test('a day already frozen and its promoted 01 are checked until the session starts', async () => {
  // 07:00 in Israel: the night session is over, so the day is no longer built.
  const change = (days) => { days[1].slots[0].endTimecode = '00:39:00'; };
  const r = await recheck({change, now: '2026-12-26T05:00:00Z'});
  assert.deepEqual(r.problems.map(p => p.split(' ')[0]), ['2026-12-26_02', '01']);
  assert.match(r.problems[0], /plays 00:00:10 -> 00:40:00 but the lineup says 00:00:10 -> 00:39:00/);
  // 16:00: on air, nothing left ahead.
  assert.deepEqual((await recheck({change, now: '2026-12-26T14:00:00Z'})).problems, []);
});

test('another lesson, or a playlist the lineup dropped, is reported', async () => {
  const swapped = await recheck({now: '2026-12-26T05:00:00Z',
    change: (days) => { days[1].slots[0].lesson = {...days[1].slots[0].lesson, id: 'z', sourceRef: 'z'}; }});
  assert.match(swapped.problems[0], /2026-12-26_02 does not match the lineup: holds c but the lineup says z/);
  const dropped = await recheck({now: '2026-12-26T05:00:00Z', change: (days) => { days[1].slots = []; }});
  assert.match(dropped.problems[0], /2026-12-26_02 does not match the lineup: holds c but the lineup says nothing/);
});
