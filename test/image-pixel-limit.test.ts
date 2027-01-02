import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { OUT, runCli } from './helpers.ts';
import { decodeGif } from '../src/core/index.ts';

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
function pngChunks(width: number, height: number, idat: Uint8Array | null): Uint8Array {
  const ihdr = cat(u32(width), u32(height), Uint8Array.of(8, 6, 0, 0, 0));
  return cat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr),
    ...(idat ? [chunk('IDAT', idat)] : []),
    chunk('IEND', new Uint8Array(0)),
  );
}
function validZeroPng(width: number, height: number): Uint8Array {
  const raw = Buffer.alloc(height * (1 + width * 4));
  return pngChunks(width, height, deflateSync(raw, { level: 9 }));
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

test('a PNG over the pixel limit is not screened and says the size and limit', () => {
  const file = join(OUT, 'over-limit.png');
  writeFileSync(file, pngChunks(16384, 8192, null));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /16384 x 8192 pixels/);
  assert.match(report.error, /16,777,216 pixel limit/);
});

test('a GIF logical screen over the pixel limit is not screened and says the size and limit', () => {
  const file = join(OUT, 'over-limit.gif');
  writeFileSync(file, largeLogicalScreenGif(34564, 3329));
  const r = runCli([file, '--json'], {}, 10000);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/not-screened@1');
  assert.match(report.error, /34564 x 3329 pixels/);
  assert.match(report.error, /16,777,216 pixel limit/);
});

test('a valid large PNG under the pixel limit is still screened', () => {
  const file = join(OUT, 'large-camera-size.png');
  writeFileSync(file, validZeroPng(4000, 3000));
  const r = runCli([file, '--json'], {}, 30000);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'stillfield/report@1');
  assert.equal(report.media.kind, 'images');
  assert.equal(report.media.width, 4000);
  assert.equal(report.media.height, 3000);
  assert.equal(report.wcag231, 'pass');
});

test('a GIF at the pixel limit still decodes', () => {
  const gif = decodeGif(largeLogicalScreenGif(4096, 4096));
  assert.equal(gif.width, 4096);
  assert.equal(gif.height, 4096);
  assert.equal(gif.frames.length, 1);
});
