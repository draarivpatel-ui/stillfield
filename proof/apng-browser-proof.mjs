// Proof-only browser measurement and pixel comparison for APNG. Not part of the package test suite.
import { chromium, firefox, webkit } from 'playwright-core';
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
function clockApng(delayMs, plays = 0, frames = LEVELS) {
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
    c.writeUInt16BE(delayMs, 20); c.writeUInt16BE(1000, 22);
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
async function measureTiming(kind, delayMs, plays, seconds) {
  const page = await kind.newPage({ viewport: { width: 32, height: 32 } });
  try {
    const src = 'data:image/png;base64,' + clockApng(delayMs, plays).toString('base64');
    await page.setContent(`<body style="margin:0"><img id=im src="${src}" width=16 height=16><canvas id=c width=16 height=16></canvas></body>`);
    await page.waitForFunction(() => document.getElementById('im').complete);
    const raw = await page.evaluate(async (seconds) => {
      const img = document.getElementById('im');
      const canvas = document.getElementById('c');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const out = [];
      const start = performance.now();
      await new Promise((resolve) => {
        const sample = (t) => {
          ctx.clearRect(0, 0, 16, 16);
          ctx.drawImage(img, 0, 0, 16, 16);
          out.push([t - start, ctx.getImageData(8, 8, 1, 1).data[0]]);
          if (t - start < seconds * 1000) requestAnimationFrame(sample); else resolve();
        };
        requestAnimationFrame(sample);
      });
      return out;
    }, seconds);
    return analyse(raw);
  } finally {
    await page.close();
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

async function browserPixels(kind, bytes, frames) {
  const page = await kind.newPage({ viewport: { width: 32, height: 32 } });
  try {
    const src = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
    await page.setContent(`<body style="margin:0;background:white"><img id=im src="${src}" width=8 height=8><canvas id=c width=8 height=8></canvas></body>`);
    await page.waitForFunction(() => document.getElementById('im').complete);
    return await page.evaluate(async (frames) => {
      const img = document.getElementById('im');
      const canvas = document.getElementById('c');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (img.decode) await img.decode().catch(() => undefined);
      const start = performance.now();
      const out = [];
      for (let i = 0; i < frames; i++) {
        const target = i * 1000 + 500;
        while (performance.now() - start < target) await new Promise((r) => setTimeout(r, 20));
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, 8, 8);
        ctx.drawImage(img, 0, 0, 8, 8);
        out.push([...ctx.getImageData(0, 0, 8, 8).data]);
      }
      return out;
    }, frames);
  } finally {
    await page.close();
  }
}

async function pixelProof(kind) {
  const out = {};
  for (const [name, bytes] of Object.entries(pixelCases())) {
    const decoded = await decodeApng(new Uint8Array(bytes));
    const seen = await browserPixels(kind, bytes, decoded.frames.length);
    let mismatches = 0;
    let maxDiff = 0;
    for (let i = 0; i < decoded.frames.length; i++) {
      for (let p = 0; p < decoded.frames[i].length; p++) {
        const d = Math.abs((seen[i]?.[p] ?? -1) - decoded.frames[i][p]);
        if (d) mismatches++;
        maxDiff = Math.max(maxDiff, d);
      }
    }
    out[name] = { frames: decoded.frames.length, mismatches, maxDiff };
  }
  return out;
}

async function writerProof() {
  const out = {};
  if (existsSync('proof-files/ffmpeg.png')) {
    const bytes = new Uint8Array(readFileSync('proof-files/ffmpeg.png'));
    const decoded = await decodeApng(bytes);
    let ffmpeg = { frames: decoded.frames.length, first: [...decoded.frames[0].slice(0, 4)], second: [...decoded.frames[1].slice(0, 4)] };
    try {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', 'proof-files/ffmpeg.png', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 64 << 20 });
      const size = decoded.width * decoded.height * 4;
      const count = Math.floor(raw.length / size);
      let mismatches = 0;
      for (let i = 0; i < Math.min(count, decoded.frames.length); i++) {
        for (let p = 0; p < size; p++) if (raw[i * size + p] !== decoded.frames[i][p]) mismatches++;
      }
      ffmpeg = { ...ffmpeg, ffmpegDecodedFrames: count, mismatches };
    } catch (e) {
      ffmpeg.error = e instanceof Error ? e.message : String(e);
    }
    out.ffmpeg = ffmpeg;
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

const browsers = { chromium, firefox, webkit };
const result = { writers: await writerProof(), browsers: {} };
for (const [name, launcher] of Object.entries(browsers)) {
  const b = await launcher.launch({ headless: true });
  try {
    result.browsers[name] = { version: b.version(), timing: {}, plays: {}, pixels: await pixelProof(b) };
    for (const delay of [0, 1, 5, 10, 20, 100]) {
      result.browsers[name].timing[`delay${delay}`] = await measureTiming(b, delay, 0, 4);
      console.error(`${name} delay ${delay}: ${result.browsers[name].timing[`delay${delay}`].fps} fps`);
    }
    for (const plays of [1, 2, 0]) {
      result.browsers[name].plays[`plays${plays}`] = await measureTiming(b, 20, plays, plays ? 5.5 : 4);
      console.error(`${name} plays ${plays}: still ${result.browsers[name].plays[`plays${plays}`].stillAfter}`);
    }
  } catch (e) {
    result.browsers[name].error = e instanceof Error ? e.message : String(e);
    console.error(`${name}: ${result.browsers[name].error}`);
  } finally {
    await b.close().catch(() => undefined);
  }
}
console.log(JSON.stringify(result, null, 2));
