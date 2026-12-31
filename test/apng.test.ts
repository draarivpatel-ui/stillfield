// APNG decoding: frame control, disposal, blending, PNG colour formats, damage and looping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeApng, loopApngFrames, FlashAnalyzer } from '../src/core/index.ts';
import { OUT, runCli } from './helpers.ts';
import { makeApngRgba, makeOneFrameApng, solid, packSamples, scanlines, adam7Rgba, pngChunk } from './apng-media.ts';

const red: [number, number, number, number] = [255, 0, 0, 255];
const green: [number, number, number, number] = [0, 255, 0, 255];
const blue: [number, number, number, number] = [0, 0, 255, 255];
const white: [number, number, number, number] = [255, 255, 255, 255];
const clear: [number, number, number, number] = [0, 0, 0, 0];

function px(frame: Uint8Array, width: number, x: number, y: number): number[] {
  return [...frame.slice((y * width + x) * 4, (y * width + x) * 4 + 4)];
}

test('decodes frames, delays, split data chunks and the play count', async () => {
  const apng = await decodeApng(makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red), delayNum: 100, split: true },
    { width: 4, height: 4, data: solid(4, 4, green), delayNum: 200, split: true },
  ], { plays: 2 }));
  assert.equal(apng.frames.length, 2);
  assert.deepEqual(apng.delays, [0.1, 0.2]);
  assert.equal(apng.numPlays, 2);
  assert.deepEqual(px(apng.frames[0], 4, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(px(apng.frames[1], 4, 0, 0), [0, 255, 0, 255]);
});

test('delays of 0 through 10 ms are raised to 0.1 s; longer delays are kept', async () => {
  const frame = { width: 2, height: 2, data: solid(2, 2, red) };
  const apng = await decodeApng(makeApngRgba(2, 2, [
    { ...frame, delayNum: 0, delayDen: 1000 },
    { ...frame, delayNum: 10, delayDen: 1000 },
    { ...frame, delayNum: 11, delayDen: 1000 },
    { ...frame, delayNum: 20, delayDen: 1000 },
    { ...frame, delayNum: 1, delayDen: 90 }, // 11.11 ms, read as 11 ms
  ]));
  assert.deepEqual(apng.delays, [0.1, 0.1, 0.011, 0.02, 0.011]);
  assert.equal(apng.delayClamped, true);
  const unclamped = await decodeApng(makeApngRgba(2, 2, [{ ...frame, delayNum: 10, delayDen: 1000 }]), { clampDelays: false });
  assert.deepEqual(unclamped.delays, [0.01]);
});

test('a separate default image is not part of the animation', async () => {
  const apng = await decodeApng(makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ], { separateDefault: true, defaultImage: solid(4, 4, blue) }));
  assert.equal(apng.frames.length, 2);
  assert.deepEqual(px(apng.frames[0], 4, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(px(apng.frames[1], 4, 0, 0), [0, 255, 0, 255]);
});

test('dispose to background clears only the frame rectangle', async () => {
  const apng = await decodeApng(makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, blue) },
    { width: 2, height: 2, x: 1, y: 1, data: solid(2, 2, red), disposeOp: 1 },
    { width: 1, height: 1, x: 3, y: 3, data: solid(1, 1, green) },
  ]));
  assert.deepEqual(px(apng.frames[1], 4, 1, 1), [255, 0, 0, 255]);
  // The red rectangle was cleared to transparency after frame 1; over the default white page it is white.
  assert.deepEqual(px(apng.frames[2], 4, 1, 1), [255, 255, 255, 255]);
  assert.deepEqual(px(apng.frames[2], 4, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(apng.frames[2], 4, 3, 3), [0, 255, 0, 255]);
  assert.equal(apng.transparent, true);
});

test('dispose to previous restores the picture from before the frame', async () => {
  const apng = await decodeApng(makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, blue) },
    { width: 2, height: 2, x: 1, y: 1, data: solid(2, 2, red), disposeOp: 2 },
    { width: 1, height: 1, x: 3, y: 3, data: solid(1, 1, green) },
  ]));
  assert.deepEqual(px(apng.frames[2], 4, 1, 1), [0, 0, 255, 255]);
  assert.deepEqual(px(apng.frames[2], 4, 3, 3), [0, 255, 0, 255]);
});

test('blend source replaces with transparency and blend over composites straight alpha', async () => {
  const replacing = await decodeApng(makeApngRgba(2, 2, [
    { width: 2, height: 2, data: solid(2, 2, blue) },
    { width: 1, height: 1, data: solid(1, 1, clear), blendOp: 0 },
  ]));
  assert.deepEqual(px(replacing.frames[1], 2, 0, 0), [255, 255, 255, 255]);
  assert.equal(replacing.transparent, true);

  const halfRed = solid(2, 2, [255, 0, 0, 128]);
  const blended = await decodeApng(makeApngRgba(2, 2, [
    { width: 2, height: 2, data: solid(2, 2, blue) },
    { width: 2, height: 2, data: halfRed, blendOp: 1 },
  ]));
  assert.deepEqual(px(blended.frames[1], 2, 0, 0), [128, 0, 127, 255]);
});

test('all PNG colour types and bit depths decode to RGBA', async () => {
  const cases: {
    name: string;
    colorType: number;
    bitDepth: number;
    samples: number[];
    expected: number[];
    palette?: Uint8Array;
    transparency?: Uint8Array;
  }[] = [
    { name: 'gray 1', colorType: 0, bitDepth: 1, samples: [1], expected: [255, 255, 255, 255] },
    { name: 'gray 2', colorType: 0, bitDepth: 2, samples: [2], expected: [170, 170, 170, 255] },
    { name: 'gray 4', colorType: 0, bitDepth: 4, samples: [10], expected: [170, 170, 170, 255] },
    { name: 'gray 8', colorType: 0, bitDepth: 8, samples: [128], expected: [128, 128, 128, 255] },
    { name: 'gray 16', colorType: 0, bitDepth: 16, samples: [0x8080], expected: [128, 128, 128, 255] },
    { name: 'rgb 8', colorType: 2, bitDepth: 8, samples: [12, 34, 56], expected: [12, 34, 56, 255] },
    { name: 'rgb 16', colorType: 2, bitDepth: 16, samples: [0x8000, 0x4000, 0x2000], expected: [128, 64, 32, 255] },
    { name: 'palette 1', colorType: 3, bitDepth: 1, samples: [1], expected: [255, 127, 127, 255], palette: new Uint8Array([0, 0, 0, 255, 0, 0]), transparency: new Uint8Array([255, 128]) },
    { name: 'palette 2', colorType: 3, bitDepth: 2, samples: [1], expected: [255, 127, 127, 255], palette: new Uint8Array([0, 0, 0, 255, 0, 0]), transparency: new Uint8Array([255, 128]) },
    { name: 'palette 4', colorType: 3, bitDepth: 4, samples: [1], expected: [255, 127, 127, 255], palette: new Uint8Array([0, 0, 0, 255, 0, 0]), transparency: new Uint8Array([255, 128]) },
    { name: 'palette 8', colorType: 3, bitDepth: 8, samples: [1], expected: [255, 127, 127, 255], palette: new Uint8Array([0, 0, 0, 255, 0, 0]), transparency: new Uint8Array([255, 128]) },
    { name: 'gray alpha 8', colorType: 4, bitDepth: 8, samples: [128, 64], expected: [223, 223, 223, 255] },
    { name: 'gray alpha 16', colorType: 4, bitDepth: 16, samples: [0x8000, 0x4000], expected: [223, 223, 223, 255] },
    { name: 'rgba 8', colorType: 6, bitDepth: 8, samples: [12, 34, 56, 78], expected: [181, 187, 194, 255] },
    { name: 'rgba 16', colorType: 6, bitDepth: 16, samples: [0x8000, 0x4000, 0x2000, 0x1000], expected: [247, 243, 241, 255] },
  ];
  for (const c of cases) {
    const apng = await decodeApng(makeOneFrameApng({
      width: 1,
      height: 1,
      colorType: c.colorType,
      bitDepth: c.bitDepth,
      scanlines: scanlines([packSamples(c.samples, c.bitDepth)]),
      palette: c.palette,
      transparency: c.transparency,
    }));
    assert.deepEqual(px(apng.frames[0], 1, 0, 0), c.expected, c.name);
  }
});

test('greyscale and RGB transparency chunks make matching samples transparent', async () => {
  const grayTrns = new Uint8Array([0, 128]);
  const gray = await decodeApng(makeOneFrameApng({
    width: 1,
    height: 1,
    colorType: 0,
    bitDepth: 8,
    scanlines: scanlines([packSamples([128], 8)]),
    transparency: grayTrns,
  }));
  assert.deepEqual(px(gray.frames[0], 1, 0, 0), [255, 255, 255, 255]);
  assert.equal(gray.transparent, true);

  const rgbTrns = new Uint8Array([0, 12, 0, 34, 0, 56]);
  const rgb = await decodeApng(makeOneFrameApng({
    width: 1,
    height: 1,
    colorType: 2,
    bitDepth: 8,
    scanlines: scanlines([packSamples([12, 34, 56], 8)]),
    transparency: rgbTrns,
  }));
  assert.equal(rgb.transparent, true);
});

test('16 bit samples are scaled to 8 bit the way pngjs scales still PNGs', async () => {
  const apng = await decodeApng(makeOneFrameApng({
    width: 1,
    height: 1,
    colorType: 0,
    bitDepth: 16,
    scanlines: scanlines([packSamples([0x00ff], 16)]),
  }));
  assert.deepEqual(px(apng.frames[0], 1, 0, 0), [1, 1, 1, 255]);
});

test('Adam7 interlaced pictures land at the right pixels', async () => {
  const width = 8;
  const height = 8;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data.set([x * 32, y * 32, 64 + x + y, 255], (y * width + x) * 4);
    }
  }
  const apng = await decodeApng(makeOneFrameApng({
    width,
    height,
    colorType: 6,
    bitDepth: 8,
    interlace: 1,
    scanlines: adam7Rgba(width, height, data),
  }));
  assert.deepEqual([...apng.frames[0]], [...data]);
});

/** Replaces the nth chunk of one type with changed data and a correct CRC. */
function mutateChunk(bytes: Uint8Array, type: string, n: number, change: (data: Uint8Array) => Uint8Array | void): Uint8Array {
  let p = 8;
  let seen = 0;
  while (p + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const found = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]) === type;
    if (found && seen++ === n) {
      let data: Uint8Array = bytes.slice(p + 8, p + 8 + len);
      data = change(data) ?? data;
      const replacement = pngChunk(type, data);
      const out = new Uint8Array(bytes.length + replacement.length - (12 + len));
      out.set(bytes.slice(0, p), 0);
      out.set(replacement, p);
      out.set(bytes.slice(p + 12 + len), p + replacement.length);
      return out;
    }
    p += 12 + len;
  }
  throw new Error(`chunk ${type} not found`);
}

test('damaged picture data is counted and never makes a pass', async () => {
  const good = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, white) },
    { width: 8, height: 8, data: solid(8, 8, red) },
  ]);
  const damaged = mutateChunk(good, 'fdAT', 0, (data) => {
    data[data.length - 1] ^= 0xff;
  });
  const apng = await decodeApng(damaged);
  assert.equal(apng.damagedFrames, 1);
  assert.equal(apng.truncated, false);
  assert.deepEqual(px(apng.frames[1], 8, 0, 0), [255, 255, 255, 255]);

  const trailing = mutateChunk(good, 'fdAT', 0, (data) => {
    const grown = new Uint8Array(data.length + 1);
    grown.set(data);
    grown[grown.length - 1] = 0;
    return grown;
  });
  assert.equal((await decodeApng(trailing)).damagedFrames, 1, 'bytes after the compressed stream are damage');

  const file = join(OUT, 'damaged-frame.png');
  writeFileSync(file, damaged);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.equal(rep.media.kind, 'apng');
  assert.match(rep.reasons.find((x: { code: string }) => x.code === 'incomplete').message, /1 of 2 frames/);
});

test('a cut APNG is incomplete and a bad CRC or sequence is fatal, never a pass', async () => {
  const good = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, white) },
    { width: 8, height: 8, data: solid(8, 8, red) },
  ]);
  const cut = good.slice(0, good.length - 20);
  const apng = await decodeApng(cut);
  assert.equal(apng.truncated, true);
  assert.equal(apng.frames.length, 1);

  const badCrc = good.slice();
  badCrc[badCrc.length - 1] ^= 1;
  await assert.rejects(() => decodeApng(badCrc), /CRC/);

  const badSequence = mutateChunk(good, 'fdAT', 0, (data) => {
    data[3] ^= 1;
  });
  await assert.rejects(() => decodeApng(badSequence), /sequence/);
});

test('looping covers at least two plays and 6 s, including the seam', async () => {
  const frame = (color: [number, number, number, number]) => ({ width: 8, height: 8, data: solid(8, 8, color), delayNum: 100 });
  const apng = await decodeApng(makeApngRgba(8, 8, [frame([0, 0, 0, 255]), frame(white)], { plays: 0 }));
  const seq = loopApngFrames(apng);
  assert.ok(seq[seq.length - 1].t >= 5.9);
  const a = new FlashAnalyzer({ width: 8, height: 8, displayWidth: 400, displayHeight: 300 });
  for (const s of seq) a.push(apng.frames[s.frame], s.t);
  assert.equal(a.finish().wcag231, 'fail');

  const once = await decodeApng(makeApngRgba(8, 8, [frame([0, 0, 0, 255]), frame(white)], { plays: 1 }));
  assert.equal(loopApngFrames(once).length, 3);
});

test('the command line screens a flashing APNG and reports its kind and loop note', async () => {
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 8,
    height: 8,
    data: solid(8, 8, i % 2 ? white : [0, 0, 0, 255]),
    delayNum: 100,
  }));
  const file = join(OUT, 'flashing.apng');
  writeFileSync(file, makeApngRgba(8, 8, frames));
  const r = runCli([file, '--json', '--display', '400x300']);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.wcag231, 'fail');
  assert.equal(rep.media.kind, 'apng');
  assert.ok(rep.media.notes.some((n: string) => n.includes('APNG screened while looping')));
});

test('a transparent APNG passing over white is screened again over black', async () => {
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 8,
    height: 8,
    data: solid(8, 8, i % 2 ? clear : white),
    delayNum: 100,
  }));
  const file = join(OUT, 'white-transparent.png');
  writeFileSync(file, makeApngRgba(8, 8, frames));
  const r = runCli([file, '--json', '--display', '400x300']);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.wcag231, 'fail');
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
  assert.ok(rep.media.notes.some((n: string) => n.includes('#000000')));
});

test('known red flash rates are measured in small and large APNGs', () => {
  const grey: [number, number, number, number] = [127, 127, 127, 255];
  for (const rate of [2, 3, 4]) {
    for (const [label, width, height] of [['small', 100, 100], ['large', 400, 300]] as const) {
      const file = join(OUT, `red-${rate}hz-${label}.png`);
      // APNG delays are whole milliseconds in browsers. Use 166/167 ms for 3 Hz rather than writing the exact
      // rational 1/6 s, which browsers truncate to 166 ms. Six whole millisecond delays averaging 1/6 s keep the intended rate.
      const delays = rate === 3 ? [167, 167, 167, 167, 166, 166] : [500 / rate, 500 / rate];
      writeFileSync(file, makeApngRgba(width, height, delays.map((delayNum, i) => ({
        width,
        height,
        data: solid(width, height, i % 2 ? grey : red),
        delayNum,
      }))));
      const r = runCli([file, '--json']);
      assert.notEqual(r.code, 2, `${rate} Hz ${label}: ${r.stdout}${r.stderr}`);
      assert.equal(r.code, label === 'large' && rate === 4 ? 1 : 0, `${rate} Hz ${label}: exit ${r.code}`);
      const rep = JSON.parse(r.stdout);
      assert.equal(rep.media.kind, 'apng');
      if (label === 'large') {
        assert.ok(Math.abs(rep.red.maxFlashesPerSecond - rate) < 0.1, `${rate} Hz ${label}: got ${rep.red.maxFlashesPerSecond}`);
        assert.equal(rep.wcag231, rate === 4 ? 'fail' : 'pass');
        if (rate === 4) {
          assert.ok(rep.red.maxAreaRatio >= 1, `large area ratio ${rep.red.maxAreaRatio}`);
          assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'red-flash'));
        } else {
          assert.ok(!rep.reasons.some((x: { code: string }) => x.code === 'red-flash'));
        }
      } else {
        assert.equal(rep.wcag231, 'pass');
        assert.ok(rep.red.maxAreaRatio < 1, `small area ratio ${rep.red.maxAreaRatio}`);
        const small = rep.reasons.find((x: { code: string; peakFlashesPerSecond?: number }) => x.code === 'small-frame');
        if (rate === 4) {
          assert.ok(small, `small-frame warning missing: ${JSON.stringify(rep.reasons)}`);
          assert.ok(Math.abs(small.peakFlashesPerSecond - rate) < 0.1, `${rate} Hz small warning: got ${small.peakFlashesPerSecond}`);
        } else {
          assert.equal(small, undefined, `unexpected small-frame warning at ${rate} Hz`);
        }
      }
    }
  }
});

test('--fix refuses an APNG plainly and writes nothing', () => {
  const file = join(OUT, 'fix-refused.png');
  writeFileSync(file, makeApngRgba(4, 4, [{ width: 4, height: 4, data: solid(4, 4, red) }]));
  const out = join(OUT, 'fix-refused.reduced.png');
  const r = runCli([file, '--fix', '--fix-out', out]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot write a reduced flash APNG/);
  assert.equal(existsSync(out), false);
});

test('a static PNG still uses the PNG sequence path', async () => {
  const { PNG } = await import('pngjs');
  const png = new PNG({ width: 2, height: 2 });
  png.data.fill(255);
  const file = join(OUT, 'still.png');
  writeFileSync(file, PNG.sync.write(png));
  const r = runCli([file, '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).media.kind, 'images');
});
