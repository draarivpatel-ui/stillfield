// Proof-only browser measurement and pixel comparison for APNG. Not part of the package test suite.
import { chromium, firefox, webkit } from 'playwright-core';
import { PNG } from 'pngjs';
import { decodeApng } from '../src/core/apng.ts';
import { makeApngRgba, solid } from '../test/apng-media.ts';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const LEVELS = 100;
const W = 16;
const H = 16;
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  t.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
  return out;
}
const level = (i) => Math.round((i * 255) / (LEVELS - 1));
function imageData(i) {
  const v = level(i);
  const row = Buffer.alloc(1 + W * 4);
  for (let x = 0; x < W; x++) {
    const p = 1 + x * 4;
    row[p] = row[p + 1] = row[p + 2] = v;
    row[p + 3] = 255;
  }
  return zlib.deflateSync(Buffer.concat(Array.from({ length: H }, () => row)), { level: 9 });
}
function clockApng(delayNum, plays = 0, frames = LEVELS, delayDen = 1000) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  parts.push(chunk('IHDR', ihdr));
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frames, 0); actl.writeUInt32BE(plays, 4);
  parts.push(chunk('acTL', actl));
  let seq = 0;
  const ctl = () => {
    const c = Buffer.alloc(26);
    c.writeUInt32BE(seq++, 0); c.writeUInt32BE(W, 4); c.writeUInt32BE(H, 8);
    c.writeUInt16BE(delayNum, 20); c.writeUInt16BE(delayDen, 22);
    return chunk('fcTL', c);
  };
  parts.push(ctl(), chunk('IDAT', imageData(0)));
  for (let i = 1; i < frames; i++) {
    parts.push(ctl());
    const compressed = imageData(i);
    const fd = Buffer.alloc(4 + compressed.length);
    fd.writeUInt32BE(seq++, 0);
    compressed.copy(fd, 4);
    parts.push(chunk('fdAT', fd));
  }
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
function nearest(v) {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < LEVELS; i++) {
    const d = Math.abs(v - level(i));
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}
function analyse(raw) {
  const samples = raw.map(([t, v]) => [t, nearest(v)]);
  let advance = 0;
  let ms = 0;
  let noise = 0;
  let lastChange = null;
  let lastIndex = samples[0]?.[1];
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i][0] - samples[i - 1][0];
    const forward = (samples[i][1] - samples[i - 1][1] + LEVELS) % LEVELS;
    if (forward <= LEVELS / 2) { advance += forward; ms += dt; } else noise++;
    if (samples[i][1] !== lastIndex) { lastChange = samples[i][0]; lastIndex = samples[i][1]; }
  }
  const end = samples.at(-1)?.[0] ?? 0;
  return {
    fps: +(ms ? advance / (ms / 1000) : 0).toFixed(2),
    advance,
    ms: Math.round(ms),
    noise,
    stillAfter: lastChange === null ? null : +((end - lastChange) / 1000).toFixed(2),
    lastIndex,
    samples: samples.length,
  };
}
async function measureTiming(kind, delayNum, plays, seconds, delayDen = 1000) {
  const page = await kind.newPage({ viewport: { width: 32, height: 32 } });
  try {
    const src = 'data:image/png;base64,' + clockApng(delayNum, plays, LEVELS, delayDen).toString('base64');
    await page.setContent(`<body style="margin:0"><img id=im src="${src}" width=16 height=16></body>`);
    await page.waitForFunction(() => document.getElementById('im').complete);
    await page.waitForTimeout(200);
    const samples = [];
    const start = Date.now();
    while (Date.now() - start < seconds * 1000) {
      const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 16, height: 16 } }));
      samples.push([Date.now() - start, png.data[(8 * 16 + 8) * 4]]);
    }
    return analyse(samples);
  } finally {
    await page.close();
  }
}

function insertAfterIhdr(apng, type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const part = Buffer.alloc(12 + data.length);
  part.writeUInt32BE(data.length, 0);
  body.copy(part, 4);
  part.writeUInt32BE(crc32(body), 8 + data.length);
  return Buffer.concat([apng.subarray(0, 33), part, apng.subarray(33)]);
}

function greyApng() {
  return makeApngRgba(16, 16, [{ width: 16, height: 16, data: solid(16, 16, [128, 128, 128, 255]), delayNum: 100 }]);
}

function withGamma(value) {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(value, 0);
  return insertAfterIhdr(greyApng(), 'gAMA', data);
}

function withCicp(bytes) {
  return insertAfterIhdr(greyApng(), 'cICP', Buffer.from(bytes));
}

async function browserPixel(kind, bytes) {
  const page = await kind.newPage({ viewport: { width: 16, height: 16 } });
  try {
    const src = `data:image/png;base64,${bytes.toString('base64')}`;
    await page.setContent(`<body style="margin:0;background:white"><img id=im src="${src}" width=16 height=16></body>`);
    await page.waitForFunction(() => document.getElementById('im').complete);
    await page.waitForTimeout(150);
    let pixel = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 16, height: 16 } }));
      const at = (8 * png.width + 8) * 4;
      pixel = [...png.data.slice(at, at + 4)];
      // The first headless screenshot can precede the first image paint and show only the white page. Retry rather
      // than recording that startup artifact as colour management evidence.
      if (pixel.slice(0, 3).some((v) => v !== 255)) return pixel;
      await page.waitForTimeout(50);
    }
    return pixel;
  } finally {
    await page.close().catch(() => {});
  }
}

function frameSpec(color, extra = {}) {
  return { width: 8, height: 8, delayNum: 1000, data: solid(8, 8, color), ...extra };
}
function partSpec(width, height, color, extra = {}) {
  return { width, height, delayNum: 1000, data: solid(width, height, color), ...extra };
}
function pixelCases() {
  const blue = [0, 0, 255, 255];
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const clear = [0, 0, 0, 0];
  return {
    opaque: makeApngRgba(8, 8, [frameSpec(blue), frameSpec(green)]),
    blendOver: makeApngRgba(8, 8, [frameSpec(blue), frameSpec([255, 0, 0, 128], { blendOp: 1 })]),
    blendSourceTransparent: makeApngRgba(8, 8, [frameSpec(blue), partSpec(4, 4, clear, { blendOp: 0 })]),
    disposeBackground: makeApngRgba(8, 8, [
      frameSpec(blue),
      partSpec(4, 4, red, { x: 2, y: 2, disposeOp: 1 }),
      partSpec(2, 2, green, { x: 6, y: 6 }),
    ]),
    disposePrevious: makeApngRgba(8, 8, [
      frameSpec(blue),
      partSpec(4, 4, red, { x: 2, y: 2, disposeOp: 2 }),
      partSpec(2, 2, green, { x: 6, y: 6 }),
    ]),
  };
}

/** Hand-computed white-background truth for the small composition cases. Nothing here calls or copies the decoder. */
function expectedPixelFrames() {
  const blue = [0, 0, 255, 255];
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const white = [255, 255, 255, 255];
  const blended = [128, 0, 127, 255];
  const solidFrame = (color) => {
    const out = new Uint8Array(8 * 8 * 4);
    for (let p = 0; p < out.length; p += 4) out.set(color, p);
    return out;
  };
  const withRect = (base, x0, y0, w, h, color) => {
    const out = base.slice();
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) out.set(color, (y * 8 + x) * 4);
    return out;
  };
  const blueFrame = solidFrame(blue);
  const redPatch = withRect(blueFrame, 2, 2, 4, 4, red);
  const clearedPatch = withRect(withRect(blueFrame, 2, 2, 4, 4, white), 6, 6, 2, 2, green);
  const restoredPatch = withRect(blueFrame, 6, 6, 2, 2, green);
  const transparentSource = withRect(blueFrame, 0, 0, 4, 4, white);
  return {
    opaque: [blueFrame, solidFrame(green)],
    blendOver: [blueFrame, solidFrame(blended)],
    blendSourceTransparent: [blueFrame, transparentSource],
    disposeBackground: [blueFrame, redPatch, clearedPatch],
    disposePrevious: [blueFrame, redPatch, restoredPatch],
  };
}

async function browserPixels(kind, bytes, frames) {
  const page = await kind.newPage({ viewport: { width: 32, height: 32 } });
  try {
    const src = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
    await page.setContent(`<body style="margin:0;background:white"><img id=im src="${src}" width=8 height=8></body>`);
    await page.waitForFunction(() => document.getElementById('im').complete);
    await page.waitForTimeout(150);
    const start = Date.now();
    const out = [];
    for (let i = 0; i < frames; i++) {
      const target = i * 1000 + 500;
      while (Date.now() - start < target) await page.waitForTimeout(20);
      const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 } }));
      out.push([...png.data]);
    }
    return out;
  } finally {
    await page.close();
  }
}

async function pixelProof(kind) {
  const out = {};
  const truth = expectedPixelFrames();
  for (const [name, bytes] of Object.entries(pixelCases())) {
    const expectedFrames = truth[name];
    const decoded = await decodeApng(new Uint8Array(bytes));
    if (decoded.frames.length !== expectedFrames.length) throw new Error(`${name}: Stillfield decoded ${decoded.frames.length} frames, expected ${expectedFrames.length}`);
    let decoderMismatches = 0;
    let decoderFirstDiff = null;
    for (let i = 0; i < expectedFrames.length; i++) {
      for (let p = 0; p < expectedFrames[i].length; p++) {
        const d = Math.abs(decoded.frames[i][p] - expectedFrames[i][p]);
        if (d) {
          decoderMismatches++;
          decoderFirstDiff ??= { frame: i, byte: p, stillfield: decoded.frames[i][p], expected: expectedFrames[i][p] };
        }
      }
    }
    const seen = await browserPixels(kind, bytes, expectedFrames.length);
    let best = null;
    for (let offset = 0; offset < expectedFrames.length; offset++) {
      let mismatches = 0;
      let maxDiff = 0;
      let firstDiff = null;
      const perFrame = [];
      const browserFirst = [];
      const proofFirst = [];
      for (let i = 0; i < expectedFrames.length; i++) {
        const expected = expectedFrames[(i + offset) % expectedFrames.length];
        let frameMismatches = 0;
        browserFirst.push([...(seen[i] ?? []).slice(0, 4)]);
        proofFirst.push([...expected.slice(0, 4)]);
        for (let p = 0; p < expected.length; p++) {
          const d = Math.abs((seen[i]?.[p] ?? -1) - expected[p]);
          if (d) {
            mismatches++;
            frameMismatches++;
            firstDiff ??= { frame: i, byte: p, browser: seen[i]?.[p], expected: expected[p] };
          }
          maxDiff = Math.max(maxDiff, d);
        }
        perFrame.push(frameMismatches);
      }
      const result = { frames: expectedFrames.length, mismatches, maxDiff, perFrame, firstDiff, browserFirst, proofFirst, phaseOffset: offset, decoderMismatches, decoderFirstDiff };
      if (!best || mismatches < best.mismatches) best = result;
    }
    out[name] = best;
  }
  return out;
}

function readUInt(bytes, p) {
  return ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
}

function apngStructure(bytes) {
  const info = { bitDepth: bytes[24], colorType: bytes[25], interlace: bytes[28], frames: [], firstFctlBeforeIdat: false, idat: 0, fdat: 0 };
  let p = 8;
  let seenIdat = false;
  while (p + 12 <= bytes.length) {
    const len = readUInt(bytes, p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const d = p + 8;
    if (type === 'fcTL') {
      if (!seenIdat && !info.frames.length) info.firstFctlBeforeIdat = true;
      info.frames.push({
        seq: readUInt(bytes, d), width: readUInt(bytes, d + 4), height: readUInt(bytes, d + 8),
        x: readUInt(bytes, d + 12), y: readUInt(bytes, d + 16), delayNum: (bytes[d + 20] << 8) | bytes[d + 21],
        delayDen: (bytes[d + 22] << 8) | bytes[d + 23], dispose: bytes[d + 24], blend: bytes[d + 25],
      });
    } else if (type === 'IDAT') {
      seenIdat = true;
      info.idat++;
    } else if (type === 'fdAT') {
      info.fdat++;
    }
    p += 12 + len;
  }
  return info;
}

async function writerProof() {
  const out = {};
  async function compareFfmpegFile(file, background) {
    const bytes = new Uint8Array(readFileSync(file));
    const decoded = await decodeApng(bytes, { background });
    const out = { frames: decoded.frames.length, first: [...decoded.frames[0].slice(0, 4)], second: [...decoded.frames[1].slice(0, 4)], structure: apngStructure(bytes) };
    try {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 64 << 20 });
      const size = decoded.width * decoded.height * 4;
      const count = Math.floor(raw.length / size);
      let mismatches = 0;
      const perFrame = [];
      const ffmpegFirstPixels = [];
      let firstDiff = null;
      for (let i = 0; i < Math.min(count, decoded.frames.length); i++) {
        let frameMismatches = 0;
        ffmpegFirstPixels.push([...raw.slice(i * size, i * size + 4)]);
        for (let p = 0; p < size; p++) {
          if (raw[i * size + p] !== decoded.frames[i][p]) {
            mismatches++;
            frameMismatches++;
            firstDiff ??= { frame: i, byte: p % size, ffmpeg: raw[i * size + p], ours: decoded.frames[i][p] };
          }
        }
        perFrame.push(frameMismatches);
      }
      return { ...out, ffmpegDecodedFrames: count, rawBytes: raw.length, mismatches, perFrame, ffmpegFirstPixels, firstDiff };
    } catch (e) {
      return { ...out, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (existsSync('proof-files/ffmpeg.png')) {
    out.ffmpeg = await compareFfmpegFile('proof-files/ffmpeg.png');
    out.ffmpegBlackBackground = await compareFfmpegFile('proof-files/ffmpeg.png', [0, 0, 0]);
  }
  if (existsSync('proof-files/ffmpeg-noise.png')) {
    out.ffmpegNoise = await compareFfmpegFile('proof-files/ffmpeg-noise.png');
  }
  if (existsSync('proof-files/pillow.png')) {
    const bytes = new Uint8Array(readFileSync('proof-files/pillow.png'));
    const decoded = await decodeApng(bytes);
    out.pillow = {
      frames: decoded.frames.length,
      delays: decoded.delays,
      first: [...decoded.frames[0].slice(0, 4)],
      second: [...decoded.frames[1].slice(0, 4)],
      third: [...decoded.frames[2].slice(0, 4)],
    };
  }
  return out;
}


function rewriteChunk(bytes, wanted, n, change) {
  let p = 8;
  let seen = 0;
  while (p + 8 <= bytes.length) {
    const len = readUInt(bytes, p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === wanted && seen++ === n) {
      const data = Buffer.from(bytes.slice(p + 8, p + 8 + len));
      const replacement = chunk(type, Buffer.from(change(data) ?? data));
      return Buffer.concat([Buffer.from(bytes.slice(0, p)), replacement, Buffer.from(bytes.slice(p + 12 + len))]);
    }
    p += 12 + len;
  }
  throw new Error(`chunk ${wanted} not found`);
}

function insertAfterFirstIdat(bytes, type, data) {
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = readUInt(bytes, p);
    const t = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const end = p + 12 + len;
    if (t === 'IDAT') return Buffer.concat([Buffer.from(bytes.slice(0, end)), chunk(type, data), Buffer.from(bytes.slice(end))]);
    p = end;
  }
  throw new Error('IDAT not found');
}

function corruptChunkData(bytes, wanted, fixCrc, dataOffset = 0) {
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = readUInt(bytes, p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === wanted && len) {
      const out = Buffer.from(bytes);
      out[p + 8 + dataOffset] ^= 1;
      if (!fixCrc) return out;
      const data = Buffer.from(out.slice(p + 8, p + 8 + len));
      const replacement = chunk(type, data);
      return Buffer.concat([out.slice(0, p), replacement, out.slice(p + 12 + len)]);
    }
    p += 12 + len;
  }
  throw new Error(`${wanted} not found`);
}

function lenientCases() {
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const good = Buffer.from(makeApngRgba(8, 8, [
    { width: 8, height: 8, delayNum: 400, data: solid(8, 8, red) },
    { width: 8, height: 8, delayNum: 400, data: solid(8, 8, green) },
  ]));
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(45455, 0);
  const withGamma = Buffer.from(insertAfterIhdr(good, 'gAMA', gamma));
  const badAncillaryCrc = Buffer.from(withGamma);
  badAncillaryCrc[33 + 8] ^= 1;
  const declaresOne = rewriteChunk(good, 'acTL', 0, (data) => { data.writeUInt32BE(1, 0); return data; });
  const declaresThree = rewriteChunk(good, 'acTL', 0, (data) => { data.writeUInt32BE(3, 0); return data; });
  return {
    valid: good,
    badAncillaryCrc,
    unknownAncillary: Buffer.from(insertAfterIhdr(good, 'prVw', Buffer.from([1, 2, 3, 4]))),
    trailingAfterIend: Buffer.concat([good, Buffer.from('after-end')]),
    textAfterIdat: Buffer.from(insertAfterFirstIdat(good, 'tEXt', Buffer.from('note\0yes'))),
    declaredTooLow: declaresOne,
    declaredTooHigh: declaresThree,
    missingIend: good.subarray(0, good.length - 12),
    brokenFrameData: corruptChunkData(good, 'fdAT', true, 4),
    badFrameDataCrc: corruptChunkData(good, 'fdAT', false, 4),
    badActlCrc: corruptChunkData(good, 'acTL', false),
  };
}

async function browserAnimationBehaviour(kind, bytes) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const page = await kind.newPage({ viewport: { width: 16, height: 16 } });
    try {
      const src = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
      await page.setContent(`<body style="margin:0;background:white"><img id=im src="${src}" width=8 height=8></body>`);
      await page.waitForFunction(() => document.getElementById('im').complete);
      await page.waitForTimeout(120);
      const values = [];
      const start = Date.now();
      while (Date.now() - start < 1350) {
        const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 } }));
        values.push([...png.data.slice(0, 3)].join(','));
        await page.waitForTimeout(70);
      }
      let changes = 0;
      for (let i = 1; i < values.length; i++) if (values[i] !== values[i - 1]) changes++;
      return { changes, colours: [...new Set(values)].slice(0, 5), samples: values.length };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      await page.close().catch(() => {});
    }
  }
  throw lastError;
}

async function leniencyProof(kind) {
  const out = {};
  for (const [name, bytes] of Object.entries(lenientCases())) {
    out[name] = await browserAnimationBehaviour(kind, bytes).catch((error) => ({ error: String(error?.message || error) }));
  }
  return out;
}

const browsers = { chromium, firefox, webkit };
const result = { writers: await writerProof(), browsers: {} };
for (const [name, launcher] of Object.entries(browsers)) {
  const b = await launcher.launch({ headless: true });
  try {
    result.browsers[name] = { version: b.version(), timing: {}, plays: {}, pixels: {} };
    await browserPixel(b, greyApng()); // warm the image pipeline; the first headless screenshot can precede paint
    result.browsers[name].colourManagement = {
      rawGrey: [128, 128, 128, 255],
      plain: await browserPixel(b, greyApng()),
      gamma050000: await browserPixel(b, withGamma(50000)),
      gamma100000: await browserPixel(b, withGamma(100000)),
      cicpBt2100Pq: await browserPixel(b, withCicp([9, 16, 0, 1])),
      cicpDisplayP3: await browserPixel(b, withCicp([12, 13, 0, 1])),
    };
    console.error(`${name} colour management: ${JSON.stringify(result.browsers[name].colourManagement)}`);
    result.browsers[name].leniency = await leniencyProof(b);
    console.error(`${name} leniency measured`);
    result.browsers[name].pixels = await pixelProof(b);
    for (const delay of [0, 1, 5, 10, 20, 100]) {
      result.browsers[name].timing[`delay${delay}`] = await measureTiming(b, delay, 0, 4);
      console.error(`${name} delay ${delay}: ${result.browsers[name].timing[`delay${delay}`].fps} fps`);
    }
    for (const plays of [1, 2, 0]) {
      result.browsers[name].plays[`plays${plays}`] = await measureTiming(b, 20, plays, plays ? 5.5 : 4);
      console.error(`${name} plays ${plays}: still ${result.browsers[name].plays[`plays${plays}`].stillAfter}`);
    }
    result.browsers[name].timing['delay1/6'] = await measureTiming(b, 1, 0, 5, 6);
    console.error(`${name} delay 1/6: ${result.browsers[name].timing['delay1/6'].fps} fps`);
    result.browsers[name].timing['delay20den0'] = await measureTiming(b, 20, 0, 4, 0);
    console.error(`${name} delay 20 denominator 0: ${result.browsers[name].timing['delay20den0'].fps} fps`);
    result.browsers[name].timing['delay109/10000'] = await measureTiming(b, 109, 0, 4, 10000);
    console.error(`${name} delay 109/10000: ${result.browsers[name].timing['delay109/10000'].fps} fps`);
  } catch (e) {
    result.browsers[name].error = e instanceof Error ? e.message : String(e);
    console.error(`${name}: ${result.browsers[name].error}`);
  } finally {
    await b.close().catch(() => undefined);
  }
}
console.log(JSON.stringify(result, null, 2));
