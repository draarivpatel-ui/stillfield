// Marker file formatting: exact text, loop folding and SMPTE timecode labels, without decoding media.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { countFailureMarkers, formatMarkers, hasStillfieldMarkerForm, markerFormatForPath, setMarkerContext } from '../src/core/markers.ts';
import type { Reason, Report } from '../src/core/types.ts';

function reason(start: number, end: number, message = '4 general (luminance) flashes per second over 25,600 CSS px (limit 21,824 CSS px in any 341 x 256 CSS px field).', code: Reason['code'] = 'general-flash'): Reason {
  return { code, level: 'fail', message, start, end, peakFlashesPerSecond: 4, peakArea: 25600 };
}

function report(parts: { fps?: number; duration?: number; complete?: boolean; reasons?: Reason[]; source?: string; kind?: Report['media']['kind'] } = {}): Report {
  return {
    schema: 'stillfield/report@1',
    tool: { name: 'stillfield', version: 'test' },
    verdict: parts.reasons?.length ? 'fail' : 'pass',
    wcag231: parts.reasons?.length ? 'fail' : 'pass',
    complete: parts.complete ?? true,
    reasons: parts.reasons ?? [],
    general: { maxFlashesPerSecond: 0, rateIsMinimum: false, maxAreaOverRate: 0, maxAreaRatio: 0, worstTime: null, failSeconds: 0 },
    red: { maxFlashesPerSecond: 0, rateIsMinimum: false, maxAreaOverRate: 0, maxAreaRatio: 0, worstTime: null, failSeconds: 0 },
    worstWindows: [],
    perSecond: [],
    settings: {
      areaRule: 'wcag', areaLimit: 21824, window: { width: 344, height: 256 }, display: { width: 1024, height: 768 },
      grid: { width: 256, height: 192, cellCss: 4 },
      thresholds: { generalDelta: 0.1, darkLimit: 0.8, redRatio: 0.8, redUvDelta: 0.2, redBlackFloor: 0.01, failTransitions: 7, extendedTransitions: 4, extendedSeconds: 4, extendedWindow: 5 },
    },
    media: { source: parts.source ?? 'clip.mp4', kind: parts.kind ?? 'video', width: 256, height: 192, fps: parts.fps ?? 24, frames: 72, duration: parts.duration ?? 3, notes: [] },
    disclaimer: 'test',
  } as Report;
}


test('marker timing context stays out of the JSON report', () => {
  const r = report({ reasons: [reason(1, 2)] });
  const before = JSON.stringify(r);
  setMarkerContext(r, { loopDuration: 2, looping: true, presentationOffset: 0.5, presentationOffsetKnown: true });
  assert.equal(JSON.stringify(r), before);
});

test('the marker format comes only from .srt or .edl', () => {
  assert.equal(markerFormatForPath('clip.flashes.srt'), 'srt');
  assert.equal(markerFormatForPath('clip.flashes.EDL'), 'edl');
  for (const path of ['markers.csv', 'markers.vtt', 'markers', 'markers.srt.txt']) {
    assert.throws(() => markerFormatForPath(path), /--markers needs a filename ending in \.srt or \.edl/);
  }
});

test('a pass writes an empty SRT and an EDL with no events', () => {
  const pass = report();
  assert.equal(formatMarkers(pass, 'srt'), '');
  const edl = formatMarkers(pass, 'edl');
  assert.match(edl, /^TITLE: Stillfield failure markers\nFCM: NON-DROP FRAME\n/);
  assert.match(edl, /^\* No failure markers\.$/m);
  assert.doesNotMatch(edl, /^\d{3}/m);
});

test('SRT cues use one short plain line', () => {
  const text = formatMarkers(report({ reasons: [reason(1, 2.5)] }), 'srt');
  assert.equal(text, `1
00:00:01,000 --> 00:00:02,500
Stillfield fail: general flashes, 4 a second over a large area (limit 3)

`);
});

test('cue text keeps or more and never begins with a digit', () => {
  const fast = reason(1, 2, '5 or more general (luminance) flashes per second over 25,600 CSS px.');
  fast.peakFlashesPerSecond = 5;
  const text = formatMarkers(report({ reasons: [fast] }), 'srt');
  assert.match(text, /^Stillfield fail: general flashes, 5 or more a second/m);
  assert.doesNotMatch(text, /^\d general/m);
});

test('warnings are not failure markers', () => {
  const warn: Reason = { code: 'general-spatial-flash', level: 'warn', message: 'Flashes that change place.', start: 1, end: 2 };
  assert.equal(formatMarkers(report({ reasons: [warn] }), 'srt'), '');
});

test('general and red entries with the same times become one entry', () => {
  const red = reason(1, 2, '4 red flashes per second over 25,600 CSS px.', 'red-flash');
  const both = report({ reasons: [reason(1, 2), red] });
  assert.equal(countFailureMarkers(both), 1);
  assert.match(formatMarkers(both, 'srt'), /Stillfield fail: general and red flashes/);
});


test('EDL joins general and red failures whose different starts fall in one frame', () => {
  const red = reason(1.02, 1.4, '4 red flashes per second over 25,600 CSS px.', 'red-flash');
  const r = report({ fps: 30, duration: 3, reasons: [reason(1.01, 1.3), red] });
  const srt = formatMarkers(r, 'srt');
  assert.equal(srt.split(' --> ').length - 1, 2, srt);
  const edl = formatMarkers(r, 'edl');
  assert.equal((edl.match(/^\d{3}  001/gm) ?? []).length, 1, edl);
  assert.match(edl, /^001  001      V     C        01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01$/m);
  assert.match(edl, /Stillfield fail: general and red flashes, 4 a second/);
  assert.match(edl, /\|M:General and red flash failure \|D:12$/m);
  assert.equal(countFailureMarkers(r, undefined, 'edl'), 1);
});

test('a joined general and red entry names each different rate with its kind', () => {
  const general = reason(1, 2, '8 or more general (luminance) flashes per second over 25,600 CSS px.', 'general-flash');
  general.peakFlashesPerSecond = 8;
  const red = reason(1, 2, '4.5 red flashes per second over 25,600 CSS px.', 'red-flash');
  red.peakFlashesPerSecond = 4.5;
  const text = formatMarkers(report({ reasons: [general, red] }), 'srt');
  assert.match(text, /general flashes, 8 or more a second; red flashes, 4\.5 a second/);

  red.peakFlashesPerSecond = 8;
  const equal = formatMarkers(report({ reasons: [general, red] }), 'srt');
  assert.match(equal, /general and red flashes, 8 or more a second/);
  assert.doesNotMatch(equal, /; red flashes/);
});

test('the dark background reason never duplicates an entry but can be the only one', () => {
  const dark: Reason = { code: 'flash-on-dark-background', level: 'fail', message: 'This transparent GIF passes over white but fails over a dark background (#000000).', start: 1, end: 2, peakFlashesPerSecond: 4 };
  const duplicate = report({ reasons: [reason(1, 2), dark] });
  assert.equal(countFailureMarkers(duplicate), 1);
  const only = report({ reasons: [dark] });
  assert.equal(countFailureMarkers(only), 1);
  assert.match(formatMarkers(only, 'srt'), /^Stillfield fail: flashes, 4 a second/m);
});

test('an incomplete screen is written inside the marker file', () => {
  const text = formatMarkers(report({ complete: false, reasons: [reason(2, 3)] }), 'srt');
  assert.match(text, /Stillfield note: screen incomplete; markers cover only the part screened\./);
  const edl = formatMarkers(report({ complete: false, reasons: [reason(2, 3)] }), 'edl');
  assert.match(edl, /^001  001      V     C        01:00:00:00 01:00:00:01 01:00:00:00 01:00:00:01$/m);
  assert.match(edl, /\|C:ResolveColorYellow \|M:Screen incomplete \|D:1$/m);
});

test('a looping animation folds later plays, seam crossings and whole play failures into one play', () => {
  const context = { loopDuration: 2, looping: true };
  const seam = report({ duration: 6, kind: 'gif', reasons: [reason(1.5, 2.75)] });
  const seamText = formatMarkers(seam, 'srt', context);
  assert.match(seamText, /00:00:00,000 --> 00:00:00,750/);
  assert.match(seamText, /00:00:01,500 --> 00:00:02,000/);
  assert.match(seamText, /Stillfield fail while looping:/);

  const later = report({ duration: 6, kind: 'gif', reasons: [reason(2.5, 3)] });
  assert.match(formatMarkers(later, 'srt', context), /00:00:00,500 --> 00:00:01,000/);

  const whole = report({ duration: 6, kind: 'gif', reasons: [reason(2, 4)] });
  assert.match(formatMarkers(whole, 'srt', context), /00:00:00,000 --> 00:00:02,000/);
});

test('folded entries that overlap are joined', () => {
  const context = { loopDuration: 2, looping: true };
  const r = report({ duration: 6, kind: 'gif', reasons: [reason(1.5, 2.75), reason(2.6, 3)] });
  assert.equal(countFailureMarkers(r, context), 2);
  const text = formatMarkers(r, 'srt', context);
  assert.match(text, /00:00:00,000 --> 00:00:01,000/);
  assert.match(text, /00:00:01,500 --> 00:00:02,000/);
});


test('folded general and red pieces with the same printed span join and keep both rates', () => {
  const context = { loopDuration: 2, looping: true };
  const red = reason(3.5, 4.75, '5 red flashes per second over 25,600 CSS px.', 'red-flash');
  red.peakFlashesPerSecond = 5;
  const r = report({ duration: 6, kind: 'gif', reasons: [reason(1.5, 2.75), red] });
  assert.equal(countFailureMarkers(r, context), 2);
  const text = formatMarkers(r, 'srt', context);
  const times = [...text.matchAll(/^\d\d:\d\d:\d\d,\d{3} --> \d\d:\d\d:\d\d,\d{3}$/gm)].map((x) => x[0]);
  assert.equal(times.length, new Set(times).size, text);
  assert.equal((text.match(/general flashes, 4 a second; red flashes, 5 a second/g) ?? []).length, 2, text);
});

test('overlapping general and red stretches stay separate entries with their own rates', () => {
  const general = reason(1, 5, '8 general (luminance) flashes per second over 25,600 CSS px.', 'general-flash');
  general.peakFlashesPerSecond = 8;
  const red = reason(4.9, 9, '4 red flashes per second over 25,600 CSS px.', 'red-flash');
  const r = report({ duration: 10, reasons: [general, red] });
  assert.equal(countFailureMarkers(r), 2);
  const text = formatMarkers(r, 'srt');
  assert.match(text, /00:00:01,000 --> 00:00:05,000\nStillfield fail: general flashes, 8 a second/);
  assert.match(text, /00:00:04,900 --> 00:00:09,000\nStillfield fail: red flashes, 4 a second/);
  assert.doesNotMatch(text, /general and red flashes/);
});

test('folded pieces of different kinds stay separate even when they overlap', () => {
  const context = { loopDuration: 2, looping: true };
  const red = reason(2.6, 3, '4 red flashes per second over 25,600 CSS px.', 'red-flash');
  const r = report({ duration: 6, kind: 'gif', reasons: [reason(1.5, 2.75), red] });
  assert.equal(countFailureMarkers(r, context), 3);
  const text = formatMarkers(r, 'srt', context);
  assert.match(text, /00:00:00,000 --> 00:00:00,750\nStillfield fail while looping: general flashes/);
  assert.match(text, /00:00:00,600 --> 00:00:01,000\nStillfield fail while looping: red flashes/);
  assert.match(text, /00:00:01,500 --> 00:00:02,000\nStillfield fail while looping: general flashes/);
});

test('the reader\'s mixed loop joins repeated red and general pieces across three plays', () => {
  const context = { loopDuration: 4, looping: true };
  const reasons: Reason[] = [];
  for (let play = 0; play < 3; play++) {
    const at = play * 4;
    const red = reason(at + 0.5, at + 2.1, '4 red flashes per second over 25,600 CSS px.', 'red-flash');
    reasons.push(reason(at + 0.5, at + 3.3), red);
  }
  const r = report({ duration: 12, kind: 'gif', reasons });
  assert.equal(countFailureMarkers(r, context), 2);
  const text = formatMarkers(r, 'srt', context);
  assert.equal(text.split(' --> ').length - 1, 2, text);
  assert.match(text, /00:00:00,500 --> 00:00:02,100\nStillfield fail while looping: red flashes/);
  assert.match(text, /00:00:00,500 --> 00:00:03,300\nStillfield fail while looping: general flashes/);
});

test('a floating point play length does not split a seam start by a millisecond', () => {
  const context = { loopDuration: 1.2000000000000006, looping: true };
  const r = report({ duration: 6, kind: 'gif', reasons: [reason(1.2, 1.3)] });
  assert.equal(countFailureMarkers(r, context), 1);
  const text = formatMarkers(r, 'srt', context);
  assert.match(text, /00:00:00,000 --> 00:00:00,100/);
  assert.doesNotMatch(text, /00:00:01,200 -->/);
});

test('an incomplete note joins a failure that begins on the first frame', () => {
  const r = report({ complete: false, reasons: [reason(0, 2)] });
  const srt = formatMarkers(r, 'srt');
  assert.equal(srt.split(' --> ').length - 1, 1, srt);
  assert.match(srt, /Stillfield fail: general flashes/);
  assert.match(srt, /Stillfield fail: general flashes[^\n]*; screen incomplete; markers cover only the part screened/);
  const edl = formatMarkers(r, 'edl');
  assert.equal((edl.match(/^\d{3}  001/gm) ?? []).length, 1, edl);
  assert.match(edl, /screen incomplete/);
});

test('an incomplete note joins a failure anywhere inside the first EDL frame', () => {
  const r = report({ complete: false, fps: 30, reasons: [reason(0.02, 1)] });
  const edl = formatMarkers(r, 'edl');
  assert.equal((edl.match(/^\d{3}  001/gm) ?? []).length, 1, edl);
  assert.doesNotMatch(edl, /ResolveColorYellow/);
  assert.match(edl, /screen incomplete/);
});


test('an incomplete warning keeps the first EDL frame when the failure starts on frame 1', () => {
  const r = report({ complete: false, fps: 30, reasons: [reason(0.033, 1)] });
  const edl = formatMarkers(r, 'edl');
  assert.equal((edl.match(/^\d{3}  001/gm) ?? []).length, 2, edl);
  assert.match(edl, /^001  001      V     C        01:00:00:00 01:00:00:01 01:00:00:00 01:00:00:01$/m);
  assert.match(edl, /\|C:ResolveColorYellow \|M:Screen incomplete \|D:1$/m);
  assert.match(edl, /^002  001      V     C        01:00:00:01 01:00:00:02 01:00:00:01 01:00:00:02$/m);
});

test('EDL events use whole frame timecodes and Resolve marker comments at 24 fps', () => {
  const text = formatMarkers(report({ reasons: [reason(1, 2.5)] }), 'edl');
  assert.match(text, /FCM: NON-DROP FRAME/);
  assert.match(text, /^001  001      V     C        01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01$/m);
  assert.match(text, /^Stillfield fail: general flashes.* \|C:ResolveColorRed \|M:General flash failure \|D:36$/m);
});

test('EDL treats 23.976 and 47.952 as their NTSC rates', () => {
  for (const [fps, frames] of [[24000 / 1001, 24], [48000 / 1001, 48]] as const) {
    const start = frames / fps;
    const end = (frames * 2) / fps;
    const text = formatMarkers(report({ fps, duration: 3, reasons: [reason(start, end)] }), 'edl');
    assert.match(text, /^001  001      V     C        01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01$/m);
    assert.match(text, new RegExp(`\\|D:${frames}$`, 'm'));
  }
});

test('EDL writes 29.97 drop frame labels one hour into the timeline', () => {
  const fps = 30000 / 1001;
  const first = formatMarkers(report({ fps, duration: 700, reasons: [reason(1800 * 1001 / 30000, 1830 * 1001 / 30000)] }), 'edl');
  assert.match(first, /FCM: DROP FRAME/);
  assert.match(first, /^001  001      V     C        01:01:00;02 01:01:00;03 01:01:00;02 01:01:00;03$/m);
  assert.match(first, /\|D:30$/m);

  const tenth = formatMarkers(report({ fps, duration: 700, reasons: [reason(17982 * 1001 / 30000, 18012 * 1001 / 30000)] }), 'edl');
  assert.match(tenth, /^001  001      V     C        01:10:00;00 01:10:00;01 01:10:00;00 01:10:00;01$/m);
});

test('EDL writes 59.94 drop frame labels with four dropped numbers', () => {
  const fps = 60000 / 1001;
  const text = formatMarkers(report({ fps, duration: 700, reasons: [reason(3600 * 1001 / 60000, 3660 * 1001 / 60000)] }), 'edl');
  assert.match(text, /FCM: DROP FRAME/);
  assert.match(text, /^001  001      V     C        01:01:00;04 01:01:00;05 01:01:00;04 01:01:00;05$/m);
  assert.match(text, /\|D:60$/m);
});

test('EDL rates outside Resolve rates use 30 fps as a clock', () => {
  const text = formatMarkers(report({ fps: 10, reasons: [reason(2, 3)] }), 'edl');
  assert.match(text, /30 fps timecode used as a clock; the media's rate is 10 fps/);
  assert.match(text, /Import into a 30 fps timeline/);
  assert.match(text, /^001  001      V     C        01:00:02:00 01:00:02:01 01:00:02:00 01:00:02:01$/m);
  assert.doesNotMatch(text, /10 fps timeline/);
  assert.match(text, /\|D:30$/m);
});

test('millisecond report times still land on their NTSC frame', () => {
  const fps = 30000 / 1001;
  const roundMs = (x: number) => Math.round(x * 1000) / 1000;
  const text = formatMarkers(report({ fps, reasons: [reason(roundMs(1001 / 30000), roundMs(2002 / 30000))] }), 'edl');
  assert.match(text, /^001  001      V     C        01:00:00;01 01:00:00;02 01:00:00;01 01:00:00;02$/m);
  assert.match(text, /\|D:1$/m);
});

test('non-looping report times are trusted beyond the stated duration', () => {
  const text = formatMarkers(report({ duration: 10, reasons: [reason(12.6, 14.95)] }), 'srt');
  assert.match(text, /00:00:12,600 --> 00:00:14,950/);
});

test('the README names exactly the timeline rates the EDL keeps, and says Resolve itself was not tried', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const list = /video's frame rate when that is ([\d., or]+), drop frame for ([\d. and]+)\./.exec(readme);
  assert.ok(list, 'the README lists the rates');
  const numbers = (text: string) => (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const edl = (fps: number) => formatMarkers(report({ fps, reasons: [reason(1, 2)] }), 'edl');
  const named = numbers(list[1]);
  const drop = numbers(list[2]);
  assert.equal(named.length, 10);
  for (const fps of named) {
    assert.doesNotMatch(edl(fps), /used as a clock/, `${fps} fps`);
    assert.equal(/^FCM: DROP FRAME$/m.test(edl(fps)), drop.includes(fps), `${fps} fps`);
  }
  for (const fps of [10, 12.5, 15, 72, 90, 100, 119.88, 120]) assert.match(edl(fps), /Import into a 30 fps timeline/, `${fps} fps`);
  assert.match(readme, /has not been tried in Resolve itself/);
  assert.match(readme, /within 0\.01 fps of a listed rate/);
  assert.match(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), /within 0\.01 fps of one of them/);
});

test('times are rounded outward so a very short failure still has one frame', () => {
  const text = formatMarkers(report({ fps: 24, reasons: [reason(1.01, 1.02)] }), 'edl');
  assert.match(text, /\|D:1$/m);
  const srt = formatMarkers(report({ fps: 24, reasons: [reason(1, 1)] }), 'srt');
  assert.match(srt, /00:00:01,000 --> 00:00:01,001/);
});


test('EDL ends round outward beyond the half millisecond explained by report rounding', () => {
  const text = formatMarkers(report({ fps: 30, duration: 0.47, reasons: [reason(0, 0.47)] }), 'edl');
  assert.match(text, /\|D:15$/m);
});

test('a known late first video picture is added to SRT times', () => {
  const text = formatMarkers(report({ reasons: [reason(1, 2)] }), 'srt', { presentationOffset: 0.5, presentationOffsetKnown: true });
  assert.match(text, /00:00:01,500 --> 00:00:02,500/);
  assert.doesNotMatch(text, /counted from the first picture/);
});

test('unknown video start times say they count from the first picture', () => {
  const text = formatMarkers(report({ reasons: [reason(1, 2)] }), 'srt', { presentationOffsetKnown: false });
  assert.match(text, /counted from the first picture/);
  assert.match(text, /00:00:01,000 --> 00:00:02,000/);
});



test('unknown video start times leave EDL text byte for byte unchanged', () => {
  const input = report({ reasons: [reason(1, 2)] });
  assert.equal(
    formatMarkers(input, 'edl', { presentationOffsetKnown: false }),
    formatMarkers(input, 'edl'),
  );
});

test('an EDL file from 0.9.1 with two failures in one frame can still be replaced', () => {
  // Written by 0.9.1 for a general failure at 1.01 s and a red one at 1.02 s.
  const old = `TITLE: Stillfield failure markers
FCM: NON-DROP FRAME
* Times start at 01:00:00:00, Resolve's usual timeline start; change it in Resolve by right-clicking the timeline in the Media Pool and choosing Timelines, Starting Timecode.
* Frame rate: 30 fps. Import into a 30 fps timeline.

001  001      V     C        01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01
Stillfield fail: general flashes, 4 a second over a large area (limit 3) |C:ResolveColorRed |M:General flash failure |D:30

002  001      V     C        01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01
Stillfield fail: red flashes, 4 a second over a large area (limit 3) |C:ResolveColorRed |M:Red flash failure |D:45
`;
  assert.equal(hasStillfieldMarkerForm(old, 'edl'), true);
  const backwards = old.replaceAll('01:00:01:00 01:00:01:01 01:00:01:00 01:00:01:01\nStillfield fail: red', '01:00:00:00 01:00:00:01 01:00:00:00 01:00:00:01\nStillfield fail: red');
  assert.notEqual(backwards, old);
  assert.equal(hasStillfieldMarkerForm(backwards, 'edl'), false);
});

test('the strict marker reader accepts complete exports and rejects every other line shape', () => {
  const loopContext = { loopDuration: 2, looping: true };
  const cases: { name: string; source: Report; format: 'srt' | 'edl'; context?: Parameters<typeof formatMarkers>[2] }[] = [
    { name: 'plain srt', source: report({ reasons: [reason(1, 2)] }), format: 'srt' },
    { name: 'looping srt', source: report({ kind: 'gif', reasons: [reason(1.5, 2.75)] }), format: 'srt', context: loopContext },
    { name: 'incomplete note srt', source: report({ complete: false }), format: 'srt' },
    { name: 'uncertain video srt', source: report({ reasons: [reason(1, 2)] }), format: 'srt', context: { presentationOffsetKnown: false } },
    { name: 'pass edl', source: report(), format: 'edl' },
    { name: 'plain edl', source: report({ fps: 30, reasons: [reason(1, 2)] }), format: 'edl' },
    { name: 'combined edl', source: report({ fps: 30, reasons: [reason(1, 2), reason(1, 2, '4 red flashes per second over 25,600 CSS px.', 'red-flash')] }), format: 'edl' },
    { name: 'drop edl', source: report({ fps: 30000 / 1001, reasons: [reason(1, 2)] }), format: 'edl' },
    { name: 'clock edl', source: report({ fps: 10, reasons: [reason(1, 2)] }), format: 'edl' },
    { name: 'incomplete edl', source: report({ complete: false, fps: 30, reasons: [reason(2, 3)] }), format: 'edl' },
    { name: 'looping edl', source: report({ kind: 'gif', reasons: [reason(1.5, 2.75)] }), format: 'edl', context: loopContext },
  ];
  for (const item of cases) {
    const text = formatMarkers(item.source, item.format, item.context);
    assert.equal(hasStillfieldMarkerForm(text, item.format), true, item.name);
    assert.equal(hasStillfieldMarkerForm(text.replace(/\n/g, '\r\n'), item.format), true, `${item.name} CRLF`);
    assert.equal(hasStillfieldMarkerForm(`${text}\n`, item.format), false, `${item.name} extra line`);
    assert.equal(hasStillfieldMarkerForm(text.replace('Stillfield', 'Stil1field'), item.format), false, `${item.name} edited`);
  }

  // Just outside the tolerance of a listed rate, and inside it once printed with two decimals.
  for (const fps of [23.966, 29.983, 59.952, 60.012]) {
    const text = formatMarkers(report({ fps, reasons: [reason(1, 2)] }), 'edl');
    assert.match(text, /used as a clock/);
    assert.equal(hasStillfieldMarkerForm(text, 'edl'), true, `${fps} fps`);
  }

  const srt = formatMarkers(report({ reasons: [reason(1, 2)] }), 'srt');
  const personal = '1\r\n00:00:00,000 --> 00:00:03,000\r\nStillfield is the name of our app.\r\nToday we will show you how it works.\r\n\r\n';
  assert.equal(hasStillfieldMarkerForm(personal, 'srt'), false);
  assert.equal(hasStillfieldMarkerForm(srt.replace('general flashes', 'Stillfield is the name of our app.'), 'srt'), false);
  assert.equal(hasStillfieldMarkerForm(`\uFEFF${srt}`, 'srt'), false);
  assert.equal(hasStillfieldMarkerForm(srt.replace(/\n/g, '\r\n').replace('00:00:01,000 -->', '00:00:01,000 -->\r'), 'srt'), false);
  assert.equal(hasStillfieldMarkerForm(formatMarkers(report(), 'srt'), 'srt'), false, 'an empty SRT is allowed by the caller before this check');
});
