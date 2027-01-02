// Marker file formatting: exact text and SMPTE timecode labels, without decoding media.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMarkers, markerFormatForPath } from '../src/core/markers.ts';
import type { Reason, Report } from '../src/core/types.ts';

function reason(start: number, end: number, message = '4 general (luminance) flashes per second over 25,600 CSS px (limit 21,824 CSS px in any 341 x 256 CSS px field).'): Reason {
  return { code: 'general-flash', level: 'fail', message, start, end, peakFlashesPerSecond: 4, peakArea: 25600 };
}

function report(parts: { fps?: number; duration?: number; complete?: boolean; reasons?: Reason[]; source?: string } = {}): Report {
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
    media: { source: parts.source ?? 'clip.mp4', kind: 'video', width: 256, height: 192, fps: parts.fps ?? 24, frames: 72, duration: parts.duration ?? 3, notes: [] },
    disclaimer: 'test',
  } as Report;
}

test('the marker format comes only from .srt or .edl', () => {
  assert.equal(markerFormatForPath('markers.srt'), 'srt');
  assert.equal(markerFormatForPath('markers.EDL'), 'edl');
  for (const path of ['markers.csv', 'markers.vtt', 'markers', 'markers.srt.txt']) {
    assert.throws(() => markerFormatForPath(path), /--markers needs a filename ending in \.srt or \.edl/);
  }
});

test('a pass writes an empty SRT and an EDL with no events', () => {
  const pass = report();
  assert.equal(formatMarkers([pass], 'srt'), '');
  const edl = formatMarkers([pass], 'edl');
  assert.match(edl, /^TITLE: Stillfield failure markers\nFCM: NON-DROP FRAME\n/);
  assert.match(edl, /^\* No failure markers\.$/m);
  assert.doesNotMatch(edl, /^\d{3}/m);
});

test('SRT cues carry the joined failure stretch and its plain report text', () => {
  const text = formatMarkers([report({ reasons: [reason(1, 2.5)] })], 'srt');
  assert.equal(text, `1
00:00:01,000 --> 00:00:02,500
4 general (luminance) flashes per second over 25,600 CSS px (limit 21,824 CSS px in any 341 x 256 CSS px field).

`);
});

test('warnings are not failure markers', () => {
  const warn: Reason = { code: 'general-spatial-flash', level: 'warn', message: 'Flashes that change place.', start: 1, end: 2 };
  assert.equal(formatMarkers([report({ reasons: [warn] })], 'srt'), '');
});

test('an incomplete screen is written inside the marker file', () => {
  const text = formatMarkers([report({ complete: false, reasons: [reason(2, 3)] })], 'srt');
  assert.match(text, /Stillfield note: this screening is not complete; markers cover only the part screened\./);
  const edl = formatMarkers([report({ complete: false, reasons: [reason(2, 3)] })], 'edl');
  assert.match(edl, /^\* Incomplete screening: markers cover only the part screened\./m);
});

test('EDL events use whole frame timecodes and Resolve marker comments at 24 fps', () => {
  const text = formatMarkers([report({ reasons: [reason(1, 2.5)] })], 'edl');
  assert.match(text, /FCM: NON-DROP FRAME/);
  assert.match(text, /^001  001      V     C        00:00:01:00 00:00:01:01 00:00:01:00 00:00:01:01$/m);
  assert.match(text, /^4 general \(luminance\).* \|C:ResolveColorRed \|M:General flash failure \|D:36$/m);
});

test('EDL treats 23.976 as 24000/1001 fps, not as exactly 24 fps', () => {
  const fps = 24000 / 1001;
  const start = 24 * 1001 / 24000;
  const end = 48 * 1001 / 24000;
  const text = formatMarkers([report({ fps, reasons: [reason(start, end)] })], 'edl');
  assert.match(text, /^001  001      V     C        00:00:01:00 00:00:01:01 00:00:01:00 00:00:01:01$/m);
  assert.match(text, /\|D:24$/m);
});

test('EDL writes 29.97 drop frame labels, including minute and ten minute boundaries', () => {
  const fps = 30000 / 1001;
  const first = formatMarkers([report({ fps, duration: 700, reasons: [reason(1800 * 1001 / 30000, 1830 * 1001 / 30000)] })], 'edl');
  assert.match(first, /FCM: DROP FRAME/);
  assert.match(first, /^001  001      V     C        00:01:00;02 00:01:00;03 00:01:00;02 00:01:00;03$/m);
  assert.match(first, /\|D:30$/m);

  const tenth = formatMarkers([report({ fps, duration: 700, reasons: [reason(17982 * 1001 / 30000, 18012 * 1001 / 30000)] })], 'edl');
  assert.match(tenth, /^001  001      V     C        00:10:00;00 00:10:00;01 00:10:00;00 00:10:00;01$/m);
});

test('millisecond report times still land on their NTSC frame', () => {
  const fps = 30000 / 1001;
  const roundMs = (x: number) => Math.round(x * 1000) / 1000;
  const text = formatMarkers([report({ fps, reasons: [reason(roundMs(1001 / 30000), roundMs(2002 / 30000))] })], 'edl');
  assert.match(text, /^001  001      V     C        00:00:00;01 00:00:00;02 00:00:00;01 00:00:00;02$/m);
  assert.match(text, /\|D:1$/m);
});

test('EDL writes 59.94 drop frame labels with four dropped numbers', () => {
  const fps = 60000 / 1001;
  const text = formatMarkers([report({ fps, duration: 700, reasons: [reason(3600 * 1001 / 60000, 3660 * 1001 / 60000)] })], 'edl');
  assert.match(text, /FCM: DROP FRAME/);
  assert.match(text, /^001  001      V     C        00:01:00;04 00:01:00;05 00:01:00;04 00:01:00;05$/m);
  assert.match(text, /\|D:60$/m);
});

test('a marker never runs past the end of its media', () => {
  const text = formatMarkers([report({ duration: 2, reasons: [reason(1, 3)] })], 'srt');
  assert.match(text, /00:00:01,000 --> 00:00:02,000/);
});

test('times are rounded outward so a very short failure still has one frame', () => {
  const text = formatMarkers([report({ fps: 24, reasons: [reason(1.01, 1.02)] })], 'edl');
  assert.match(text, /\|D:1$/m);
  const srt = formatMarkers([report({ fps: 24, reasons: [reason(1, 1)] })], 'srt');
  assert.match(srt, /00:00:01,000 --> 00:00:01,001/);
});
