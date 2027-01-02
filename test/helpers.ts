// Test helpers: write proof clips to real media files (H.264 yuv420p MP4, GIF, PNG folder) under test/.out.
import { copyFileSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PNG } from 'pngjs';
import omggif from 'omggif';
import { CLIPS, generateClip } from '../src/core/index.ts';
import type { ClipSpec } from '../src/core/index.ts';
import { encodeVideo } from '../src/node/ffmpeg.ts';

export const OUT = join(import.meta.dirname, '.out');
mkdirSync(OUT, { recursive: true });

export function clip(name: string): ClipSpec {
  const c = CLIPS.find((x) => x.name === name);
  if (!c) throw new Error(`no clip ${name}`);
  return c;
}

export async function writeClip(name: string, ext: '.mp4' | '.gif'): Promise<string> {
  const spec = clip(name);
  const file = join(OUT, `${name}${ext}`);
  if (existsSync(file)) return file;
  const enc = encodeVideo(file, spec.width, spec.height, spec.fps);
  for (const f of generateClip(spec)) await enc.write(f.data);
  await enc.close();
  return file;
}

/** Flashing video whose sound starts half a second before its first picture, with the whole video kept. */
export async function writeLatePictureClip(): Promise<string> {
  const file = join(OUT, 'late-first-picture.mp4');
  if (existsSync(file)) return file;
  const video = await writeClip('fail-full-4hz', '.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3.2',
    '-itsoffset', '0.5', '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'copy', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg could not write the late-picture clip: ${r.stderr}`);
  return file;
}



/** A 64 x 64 full-frame black and white alternation at five full flashes a second. */
export function writeSmallFlashingGif(path: string): void {
  const bytes = new Uint8Array(1 << 20);
  const writer = new omggif.GifWriter(bytes, 64, 64, { loop: 0, palette: [0, 0xffffff] });
  const black = new Array(64 * 64).fill(0);
  const white = new Array(64 * 64).fill(1);
  for (let i = 0; i < 20; i++) writer.addFrame(0, 0, 64, 64, i % 2 ? white : black, { delay: 10 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

/** A 200 x 200 GIF with two 0.1 s pictures. One play is too short to screen, but a browser loops it at five flashes a second. */
export function writeLoopingFlashingGif(path: string): void {
  const bytes = new Uint8Array(1 << 20);
  const writer = new omggif.GifWriter(bytes, 200, 200, { loop: 0, palette: [0, 0xffffff] });
  writer.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(0), { delay: 10 });
  writer.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(1), { delay: 10 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

/** The reader's mixed loop: 40 frames at 10 fps, red/black on frames 5-17 and white/black on frames 18-29. */
export function writeMixedLoopingGif(path: string): void {
  const width = 64;
  const height = 64;
  const bytes = new Uint8Array(1 << 20);
  const writer = new omggif.GifWriter(bytes, width, height, { loop: 2, palette: [0, 0xff0000, 0xffffff, 0] });
  const black = new Array(width * height).fill(0);
  const red = new Array(width * height).fill(1);
  const white = new Array(width * height).fill(2);
  for (let i = 0; i < 40; i++) {
    let pixels = black;
    if (i >= 5 && i <= 17) pixels = i % 2 ? red : black;
    else if (i >= 18 && i <= 29) pixels = i % 2 ? white : black;
    writer.addFrame(0, 0, width, height, pixels, { delay: 10 });
  }
  writeFileSync(path, bytes.slice(0, writer.end()));
}

/** Flashing video-only MP4 whose first picture's timestamp is half a second after zero. */
export async function writeVideoOnlyLatePictureClip(): Promise<string> {
  const file = join(OUT, 'video-only-late-first-picture.mp4');
  if (existsSync(file)) return file;
  const video = await writeClip('fail-full-4hz', '.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-c', 'copy', '-output_ts_offset', '0.5', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg could not write the video-only late-picture clip: ${r.stderr}`);
  return file;
}

/** Writes a sound-only container and then renames it to the caller's chosen misleading name. */
export function writeSoundOnlyContainer(kind: 'webm' | 'mka' | 'm4a' | 'mp4' | 'mov' | 'avi', out: string): void {
  const real = `${out}.${kind}`;
  const codec = kind === 'webm' || kind === 'mka' ? ['-c:a', 'libopus'] : kind === 'avi' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac'];
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', ...codec, real], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg could not write ${kind}: ${r.stderr}`);
  copyFileSync(real, out);
  rmSync(real);
}

/** White alternating with transparency, visible only against a darker background. */
export function writeWhiteFlashGif(path: string): void {
  const bytes = new Uint8Array(1024);
  const writer = new omggif.GifWriter(bytes, 1, 1, { loop: 0, palette: [0, 0xffffff] });
  writer.addFrame(0, 0, 1, 1, [1], { delay: 10, disposal: 2 });
  writer.addFrame(0, 0, 1, 1, [0], { delay: 10, transparent: 0 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

export function writePngFolder(name: string): string {
  const spec = clip(name);
  const dir = join(OUT, `${name}-png`);
  if (existsSync(dir)) return dir;
  mkdirSync(dir, { recursive: true });
  let i = 0;
  for (const f of generateClip(spec)) {
    const png = new PNG({ width: spec.width, height: spec.height });
    for (let p = 0, q = 0; p < f.data.length; p += 3, q += 4) {
      png.data[q] = f.data[p];
      png.data[q + 1] = f.data[p + 1];
      png.data[q + 2] = f.data[p + 2];
      png.data[q + 3] = 255;
    }
    writeFileSync(join(dir, `frame${i++}.png`), PNG.sync.write(png));
  }
  return dir;
}

/** The separated positional-flash case: 4 flashes a second in one field, 2 a second in each place. */
export async function writeSpatialClip(ext: '.mp4' | '.gif'): Promise<string> {
  const file = join(OUT, `spatial-change-place${ext}`);
  if (existsSync(file)) return file;
  const width = 128;
  const height = 96;
  const fps = 24;
  const enc = encodeVideo(file, width, height, fps);
  for (let i = 0; i < 36; i++) {
    const data = new Uint8Array(width * height * 3);
    if (i % 6 >= 3) {
      const x = Math.floor(i / 6) % 2 ? 60 : 40;
      for (let y = 32; y < 64; y++) for (let xx = x; xx < x + 20; xx++) data.fill(255, (y * width + xx) * 3, (y * width + xx) * 3 + 3);
    }
    await enc.write(data);
  }
  await enc.close();
  return file;
}

/** The last top-level mdat box in an MP4 buffer, with its byte range. */
export function lastMdat(buf: Buffer): { start: number; end: number } | null {
  let pos = 0;
  let last: { start: number; end: number } | null = null;
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let head = 8;
    if (size === 1) {
      if (pos + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      head = 16;
    } else if (size === 0) size = buf.length - pos;
    if (size < head || pos + size > buf.length) break;
    if (type === 'mdat') last = { start: pos, end: pos + size };
    pos += size;
  }
  return last;
}

export const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

export function runCli(args: string[], env: Record<string, string> = {}, timeoutMs?: number): { code: number; stdout: string; stderr: string; timedOut: boolean } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 << 20, timeout: timeoutMs, killSignal: 'SIGKILL' });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, timedOut: r.error?.message.includes('ETIMEDOUT') ?? false };
}
