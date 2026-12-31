// Helpers for the fragmented MP4 tests in web-frag.test.ts and web-tfdt.test.ts: build numbered
// clips with chosen fragment flags, cut and patch fragment boxes, and say what ffprobe, the
// frame-time reader and the browser each make of a file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { openAsBlob, readFileSync } from 'node:fs';
import { writeNumberedClip } from './vfr-media.ts';
import { detectFrameRate } from '../web/src/framerate.ts';
import { base, browser } from './web-page.ts';

/** A numbered clip (each picture carries its own number) with chosen encoder and fragment flags. */
export function numberedClip(file: string, frames: number, fps: 30 | 60, opts: { bf: number; g: number; movflags?: string }): string {
  const clock = 30000;
  const pts = fps === 30 ? 'N*1000' : 'N*500';
  const output = [
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', String(opts.bf), '-g', String(opts.g), '-x264-params', 'scenecut=0',
    '-pix_fmt', 'yuv420p', '-video_track_timescale', String(clock),
  ];
  if (opts.movflags) output.push('-movflags', opts.movflags);
  return writeNumberedClip(file, frames, pts, clock, output);
}

/** How many video packets ffprobe finds in a file. */
export function packetCount(file: string): number {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').filter((l) => l && !isNaN(Number(l))).length;
}

/** What the frame-time reader returns for a file. */
export interface ReaderTimes {
  fps: number;
  maxFps: number;
  frames: { first: number; last: number; shown: number; total: number; from: number; to: number } | null;
}

/** What the frame-time reader returns for a file: the rate, and the first and last frame time. */
export async function readerTimes(file: string): Promise<ReaderTimes | null> {
  const rate = await detectFrameRate(await openAsBlob(file));
  if (!rate) return null;
  const f = rate.frames;
  return {
    fps: rate.fps,
    maxFps: rate.maxFps,
    frames: f ? { first: f.at[f.from], last: f.at[f.to - 1], shown: f.to - f.from, total: f.at.length, from: f.from, to: f.to } : null,
  };
}

interface TopBox {
  type: string;
  start: number; // box start, header included
  end: number;
}

/** The top level boxes of an MP4 file, with their byte ranges. */
export function topBoxes(b: Buffer): TopBox[] {
  const out: TopBox[] = [];
  let p = 0;
  while (p + 8 <= b.length) {
    let size = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    let head = 8;
    if (size === 1) {
      size = Number(b.readBigUInt64BE(p + 8));
      head = 16;
    } else if (size === 0) size = b.length - p;
    if (size < head || p + size > b.length) break;
    out.push({ type, start: p, end: p + size });
    p += size;
  }
  return out;
}

/** The file without its first n fragment groups; a group is the boxes after the moov up to each mdat. */
export function dropFirstFragments(b: Buffer, n: number): Buffer {
  const boxes = topBoxes(b);
  const moov = boxes.findIndex((x) => x.type === 'moov');
  assert.ok(moov >= 0, 'no moov box');
  const groups: Buffer[] = [];
  let cur: Buffer[] = [];
  for (const box of boxes.slice(moov + 1)) {
    cur.push(b.subarray(box.start, box.end));
    if (box.type === 'mdat') {
      groups.push(Buffer.concat(cur));
      cur = [];
    }
  }
  if (cur.length) groups.push(Buffer.concat(cur));
  assert.ok(groups.length > n, `only ${groups.length} fragment groups, cannot drop ${n}`);
  return Buffer.concat([b.subarray(0, boxes[moov].end), ...groups.slice(n)]);
}

/** The file with the last fragment's default sample duration patched to zero, as ffmpeg 7.1 writes it. */
export function zeroFinalFragmentDuration(b: Buffer): Buffer {
  const out = Buffer.from(b);
  const moofs = topBoxes(out).filter((x) => x.type === 'moof');
  assert.ok(moofs.length, 'no moof box');
  const moof = moofs[moofs.length - 1];
  let patched = 0;
  let p = moof.start + 8;
  while (p + 8 <= moof.end) {
    const size = out.readUInt32BE(p);
    const type = out.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > moof.end) break;
    if (type === 'traf') {
      let q = p + 8;
      while (q + 8 <= p + size) {
        const s2 = out.readUInt32BE(q);
        const t2 = out.toString('latin1', q + 4, q + 8);
        if (s2 < 8 || q + s2 > p + size) break;
        if (t2 === 'tfhd') {
          const flags = (out[q + 9] << 16) | (out[q + 10] << 8) | out[q + 11];
          let r = q + 16;
          if (flags & 0x000001) r += 8;
          if (flags & 0x000002) r += 4;
          if (flags & 0x000008) {
            assert.ok(r + 4 <= q + s2, 'short tfhd default duration');
            out.writeUInt32BE(0, r);
            patched++;
          }
        }
        q += s2;
      }
    }
    p += size;
  }
  assert.ok(patched > 0, 'no tfhd default duration found to patch');
  return out;
}

/** The file with every tfdt value shifted by `seconds` on the track's own clock. */
export function shiftTfdt(b: Buffer, seconds: number): Buffer {
  const out = Buffer.from(b);
  const boxes = topBoxes(out);
  const moov = boxes.find((x) => x.type === 'moov');
  assert.ok(moov, 'no moov box');
  const mdhd = out.indexOf('mdhd', moov.start + 8, 'latin1');
  assert.ok(mdhd >= 0 && mdhd < moov.end, 'no mdhd box');
  const version = out[mdhd + 4];
  const timescale = out.readUInt32BE(mdhd + 4 + (version === 1 ? 20 : 12));
  const add = BigInt(Math.round(seconds * timescale));
  let patched = 0;
  for (const box of boxes) {
    if (box.type !== 'moof') continue;
    let p = box.start + 8;
    while (p + 8 <= box.end) {
      const size = out.readUInt32BE(p);
      const type = out.toString('latin1', p + 4, p + 8);
      if (size < 8 || p + size > box.end) break;
      if (type === 'traf') {
        let q = p + 8;
        while (q + 8 <= p + size) {
          const s2 = out.readUInt32BE(q);
          const t2 = out.toString('latin1', q + 4, q + 8);
          if (s2 < 8 || q + s2 > p + size) break;
          if (t2 === 'tfdt') {
            const v = out[q + 8];
            if (v === 0) {
              out.writeUInt32BE((out.readUInt32BE(q + 12) + Number(add)) >>> 0, q + 12);
              patched++;
            } else if (v === 1) {
              out.writeBigUInt64BE(out.readBigUInt64BE(q + 12) + add, q + 12);
              patched++;
            }
          }
          q += s2;
        }
      }
      p += size;
    }
  }
  assert.ok(patched > 0, 'no tfdt box found to patch');
  return out;
}

/** Runs the page on a numbered file and reads the picture numbers and times that reach the worker. */
export async function readNumbers(
  file: string,
  timeout = 120000,
): Promise<{ numbers: number[]; times: number[]; reasons: string; notes: string; verdict: string; error: string }> {
  const page = await browser.newPage();
  await page.addInitScript(`(() => {
    window.__read = [];
    const post = Worker.prototype.postMessage;
    let width = 0;
    Worker.prototype.postMessage = function (m, transfer) {
      if (m.type === 'start') width = m.width;
      if (m.type === 'frame') {
        const pixels = new Uint8Array(m.data);
        const row = Math.floor(pixels.length / 8 / width) * width;
        let number = 0;
        for (let bit = 0; bit < 16; bit++) number = number * 2 + (pixels[(row + Math.floor((bit + 0.5) * width / 16)) * 4] > 120 ? 1 : 0);
        window.__read.push([number, m.t]);
      }
      return post.call(this, m, transfer);
    };
  })();`);
  await page.goto(`${base}/index.html`);
  await page.selectOption('#display', 'native');
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden]), #error:not([hidden])', { timeout });
  const error = (await page.locator('#error:not([hidden])').count()) ? ((await page.textContent('#error-text')) ?? 'error') : '';
  const all = await page.evaluate(() => (window as unknown as { __read: [number, number][] }).__read);
  const reasons = (await page.textContent('#reasons')) ?? '';
  const notes = (await page.textContent('#media-line')) ?? '';
  const verdict = error ? 'Error' : ((await page.textContent('#verdict')) ?? '');
  await page.close();
  return { numbers: all.map((x) => x[0]), times: all.map((x) => x[1]), reasons, notes, verdict, error };
}

/** What the browser itself says about a file: its duration, and the currentTime and VideoFrame.timestamp of the first and last frame. */
export async function probeVideo(
  file: string,
): Promise<{ duration: number; firstCT: number; firstTS: number | null; lastCT: number; lastTS: number | null }> {
  const bytes = Array.from(new Uint8Array(readFileSync(file)));
  const page = await browser.newPage();
  await page.goto(`${base}/index.html`);
  const r = await page.evaluate(async (bytes) => {
    const blob = new Blob([new Uint8Array(bytes)]);
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.src = url;
    await new Promise<void>((resolve, reject) => {
      v.addEventListener('loadeddata', () => resolve(), { once: true });
      v.addEventListener('error', () => reject(new Error('load failed')), { once: true });
      setTimeout(() => reject(new Error('load timeout')), 20000);
    });
    const seek = (t: number) =>
      new Promise<void>((resolve) => {
        v.addEventListener('seeked', () => resolve(), { once: true });
        v.currentTime = t;
        setTimeout(() => resolve(), 5000);
      });
    const stamp = (): number | null => {
      try {
        const f = new VideoFrame(v);
        const t = f.timestamp / 1e6;
        f.close();
        return t;
      } catch {
        return null;
      }
    };
    const duration = v.duration;
    await seek(0);
    const firstCT = v.currentTime;
    const firstTS = stamp();
    await seek(Number.isFinite(duration) ? duration : 1e101);
    const lastCT = v.currentTime;
    const lastTS = stamp();
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
    return { duration, firstCT, firstTS, lastCT, lastTS };
  }, bytes);
  await page.close();
  return r;
}
