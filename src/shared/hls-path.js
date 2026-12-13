// The single HLS URL grammar used by the packager:
//
//   https://src.bbdomain.org/{file_path}[/clipFrom/{ms}/clipTo/{ms}][/shift[/a{ms}][/v{ms}]]/master.m3u8
//
// PlayBrowser.js still builds this inline in ~9 places. New code uses these helpers instead of
// adding a tenth copy; folding the existing sites in is a mechanical follow-up.

// Explicit extension: the lineup-playlists job loads this file in Node, which needs it.
import {SRC_HLS_URL} from "./keyframes.js";

export const buildShiftSegment = (shiftAudio, shiftVideo) => {
  const a = Number(shiftAudio) || 0;
  const v = Number(shiftVideo) || 0;
  if (a === 0 && v === 0) return '';
  let segment = '/shift';
  if (a !== 0) segment += `/a${a}`;
  if (v !== 0) segment += `/v${v}`;
  return segment;
};

// inMs/outMs are optional — omit both for the unclipped file.
export const buildHlsPath = (file_path, {inMs, outMs, shiftAudio, shiftVideo} = {}) => {
  const shiftSegment = buildShiftSegment(shiftAudio, shiftVideo);
  const clipped = inMs !== null && inMs !== undefined && outMs !== null && outMs !== undefined;
  const clipSegment = clipped ? `/clipFrom/${inMs}/clipTo/${outMs}` : '';
  return `${SRC_HLS_URL}/${file_path}${clipSegment}${shiftSegment}/master.m3u8`;
};
