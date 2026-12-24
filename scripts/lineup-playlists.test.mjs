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

test('a slot with a part plays the part, ignores cut marks and keeps the 2 s limit', async () => {
  const slot = marks('00:00:30', '00:01:00');
  assert.equal((await run({extraSec: 3, lessonPart: part})).group.status, 'problem');
  assert.deepEqual((await run({extraSec: 2, lessonPart: part, slot})).points, [0, 2520]);
  assert.equal(clipFor({part, slot, lesson: {}}, 3000000).cut, undefined);
});
