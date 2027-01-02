import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync } from 'node:zlib';
import { OUT, runCli } from './helpers.ts';
import { decodeGif } from '../src/core/index.ts';
import { openSource } from '../src/node/sources.ts';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u32 = (n: number): Uint8Array => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function chunk(type: string, payload: Uint8Array): Uint8Array {
  const name = ascii(type);
  return cat(u32(payload.length), name, payload, u32(crc32(cat(name, payload))));
}
function pngChunks(
  width: number,
  height: number,
  idat: Uint8Array | null,
  opts: { bitDepth?: number; colorType?: number; interlace?: number; palette?: Uint8Array; idatPieces?: Uint8Array[] } = {},
): Uint8Array {
  const ihdr = cat(u32(width), u32(height), Uint8Array.of(opts.bitDepth ?? 8, opts.colorType ?? 6, 0, 0, opts.interlace ?? 0));
  const pieces = opts.idatPieces ?? (idat ? [idat] : []);
  return cat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr),
    ...(opts.palette ? [chunk('PLTE', opts.palette)] : []),
    ...pieces.map((piece) => chunk('IDAT', piece)),
    chunk('IEND', new Uint8Array(0)),
  );
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;
function samplesPerPixel(colorType: number): number {
  return colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
}
function scanlineBytes(width: number, bitsPerPixel: number): number {
  return Math.ceil((width * bitsPerPixel) / 8);
}
function passSize(width: number, height: number, pass: readonly [number, number, number, number] | number[]): [number, number] {
  const [x0, y0, xs, ys] = pass;
  return [width > x0 ? Math.ceil((width - x0) / xs) : 0, height > y0 ? Math.ceil((height - y0) / ys) : 0];
}
function scanlineData(width: number, height: number, bitDepth: number, colorType: number, interlace: number): Uint8Array {
  const bits = samplesPerPixel(colorType) * bitDepth;
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]] as const;
  let total = 0;
  for (const pass of passes) {
    const [pw, ph] = passSize(width, height, pass);
    if (pw && ph) total += ph * (1 + scanlineBytes(pw, bits));
  }
  const out = new Uint8Array(total);
  const fill = colorType === 3 ? 0 : 0xff;
  let at = 0;
  for (const pass of passes) {
    const [pw, ph] = passSize(width, height, pass);
    if (!pw || !ph) continue;
    for (let y = 0; y < ph; y++) {
      out[at++] = 0;
      out.fill(fill, at, at + scanlineBytes(pw, bits));
      at += scanlineBytes(pw, bits);
    }
  }
  return out;
}
function validPng(width: number, height: number, bitDepth = 8, colorType = 6, interlace = 0, palette?: Uint8Array): Uint8Array {
  const raw = scanlineData(width, height, bitDepth, colorType, interlace);
  return pngChunks(width, height, deflateSync(raw, { level: 9 }), { bitDepth, colorType, interlace, palette });
}

async function readFirstFrame(file: string): Promise<Uint8Array> {
  const source = await openSource(file, { display: 'native' });
  for await (const frame of source.frames) return Uint8Array.from(frame.data);
  throw new Error('no frame');
}

async function deflateFlatRgba(width: number, height: number, rgba: [number, number, number, number]): Promise<Uint8Array> {
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = rgba[0];
    row[2 + x * 4] = rgba[1];
    row[3 + x * 4] = rgba[2];
    row[4 + x * 4] = rgba[3];
  }
  const rowsPerWrite = 4;
  const rows = Buffer.alloc(row.length * rowsPerWrite);
  for (let y = 0; y < rowsPerWrite; y++) row.copy(rows, y * row.length);
  const deflate = createDeflate({ level: 9 });
  const pieces: Buffer[] = [];
  deflate.on('data', (piece: Buffer) => pieces.push(piece));
  const done = new Promise<void>((resolve, reject) => {
    deflate.once('end', resolve);
    deflate.once('error', reject);
  });
  for (let y = 0; y < height; y += rowsPerWrite) {
    const count = Math.min(rowsPerWrite, height - y);
    if (!deflate.write(count === rowsPerWrite ? rows : rows.subarray(0, count * row.length))) await once(deflate, 'drain');
  }
  deflate.end();
  await done;
  return cat(...pieces);
}

function largeLogicalScreenGif(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    width & 255, width >>> 8, height & 255, height >>> 8,
    0xf0, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b,
  ]);
}

function boundaryCompressedPng(): Uint8Array {
  return deflateSync(Buffer.alloc(1024 * (1 + 1024 * 4)), { level: 9 });
}

function noisyRgbaScanlines(width: number, height: number): Uint8Array {
  const out = new Uint8Array(height * (1 + width * 4));
  let seed = 123456789;
  let at = 0;
  for (let y = 0; y < height; y++) {
    out[at++] = 0;
    for (let x = 0; x < width * 4; x++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      out[at++] = seed >>> 24;
    }
  }
  return out;
}

function cutNoisePng(width = 256, height = 256): Uint8Array {
  const raw = noisyRgbaScanlines(width, height);
  const row = 1 + width * 4;
  const parts = [Uint8Array.of(0x78, 0x01)];
  for (let y = 0; y < height / 2; y++) {
    const bytes = raw.subarray(y * row, (y + 1) * row);
    const len = bytes.length;
    parts.push(
      Uint8Array.of(0, len & 255, len >>> 8, (~len) & 255, ((~len) >>> 8) & 255),
      bytes,
    );
  }
  const cut = cat(...parts);
  assert.ok(BigInt(cut.length) * 1032n >= BigInt(raw.length), 'the cut stream is above the tiny-file proof');
  return pngChunks(width, height, cut);
}

test('a PNG whose compressed data cannot hold its stated picture is not screened', () => {
  const file = join(OUT, 'short-for-picture.png');
  writeFileSync(file, pngChunks(16384, 8192, null));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /stated as 16384 x 8192/);
  assert.match(report.error, /data is too short/);
});

test('PNG data just below the deflate proof is refused before decoding', () => {
  const compressed = boundaryCompressedPng();
  const scanlineBytesNeeded = 1024 * (1 + 1024 * 4);
  const minimumCompressedBytes = Math.ceil(scanlineBytesNeeded / 1032);
  assert.ok(compressed.length >= minimumCompressedBytes);
  const file = join(OUT, 'just-below-deflate-bound.png');
  writeFileSync(file, pngChunks(1024, 1024, compressed.subarray(0, minimumCompressedBytes - 1)));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /stated as 1024 x 1024/);
  assert.match(report.error, /data is too short/);
});

test('PNG data just above the deflate proof is still screened', () => {
  const compressed = boundaryCompressedPng();
  const scanlineBytesNeeded = 1024 * (1 + 1024 * 4);
  const minimumCompressedBytes = Math.ceil(scanlineBytesNeeded / 1032);
  assert.ok(compressed.length - minimumCompressedBytes < 100, `compressed length ${compressed.length}, minimum ${minimumCompressedBytes}`);
  const file = join(OUT, 'just-above-deflate-bound.png');
  writeFileSync(file, pngChunks(1024, 1024, compressed));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.width, 1024);
  assert.equal(report.media.height, 1024);
});

test('a flat-colour 7680 x 4320 PNG is still screened', async () => {
  const compressed = await deflateFlatRgba(7680, 4320, [255, 255, 255, 255]);
  assert.ok(BigInt(compressed.length) * 1032n >= BigInt(4320 * (1 + 7680 * 4)));
  const file = join(OUT, 'flat-8k.png');
  writeFileSync(file, pngChunks(7680, 4320, compressed));
  const r = runCli([file, '--json'], {}, 30000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.width, 7680);
  assert.equal(report.media.height, 4320);
  assert.equal(report.wcag231, 'pass');
});

test('a flat-colour 1440 x 20000 PNG is still screened', async () => {
  const compressed = await deflateFlatRgba(1440, 20000, [255, 255, 255, 255]);
  assert.ok(BigInt(compressed.length) * 1032n >= BigInt(20000 * (1 + 1440 * 4)));
  const file = join(OUT, 'long-page.png');
  writeFileSync(file, pngChunks(1440, 20000, compressed));
  const r = runCli([file, '--json'], {}, 30000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.width, 1440);
  assert.equal(report.media.height, 20000);
  assert.equal(report.wcag231, 'pass');
});

test('16 bit, palette, 1 bit and grey PNG scanlines are counted by format', () => {
  const palette = Uint8Array.of(0, 0, 0, 255, 255, 255);
  const cases = [
    ['grey-16', 16, 0, undefined],
    ['grey-1', 1, 0, undefined],
    ['palette-8', 8, 3, palette],
    ['palette-1', 1, 3, palette],
    ['truecolour-16', 16, 2, undefined],
  ] as const;
  for (const [name, bitDepth, colorType, plte] of cases) {
    const file = join(OUT, `${name}.png`);
    writeFileSync(file, validPng(19, 13, bitDepth, colorType, 0, plte));
    const r = runCli([file, '--json'], {}, 10000);
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.schema, 'stillfield/report@1');
    assert.equal(report.media.width, 19);
    assert.equal(report.media.height, 13);
  }
});

test('an interlaced PNG is still screened', () => {
  const file = join(OUT, 'interlaced.png');
  writeFileSync(file, validPng(19, 13, 8, 0, 1));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.width, 19);
  assert.equal(report.media.height, 13);
});

test('depth and colour pairs that pngjs accepts are still read', () => {
  const palette = Uint8Array.of(0, 0, 0, 255, 255, 255);
  const cases = [
    ['truecolour-depth-4', 4, 2, undefined],
    ['grey-alpha-depth-1', 1, 4, undefined],
    ['palette-depth-16', 16, 3, palette],
  ] as const;
  for (const [name, bitDepth, colorType, plte] of cases) {
    const file = join(OUT, `${name}.png`);
    writeFileSync(file, validPng(8, 8, bitDepth, colorType, 0, plte));
    const r = runCli([file, '--json'], {}, 10000);
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.schema, 'stillfield/report@1');
    assert.equal(report.media.width, 8);
    assert.equal(report.media.height, 8);
  }
});

test('a PNG whose compressed stream is split across many IDAT chunks is still screened', () => {
  const width = 32;
  const height = 32;
  const compressed = deflateSync(scanlineData(width, height, 8, 6, 0), { level: 9 });
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < compressed.length; at += 7) pieces.push(compressed.subarray(at, at + 7));
  assert.ok(pieces.length > 3);
  const file = join(OUT, 'many-idat.png');
  writeFileSync(file, pngChunks(width, height, null, { idatPieces: pieces }));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
});

test('a still PNG whose compressed stream ends early is not screened', () => {
  const file = join(OUT, 'short-zlib-still.png');
  writeFileSync(file, cutNoisePng());
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /ends before the stated 256 x 256 picture is complete/);
});

test('a short PNG in a folder of frames names the frame and stops the run', () => {
  const dir = join(OUT, 'short-zlib-frames');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '01-good.png'), validPng(256, 256));
  writeFileSync(join(dir, '02-short.png'), cutNoisePng());
  const r = runCli([dir, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /02-short\.png/);
  assert.match(report.error, /ends before the stated 256 x 256 picture is complete/);
});

test('a cut PNG is refused at every size and place, whatever the missing part would show', async () => {
  for (const size of [16, 64, 512, 1024]) {
    const compressed = deflateSync(noisyRgbaScanlines(size, size));
    for (const part of [0.3, 0.6, 0.95]) {
      const file = join(OUT, `cut-${size}-${part}.png`);
      writeFileSync(file, pngChunks(size, size, compressed.subarray(0, Math.floor(compressed.length * part))));
      await assert.rejects(readFirstFrame(file), /ends before the stated \d+ x \d+ picture is complete/, `${size} ${part}`);
    }
  }
});

test('a PNG with a broken block in its stream is called damaged', async () => {
  const raw = noisyRgbaScanlines(64, 64);
  const half = raw.length / 2;
  const block = (bytes: Uint8Array, flip: number): Uint8Array =>
    cat(Uint8Array.of(0, bytes.length & 255, bytes.length >>> 8, ((~bytes.length) & 255) ^ flip, ((~bytes.length) >>> 8) & 255), bytes);
  const stream = cat(Uint8Array.of(0x78, 0x01), block(raw.subarray(0, half), 0), block(raw.subarray(half), 1));
  const file = join(OUT, 'broken-block.png');
  writeFileSync(file, pngChunks(64, 64, stream));
  await assert.rejects(readFirstFrame(file), /picture data in broken-block\.png is damaged/);
});

test('a PNG whose stream starts with wrong bytes is called damaged', async () => {
  const good = deflateSync(noisyRgbaScanlines(64, 64));
  for (const [a, b] of [[0x77, 0x85], [0x00, 0x00], [0x78, 0x9d], [0x78, 0xbb]]) {
    const stream = Uint8Array.from(good);
    stream.set([a, b]);
    const file = join(OUT, 'wrong-start.png');
    writeFileSync(file, pngChunks(64, 64, stream));
    for (let i = 0; i < 5; i++) await assert.rejects(readFirstFrame(file), /picture data in wrong-start\.png is damaged/, `${a} ${b}`);
  }
});

test('a PNG that lacks only the end mark of its stream is read pixel for pixel', async () => {
  const raw = noisyRgbaScanlines(64, 64);
  const file = join(OUT, 'ended.png');
  const open = join(OUT, 'not-ended.png');
  writeFileSync(file, pngChunks(64, 64, deflateSync(raw)));
  writeFileSync(open, pngChunks(64, 64, deflateSync(raw, { finishFlush: constants.Z_SYNC_FLUSH })));
  assert.deepEqual(await readFirstFrame(open), await readFirstFrame(file));
});

test('every kind of cut picture in a folder is named', async () => {
  const whole = pngChunks(512, 512, deflateSync(noisyRgbaScanlines(512, 512)));
  const flat = validPng(512, 512);
  const cuts = { 'start-only': whole.subarray(0, 400), half: whole.subarray(0, whole.length >> 1), 'end-gone': whole.subarray(0, -20), flat: flat.subarray(0, flat.length >> 1) };
  for (const [name, bytes] of Object.entries(cuts)) {
    for (const bad of ['01.png', '02.png']) {
      const dir = join(OUT, `cut-frames-${name}-${bad.slice(0, 2)}`);
      mkdirSync(dir, { recursive: true });
      for (const frame of ['01.png', '02.png', '03.png']) writeFileSync(join(dir, frame), frame === bad ? bytes : flat);
      const run = async (): Promise<void> => {
        const source = await openSource(dir, { display: 'native' });
        for await (const _ of source.frames);
      };
      await assert.rejects(run(), new RegExp(bad.replace('.', '\\.')), `${name} ${bad}`);
    }
  }
});

test('a PNG with more data than its picture needs is never said to end early', async () => {
  const row = 1 + 64 * 4;
  const raw = noisyRgbaScanlines(64, 65);
  const exact = deflateSync(raw.subarray(0, 64 * row));
  const streams = { 'extra-row': deflateSync(raw), 'extra-byte': deflateSync(raw.subarray(0, 64 * row + 1)), 'bytes-after-the-end': cat(exact, Uint8Array.of(1, 2, 3, 4)) };
  for (const [name, stream] of Object.entries(streams)) {
    const file = join(OUT, `${name}.png`);
    writeFileSync(file, pngChunks(64, 64, stream));
    try {
      await readFirstFrame(file);
    } catch (e) {
      // pngjs 7 itself stops at some of these files, as in every earlier version. Only the reason must not be false.
      assert.doesNotMatch(String(e), /ends before|is damaged/, name);
    }
  }
});

test('a PNG without its zlib checksum is read pixel for pixel', async () => {
  const raw = noisyRgbaScanlines(64, 64);
  const whole = deflateSync(raw);
  const file = join(OUT, 'whole.png');
  const bare = join(OUT, 'no-checksum.png');
  writeFileSync(file, pngChunks(64, 64, whole));
  writeFileSync(bare, pngChunks(64, 64, whole.subarray(0, whole.length - 4)));
  assert.deepEqual(await readFirstFrame(bare), await readFirstFrame(file));
});

test('a PNG cut inside the IHDR checksum is measured before decoding', () => {
  const file = join(OUT, 'cut-ihdr-crc.png');
  writeFileSync(file, pngChunks(16384, 8192, null).subarray(0, 32));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /stated as 16384 x 8192/);
  assert.match(report.error, /data is too short/);
});

test('an overlong IHDR cannot hide missing PNG image data', () => {
  const ihdr = cat(u32(16384), u32(8192), Uint8Array.of(8, 6, 0, 0, 0), Uint8Array.of(0));
  const file = join(OUT, 'overlong-ihdr.png');
  writeFileSync(file, cat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr),
    chunk('IEND', new Uint8Array(0)),
  ));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /stated as 16384 x 8192/);
  assert.match(report.error, /data is too short/);
});

test('a broken PNG chunk length is an ordinary damaged file, not a short-data proof', () => {
  const broken = Buffer.from(validPng(32, 16));
  broken.writeUInt32BE(0x7fffffff, 33);
  const file = join(OUT, 'broken-chunk-length.png');
  writeFileSync(file, broken);
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.doesNotMatch(report.error, /data is too short/);
});

test('a GIF logical screen over the pixel limit is not screened and says the size and limit', () => {
  const file = join(OUT, 'over-limit.gif');
  writeFileSync(file, largeLogicalScreenGif(34564, 3329));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /34564 x 3329 pixels/);
  assert.match(report.error, /33,554,432 pixel limit/);
});

test('a GIF at the pixel limit still decodes', () => {
  const gif = decodeGif(largeLogicalScreenGif(8192, 4096));
  assert.equal(gif.width, 8192);
  assert.equal(gif.height, 4096);
  assert.equal(gif.frames.length, 1);
});

test('an 8K GIF that 0.9.0 screened is still screened with the same result', () => {
  const file = join(OUT, '8k.gif');
  writeFileSync(file, largeLogicalScreenGif(7680, 4320));
  const r = runCli([file, '--json'], {}, 30000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.kind, 'gif');
  assert.equal(report.media.width, 7680);
  assert.equal(report.media.height, 4320);
  assert.equal(report.wcag231, 'pass');
});
