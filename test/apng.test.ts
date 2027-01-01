// APNG decoding: frame control, disposal, blending, PNG colour formats, damage and looping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodeApng, loopApngFrames, FlashAnalyzer, MISNAMED_APNG_NOT_CHECKED } from '../src/core/index.ts';
import { ApngDecoder } from '../src/core/apng.ts';
import { OUT, runCli } from './helpers.ts';
import { makeApngRgba, makeOneFrameApng, solid, packSamples, scanlines, pngChunk } from './apng-media.ts';
import { externalApngFixtures } from './apng-external-media.ts';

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


test('a wrong zlib checksum in a separate default image is damage', async () => {
  const good = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500 },
    { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500 },
  ], { separateDefault: true, defaultImage: solid(4, 4, blue) });
  const damaged = mutateChunk(good, 'IDAT', 0, (data) => {
    data[data.length - 1] ^= 1;
  });
  const decoded = await decodeApng(damaged);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.truncated, true);
  assert.ok(decoded.notes.some((n) => n.includes('default PNG image')));

  const file = join(OUT, 'poster-bad-checksum.png');
  writeFileSync(file, damaged);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'));
});

test('image data interrupted by another chunk is damage, while adjacent split data is valid', async () => {
  const frame = { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500, split: true };
  const other = { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500 };
  const text = pngChunk('tEXt', new TextEncoder().encode('Author\0demo'));

  const goodIdat = makeApngRgba(4, 4, [frame, other]);
  assert.equal((await decodeApng(goodIdat)).truncated, false, 'adjacent split IDAT control');
  const interruptedIdat = insertAfterChunk(goodIdat, 'IDAT', 0, text);
  const damaged = await decodeApng(interruptedIdat);
  assert.equal(damaged.frames.length, 2);
  assert.equal(damaged.truncated, true);
  assert.ok(damaged.notes.some((n) => n.includes('interrupted')), damaged.notes.join(' | '));
  const damagedFile = join(OUT, 'interrupted-idat.png');
  writeFileSync(damagedFile, interruptedIdat);
  const damagedRun = runCli([damagedFile, '--json']);
  assert.equal(damagedRun.code, 2, damagedRun.stdout + damagedRun.stderr);
  assert.equal(JSON.parse(damagedRun.stdout).complete, false);

  const goodFdat = makeApngRgba(4, 4, [frame, other], { separateDefault: true, defaultImage: solid(4, 4, blue) });
  assert.equal((await decodeApng(goodFdat)).truncated, false, 'adjacent split fdAT control');
  const interruptedFdat = insertAfterChunk(goodFdat, 'fdAT', 0, text);
  // Chromium ends the frame's picture at the text chunk and leaves the rest transparent, which can flash.
  const stopped = await decodeApng(interruptedFdat);
  assert.equal(stopped.frames.length, 2);
  assert.equal(stopped.truncated, true);
  assert.ok(stopped.notes.some((n) => n.includes('interrupted')), stopped.notes.join(' | '));
  const stoppedFile = join(OUT, 'interrupted-fdat.png');
  writeFileSync(stoppedFile, interruptedFdat);
  const stoppedRun = runCli([stoppedFile, '--json']);
  assert.equal(stoppedRun.code, 2, stoppedRun.stdout + stoppedRun.stderr);
  assert.equal(JSON.parse(stoppedRun.stdout).complete, false);
});

test('a damaged ancillary chunk still interrupts a physical IDAT run', async () => {
  const frame = { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500, split: true };
  const other = { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500 };
  const text = pngChunk('tEXt', new TextEncoder().encode('Author\0demo'));
  const good = makeApngRgba(4, 4, [frame, other]);
  const inserted = insertAfterChunk(good, 'IDAT', 0, text);
  const damagedCrc = flipChunkCrc(inserted, 'tEXt', 0);
  const decoded = await decodeApng(damagedCrc);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.truncated, true);
  assert.ok(decoded.notes.some((n) => n.includes('interrupted')), decoded.notes.join(' | '));

  const file = join(OUT, 'interrupted-idat-bad-crc.png');
  writeFileSync(file, damagedCrc);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'));
});

test('a flash is still found when text stands between split fdAT parts of the last frame', async () => {
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i % 2 ? [0, 0, 0, 255] : white),
    delayNum: 100,
    split: i === 7,
  }));
  const text = pngChunk('tEXt', new TextEncoder().encode('Author\0demo'));
  const good = makeApngRgba(200, 200, frames, { separateDefault: true, defaultImage: solid(200, 200, blue) });
  const bytes = insertAfterChunk(good, 'fdAT', 7, text);
  const decoded = await decodeApng(bytes);
  assert.equal(decoded.frames.length, 8);
  assert.equal(decoded.truncated, true);
  assert.deepEqual(px(decoded.frames[7], 200, 0, 0), [0, 0, 0, 255]);

  const file = join(OUT, 'interrupted-last-fdat.png');
  writeFileSync(file, bytes);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.equal(rep.verdict, 'fail');
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'general-flash'));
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

test('16 bit samples use the high byte shown by Chromium and WebKit', async () => {
  const apng = await decodeApng(makeOneFrameApng({
    width: 2,
    height: 1,
    colorType: 0,
    bitDepth: 16,
    scanlines: scanlines([packSamples([0x00ff, 0x0100], 16)]),
  }));
  assert.deepEqual(px(apng.frames[0], 2, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(px(apng.frames[0], 2, 1, 0), [1, 1, 1, 255]);
});

test('independent interlaced writer files match the three browser consensus exactly', async () => {
  const formats = new Set<string>();
  const small = new Set<string>();
  const filters = new Set<number>();
  for (const fixture of externalApngFixtures) {
    formats.add(`${fixture.colorType}/${fixture.bitDepth}`);
    if (fixture.width <= 9 && fixture.height <= 9) small.add(`${fixture.width}x${fixture.height}`);
    const filterMatch = /-filter(\d)-13x11$/.exec(fixture.name);
    if (filterMatch) filters.add(Number(filterMatch[1]));
    const apng = await decodeApng(new Uint8Array(Buffer.from(fixture.apng, 'base64')));
    assert.equal(apng.damagedFrames, 0, fixture.name);
    assert.equal(apng.truncated, false, fixture.name);
    assert.equal(apng.frames.length, 1, fixture.name);
    assert.deepEqual([...apng.frames[0]], [...Buffer.from(fixture.rgba, 'base64')], fixture.name);
  }
  assert.equal(small.size, 81, 'every size from 1 x 1 through 9 x 9 is present');
  assert.deepEqual([...formats].sort(), [
    '0/1', '0/16', '0/2', '0/4', '0/8',
    '2/16', '2/8',
    '3/1', '3/2', '3/4', '3/8',
    '4/16', '4/8',
    '6/16', '6/8',
  ]);
  assert.deepEqual([...filters].sort(), [0, 1, 2, 3, 4]);
});

/** Inserts an ancillary chunk directly after IHDR. */
function insertAfterIhdr(bytes: Uint8Array, type: string, data: Uint8Array): Uint8Array {
  const part = pngChunk(type, data);
  const out = new Uint8Array(bytes.length + part.length);
  out.set(bytes.slice(0, 33), 0);
  out.set(part, 33);
  out.set(bytes.slice(33), 33 + part.length);
  return out;
}

test('unimportant chunk damage and trailing bytes are notes, not refusals', async () => {
  const good = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ]);
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(45455, 0);
  const withGamma = insertAfterIhdr(good, 'gAMA', gamma);
  const badGammaCrc = withGamma.slice();
  badGammaCrc[33 + 8] ^= 1; // change gAMA data without changing its CRC
  const decodedBadCrc = await decodeApng(badGammaCrc);
  assert.equal(decodedBadCrc.frames.length, 2);
  assert.equal(decodedBadCrc.truncated, false);
  assert.ok(decodedBadCrc.notes.some((n) => n.includes('gAMA') && n.includes('ignored')));

  const unknown = insertAfterIhdr(good, 'prVw', new Uint8Array([1, 2, 3]));
  const decodedUnknown = await decodeApng(unknown);
  assert.equal(decodedUnknown.frames.length, 2);
  assert.ok(decodedUnknown.notes.some((n) => n.includes('unknown ancillary') && n.includes('prVw')));

  const trailing = new Uint8Array(good.length + 7);
  trailing.set(good);
  trailing.set([1, 2, 3, 4, 5, 6, 7], good.length);
  const decodedTrailing = await decodeApng(trailing);
  assert.equal(decodedTrailing.frames.length, 2);
  assert.ok(decodedTrailing.notes.some((n) => n.includes('bytes after IEND')));
});

test('a frame count mismatch is incomplete rather than fatal, and extra frames are left unplayed as browsers do', async () => {
  const two = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ]);
  const declaresOne = mutateChunk(two, 'acTL', 0, (data) => {
    new DataView(data.buffer, data.byteOffset).setUint32(0, 1);
  });
  const decodedExtra = await decodeApng(declaresOne);
  assert.equal(decodedExtra.frames.length, 1);
  assert.equal(decodedExtra.truncated, true);
  assert.ok(decodedExtra.notes.some((n) => n.includes('not played by browsers')));

  const declaresThree = mutateChunk(two, 'acTL', 0, (data) => {
    new DataView(data.buffer, data.byteOffset).setUint32(0, 3);
  });
  const decodedMissing = await decodeApng(declaresThree);
  assert.equal(decodedMissing.frames.length, 2);
  assert.equal(decodedMissing.truncated, true);
});

/** Flips one byte of a chunk's data or CRC without repairing the CRC. */
function damageChunk(bytes: Uint8Array, type: string, dataOffset: number | null): Uint8Array {
  const out = bytes.slice();
  let p = 8;
  while (p + 8 <= out.length) {
    const len = new DataView(out.buffer, out.byteOffset + p).getUint32(0);
    const name = String.fromCharCode(out[p + 4], out[p + 5], out[p + 6], out[p + 7]);
    if (name === type) {
      out[p + 8 + (dataOffset ?? len + 3)] ^= 1;
      return out;
    }
    p += 12 + len;
  }
  throw new Error(`${type} not found`);
}

test('readable APNG chunks with wrong CRCs are screened leniently but are always incomplete', async () => {
  const good = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ]);
  const badActl = damageChunk(good, 'acTL', null);
  const decodedActl = await decodeApng(badActl);
  assert.equal(decodedActl.frames.length, 2);
  assert.equal(decodedActl.truncated, true);
  assert.ok(decodedActl.notes.some((n) => n.includes('acTL') && n.includes('incomplete')));

  const badFdat = damageChunk(good, 'fdAT', 4);
  const decodedFdat = await decodeApng(badFdat);
  assert.equal(decodedFdat.frames.length, 2);
  assert.equal(decodedFdat.damagedFrames, 1);
  assert.equal(decodedFdat.truncated, true);
  assert.ok(decodedFdat.notes.some((n) => n.includes('fdAT') && n.includes('incomplete')));
});

test('IDAT after fdAT is ignored but always said', async () => {
  const bytes = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ], { separateDefault: true });
  // Insert a stray IDAT just before IEND, while the second frame already holds fdAT data.
  const stray = pngChunk('IDAT', new Uint8Array([0]));
  const atIend = bytes.length - 12;
  const out = new Uint8Array(bytes.length + stray.length);
  out.set(bytes.slice(0, atIend), 0);
  out.set(stray, atIend);
  out.set(bytes.slice(atIend), atIend + stray.length);
  const decoded = await decodeApng(out);
  assert.equal(decoded.frames.length, 2);
  assert.ok(decoded.notes.some((n) => n.includes('IDAT') && n.includes('fdAT')));
});


test('IDAT in a later frame is ignored and named, just as after fdAT in the same frame', async () => {
  const bytes = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
    { width: 4, height: 4, data: solid(4, 4, blue) },
  ], { separateDefault: true });
  let at = -1;
  let seen = 0;
  for (let p = 8; p + 8 <= bytes.length;) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'fdAT') {
      seen++;
      if (seen === 2) {
        at = p;
        break;
      }
    }
    p += 12 + len;
  }
  assert.ok(at > 0, 'second fdAT found');
  const stray = pngChunk('IDAT', new Uint8Array([0]));
  const out = new Uint8Array(bytes.length + stray.length);
  out.set(bytes.slice(0, at), 0);
  out.set(stray, at);
  out.set(bytes.slice(at), at + stray.length);
  const decoded = await decodeApng(out);
  assert.equal(decoded.frames.length, 3);
  assert.equal(decoded.damagedFrames, 0, 'the stray IDAT is ignored instead of damaging the valid frame');
  assert.deepEqual(px(decoded.frames[1], 4, 0, 0), [0, 255, 0, 255]);
  assert.ok(decoded.notes.some((n) => n.includes('IDAT') && n.includes('not used')));
});

test('a JavaScript runtime without DecompressionStream names the browser limit and the command line', () => {
  const bytes = makeApngRgba(2, 2, [{ width: 2, height: 2, data: solid(2, 2, red) }]);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'DecompressionStream');
  Object.defineProperty(globalThis, 'DecompressionStream', { value: undefined, configurable: true, writable: true });
  try {
    assert.throws(() => new ApngDecoder(bytes), /cannot check animated PNGs.*DecompressionStream.*command line/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'DecompressionStream', descriptor);
  }
});

test('the decoded-picture memory cap stops materialisation with an incomplete note', async () => {
  const bytes = makeApngRgba(4, 4, Array.from({ length: 4 }, () => ({ width: 4, height: 4, data: solid(4, 4, red) })));
  const decoded = await decodeApng(bytes, { maxDecodedBytes: 4 * 4 * 4 * 2 });
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.memoryLimited, true);
  assert.equal(decoded.truncated, true);
  assert.ok(decoded.notes.some((n) => n.includes('decoded picture memory') && n.includes('incomplete')));
});

/** Flips one bit of the stored CRC of the nth chunk of one type without changing its data. */
function flipChunkCrc(bytes: Uint8Array, type: string, n: number): Uint8Array {
  let p = 8;
  let seen = 0;
  while (p + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const end = p + 12 + len;
    if (String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]) === type && seen++ === n) {
      const out = bytes.slice();
      out[end - 1] ^= 1;
      return out;
    }
    p = end;
  }
  throw new Error(`chunk ${type} not found`);
}

/** Inserts a whole chunk immediately after the nth chunk of one type. */
function insertAfterChunk(bytes: Uint8Array, type: string, n: number, insertion: Uint8Array): Uint8Array {
  let p = 8;
  let seen = 0;
  while (p + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const end = p + 12 + len;
    if (String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]) === type && seen++ === n) {
      const out = new Uint8Array(bytes.length + insertion.length);
      out.set(bytes.slice(0, end), 0);
      out.set(insertion, end);
      out.set(bytes.slice(end), end + insertion.length);
      return out;
    }
    p = end;
  }
  throw new Error(`chunk ${type} not found`);
}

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
  assert.deepEqual(px(apng.frames[1], 8, 0, 0), [255, 0, 0, 255], 'Chromium, Firefox and WebKit show fully inflated data even when its Adler bytes are wrong');

  const redFirst = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, red) },
    { width: 8, height: 8, data: solid(8, 8, green) },
  ]);
  const redDamaged = mutateChunk(redFirst, 'fdAT', 0, (data) => {
    data[data.length - 1] ^= 0xff;
  });
  const decodedRedDamaged = await decodeApng(redDamaged);
  assert.equal(decodedRedDamaged.damagedFrames, 1);
  assert.deepEqual(px(decodedRedDamaged.frames[1], 8, 0, 0), [0, 255, 0, 255]);

  const trailing = mutateChunk(good, 'fdAT', 0, (data) => {
    const grown = new Uint8Array(data.length + 1);
    grown.set(data);
    grown[grown.length - 1] = 0;
    return grown;
  });
  const decodedTrailing = await decodeApng(trailing);
  assert.equal(decodedTrailing.damagedFrames, 0, 'bytes after the end of the compressed stream are ignored');
  assert.deepEqual(px(decodedTrailing.frames[1], 8, 0, 0), [255, 0, 0, 255]);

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


/** Writes a greyscale+alpha APNG whose opaque white frames alternate with fully transparent frames. */
function flashingTransparentGrayAlphaApng(width: number, height: number, frames: number, delayNum: number): Uint8Array {
  const u32v = (v: number) => {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, v);
    return out;
  };
  const u16v = (v: number) => {
    const out = new Uint8Array(2);
    new DataView(out.buffer).setUint16(0, v);
    return out;
  };
  const cat = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  const scanlinesFor = (opaque: boolean) => {
    const stride = 1 + width * 2;
    const out = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = y * stride + 1 + x * 2;
        out[at] = 255;
        out[at + 1] = opaque ? 255 : 0;
      }
    }
    return out;
  };
  const ihdr = cat([u32v(width), u32v(height), new Uint8Array([8, 4, 0, 0, 0])]);
  const chunks: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('acTL', cat([u32v(frames), u32v(0)])),
  ];
  let sequence = 0;
  for (let i = 0; i < frames; i++) {
    chunks.push(pngChunk('fcTL', cat([
      u32v(sequence++), u32v(width), u32v(height), u32v(0), u32v(0), u16v(delayNum), u16v(1000), new Uint8Array([0, 0]),
    ])));
    const compressed = new Uint8Array(deflateSync(scanlinesFor(i % 2 === 0)));
    chunks.push(i === 0 ? pngChunk('IDAT', compressed) : pngChunk('fdAT', cat([u32v(sequence++), compressed])));
  }
  chunks.push(pngChunk('IEND', new Uint8Array(0)));
  return cat(chunks);
}

test('a transparent APNG warning over black beats a pass over white', () => {
  const file = join(OUT, 'transparent-warning.png');
  writeFileSync(file, flashingTransparentGrayAlphaApng(100, 100, 7, 100));
  const run = (args: string[]) => {
    const r = runCli([file, '--strict', '--json', ...args]);
    return { code: r.code, report: JSON.parse(r.stdout), output: r.stdout + r.stderr };
  };
  const white = run(['--background', 'ffffff']);
  const black = run(['--background', '000000']);
  const auto = run([]);
  assert.equal(white.report.verdict, 'pass', white.output);
  assert.equal(black.report.verdict, 'warn', black.output);
  assert.equal(auto.report.verdict, 'warn', auto.output);
  assert.equal(auto.code, 1, auto.output);
  assert.ok(auto.report.media.notes.some((n: string) => n.includes('#000000')), auto.report.media.notes.join(' | '));
});

test('an incomplete tie still names the flash warning over black', () => {
  const file = join(OUT, 'transparent-warning-incomplete.png');
  const bytes = flashingTransparentGrayAlphaApng(100, 100, 7, 100);
  writeFileSync(file, bytes.slice(0, bytes.length - 12));
  const r = runCli([file, '--strict', '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.verdict, 'warn');
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'));
  assert.ok(rep.reasons.some((x: { code: string; level: string }) => x.level === 'warn' && x.code !== 'incomplete'), JSON.stringify(rep.reasons));
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'), JSON.stringify(rep.reasons));
  assert.ok(rep.media.notes.some((n: string) => n.includes('#000000')), rep.media.notes.join(' | '));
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


function twoFrameFlashingApng(): Uint8Array {
  return makeApngRgba(200, 200, [
    { width: 200, height: 200, data: solid(200, 200, [0, 0, 0, 255]), delayNum: 100 },
    { width: 200, height: 200, data: solid(200, 200, [255, 255, 255, 255]), delayNum: 100 },
  ]);
}

function flashingPatchApng(): Uint8Array {
  const width = 256;
  const height = 192;
  return makeApngRgba(width, height, Array.from({ length: 12 }, (_, i) => {
    const data = solid(width, height, [0, 0, 0, 255]);
    if (i % 2) {
      for (let y = 64; y < 128; y++) for (let x = 64; x < 128; x++) data.set([255, 255, 255, 255], (y * width + x) * 4);
    }
    return { width, height, data, delayNum: 1, delayDen: 10 };
  }), { plays: 1 });
}

test('the flashing patch file under a video name is refused, never passed', () => {
  const file = join(OUT, 'patch-renamed.mp4');
  writeFileSync(file, flashingPatchApng());
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.schema, 'stillfield/not-screened@1');
  assert.equal(result.error, MISNAMED_APNG_NOT_CHECKED);
  assert.equal(result.verdict, undefined);
});

test('a two-frame looping APNG is refused under other names and fails under a PNG name', () => {
  const bytes = twoFrameFlashingApng();
  for (const name of ['byte-routed.webp', 'byte-routed.mp4', 'byte-routed.gif', 'byte-routed']) {
    const file = join(OUT, name);
    writeFileSync(file, bytes);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 2, `${name}: ${r.stdout}${r.stderr}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.schema, 'stillfield/not-screened@1', name);
    assert.equal(result.error, MISNAMED_APNG_NOT_CHECKED, name);
    assert.equal(result.verdict, undefined, name);
  }
  for (const name of ['byte-routed.png', 'byte-routed.PNG']) {
    const file = join(OUT, name);
    writeFileSync(file, bytes);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 1, `${name}: ${r.stdout}${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.media.kind, 'apng', name);
    assert.equal(report.wcag231, 'fail', name);
  }
});

test('a steady APNG named as WebP is refused rather than screened', () => {
  const file = join(OUT, 'steady-renamed.webp');
  writeFileSync(file, makeApngRgba(64, 64, [
    { width: 64, height: 64, data: solid(64, 64, red), delayNum: 100 },
    { width: 64, height: 64, data: solid(64, 64, red), delayNum: 100 },
  ]));
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.schema, 'stillfield/not-screened@1');
  assert.equal(result.error, MISNAMED_APNG_NOT_CHECKED);
});

test('--fix refuses a misnamed APNG plainly and writes nothing', () => {
  const bytes = twoFrameFlashingApng();
  for (const name of ['fix-apng-renamed.webp', 'fix-apng-renamed.mp4']) {
    const file = join(OUT, name);
    const out = join(OUT, `${name}.reduced.mp4`);
    writeFileSync(file, bytes);
    rmSync(out, { force: true });
    const r = runCli([file, '--fix', '--fix-out', out]);
    assert.equal(r.code, 2, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /cannot write a reduced flash APNG/);
    assert.equal(existsSync(out), false, name);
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


test('a damaged frame with blend OVER leaves the previous picture through the transparent repair', async () => {
  const bytes = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, blue) },
    { width: 8, height: 8, data: solid(8, 8, red), blendOp: 1 },
  ]);
  const damaged = mutateChunk(bytes, 'fdAT', 0, (data) => {
    data[4] = 0; // the first zlib header byte after the fdAT sequence number: the stream cannot start
  });
  const decoded = await decodeApng(damaged);
  assert.equal(decoded.damagedFrames, 1);
  assert.deepEqual(px(decoded.frames[1], 8, 0, 0), [0, 0, 255, 255], 'transparent source-over data is a no-op');
});

/** Removes the first chunk of one type, preserving every other byte. */
function removeChunk(bytes: Uint8Array, type: string): Uint8Array {
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p).getUint32(0);
    const found = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]) === type;
    if (found) {
      const out = new Uint8Array(bytes.length - 12 - len);
      out.set(bytes.slice(0, p), 0);
      out.set(bytes.slice(p + 12 + len), p);
      return out;
    }
    p += 12 + len;
  }
  throw new Error(`${type} not found`);
}

test('browser-played structural damage is incomplete, and a missing IDAT is refused as browsers refuse it', async () => {
  const good = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ]);

  // PNG signature + IHDR is 33 bytes, acTL 20 bytes and the first fcTL 38 bytes in this writer.
  const reordered = new Uint8Array(good.length);
  reordered.set(good.slice(0, 33), 0);
  reordered.set(good.slice(53, 91), 33);
  reordered.set(good.slice(33, 53), 71);
  reordered.set(good.slice(91), 91);
  const decodedOrder = await decodeApng(reordered);
  assert.equal(decodedOrder.frames.length, 2);
  assert.equal(decodedOrder.truncated, true);
  assert.ok(decodedOrder.notes.some((n) => n.includes('frame control') && n.includes('animation control')));

  const badEnd = mutateChunk(good, 'IEND', 0, () => new Uint8Array([1]));
  const decodedEnd = await decodeApng(badEnd);
  assert.equal(decodedEnd.frames.length, 2);
  assert.equal(decodedEnd.truncated, true);
  assert.ok(decodedEnd.notes.some((n) => n.includes('IEND')));

  const separated = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red) },
    { width: 4, height: 4, data: solid(4, 4, green) },
  ], { separateDefault: true, defaultImage: solid(4, 4, blue) });
  const brokenPoster = mutateChunk(separated, 'IDAT', 0, () => new Uint8Array([0]));
  const decodedPoster = await decodeApng(brokenPoster);
  assert.equal(decodedPoster.frames.length, 2);
  assert.equal(decodedPoster.truncated, true);
  assert.ok(decodedPoster.notes.some((n) => n.includes('default PNG image')));

  const noIdat = removeChunk(separated, 'IDAT');
  await assert.rejects(() => decodeApng(noIdat), /no IDAT|IDAT image data/);
});

test('the command line marks browser-played structural APNG damage incomplete', async () => {
  const good = makeApngRgba(4, 4, [
    { width: 4, height: 4, data: solid(4, 4, red), delayNum: 500 },
    { width: 4, height: 4, data: solid(4, 4, green), delayNum: 500 },
  ]);
  const badEnd = mutateChunk(good, 'IEND', 0, () => new Uint8Array([1]));
  const file = join(OUT, 'structural-bad-end.png');
  writeFileSync(file, badEnd);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'));
});
