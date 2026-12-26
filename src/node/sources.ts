// Opens a video, GIF, PNG sequence or web page as a stream of frames with the display size to screen it at.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { PNG } from 'pngjs';
import { damagedGifMessage, decodeGif, loopGifFrames } from '../core/gif.ts';
import type { MediaInfo, Reason } from '../core/types.ts';
import { decodeVideo, probe, vpxDecoder } from './ffmpeg.ts';
import type { DecodeStatus } from './ffmpeg.ts';
import { flatten, HDR_WHITE_NITS } from './pixels.ts';

export type DisplaySpec = 'auto' | 'native' | 'fullscreen' | { width: number; height: number };

export interface OpenOptions {
  display?: DisplaySpec;
  /** Frame rate for PNG sequences and web pages. */
  fps?: number;
  /** Seconds to record a web page. */
  duration?: number;
  /** Seconds to let a web page settle before recording. */
  settle?: number;
  /** Analyse GIFs while looping (default true). */
  loop?: boolean;
  /** Background for transparent pixels (default white). */
  background?: [number, number, number];
  /** Stop reading a video after this many seconds. */
  maxSeconds?: number;
}

export interface Source {
  kind: MediaInfo['kind'];
  source: string;
  /** Size of the frames this source yields. */
  width: number;
  height: number;
  format: 'rgb' | 'rgba';
  /** Size to screen at, CSS px. */
  display: { width: number; height: number };
  fps: number;
  /** Pixel size of the media itself (after display rotation), for the report. */
  mediaSize?: { width: number; height: number };
  notes: string[];
  /** True when the frames are samples Stillfield took (page capture); false when they are the content's own frames. */
  sampled: boolean;
  /** What the file says it holds, to check after decoding that nothing is missing. */
  expected?: { duration: number | null; frames: number | null; capped: boolean };
  /** Filled in while decoding (video only). */
  status?: DecodeStatus;
  /** Exact playback end for sources with explicit frame delays. */
  endTime?: number;
  /** Reasons the source found while producing frames (read after the frames have been consumed). */
  reasons?: import('../core/types.ts').Reason[];
  /** HDR video: its frames carry `steps` as well, for the BT.1702 rule on bright flashes. */
  hdr?: boolean;
  /** True when any shown pixel in the source was transparent (GIF). */
  transparent?: boolean;
  frames: AsyncIterable<{ data: Uint8Array; t: number; steps?: Float32Array }>;
}

export const REFERENCE = { width: 1024, height: 768 };

export function parseDisplay(
  s: string | undefined,
  option = '--display',
): DisplaySpec {
  if (!s || s === 'auto') return 'auto';
  if (s === 'native' || s === 'fullscreen') return s;

  const m = /^(\d+)\s*[x,]\s*(\d+)$/i.exec(s.trim());

  if (!m) {
    throw new Error(
      `${option} must be WIDTHxHEIGHT, native, fullscreen or auto (got "${s}")`,
    );
  }

  const width = Number(m[1]);
  const height = Number(m[2]);

  if (width < 1 || height < 1) {
    throw new Error(
      `${option} width and height must be at least 1 CSS px (got "${s}")`,
    );
  }

  return { width, height };
}

/** Largest size with the same aspect ratio that fits inside the 1024 x 768 reference screen. */
export function fitReference(w: number, h: number): { width: number; height: number } {
  const k = Math.min(REFERENCE.width / w, REFERENCE.height / h);
  return { width: Math.max(2, Math.round(w * k)), height: Math.max(2, Math.round(h * k)) };
}

function resolveDisplay(spec: DisplaySpec, w: number, h: number, kind: MediaInfo['kind']): { width: number; height: number } {
  if (typeof spec === 'object') return spec;
  if (spec === 'native') return { width: w, height: h };
  if (spec === 'fullscreen') return fitReference(w, h);
  // auto: video full screen at the reference size; GIFs and images at their own size (SPEC.md section 4)
  return kind === 'video' ? fitReference(w, h) : { width: w, height: h };
}

export function isUrl(s: string): boolean {
  return /^https?:\/\//i.test(s) || /^file:\/\//i.test(s);
}

const IMAGE_EXT = new Set(['.png', '.apng']);

export async function openSource(input: string, opts: OpenOptions = {}): Promise<Source> {
  const display = opts.display ?? 'auto';
  if (isUrl(input) || /\.html?$/i.test(input)) {
    const { openUrl } = await import('./url.ts');
    return openUrl(input, opts);
  }
  const st = statSync(input);
  if (st.isDirectory()) return openPngSequence(input, display, opts.fps ?? 30, opts.background);
  const ext = extname(input).toLowerCase();
  if (ext === '.gif') return openGif(input, display, opts);
  if (IMAGE_EXT.has(ext)) return openPngSequence(input, display, opts.fps ?? 30, opts.background);
  return openVideo(input, display, opts);
}

async function openVideo(file: string, display: DisplaySpec, opts: OpenOptions): Promise<Source> {
  const info = probe(file);
  const d = resolveDisplay(display, info.width, info.height, 'video');
  // decode straight at the display size (even numbers keep every pixel format happy)
  const width = Math.max(2, Math.round(d.width / 2) * 2);
  const height = Math.max(2, Math.round(d.height / 2) * 2);
  const notes: string[] = [];
  const hdr = /^(?:smpte2084|arib-std-b67)$/.test(info.transfer);
  if (hdr) {
    notes.push(
      `HDR source (${info.transfer}); converted to sRGB with ${HDR_WHITE_NITS} cd/m2 as white and brighter light clipped. Flashes in the brighter light were checked with the HDR rule of ITU-R BT.1702.`,
    );
  } else if (/^(?:bt2020|smpte432)$/.test(info.primaries)) {
    notes.push(`Wide gamut source (${info.primaries}); converted to sRGB, with colours outside it clipped.`);
  }
  if (info.rotation) notes.push(`The video carries a ${info.rotation} degree display rotation; it was screened as shown (${info.width} x ${info.height}).`);
  if (info.pixelAspect !== 1) notes.push(`The video's pixels are not square; it was screened in the shape it is shown in (${info.width} x ${info.height}).`);
  if (info.interlaced) notes.push('Interlaced video, screened frame by frame. A flash that changes with every field looks like steady stripes in the frames and is not seen.');
  if (info.videoStreams > 1) notes.push(`The file holds ${info.videoStreams} video tracks; only the one that players show first was screened.`);
  notes.push('Decoded by ffmpeg and treated as sRGB.');
  const reasons: Reason[] = [];
  if (info.alpha && /^vp[89]$/.test(info.codec) && !vpxDecoder(info.codec)) {
    reasons.push({
      code: 'incomplete',
      level: 'warn',
      message: 'The video has transparent parts, but this ffmpeg was built without libvpx and cannot read them, so it was screened as if it were opaque.',
    });
  }
  const status: DecodeStatus = { frames: 0, lastT: 0, lastEnd: null, exitCode: null, errors: [] };
  const capped = !!opts.maxSeconds && info.videoDuration !== null && info.videoDuration > opts.maxSeconds;
  return {
    kind: 'video',
    source: file,
    width,
    height,
    format: 'rgb',
    display: d,
    fps: info.fps,
    mediaSize: { width: info.width, height: info.height },
    notes,
    sampled: false,
    expected: {
      duration: capped ? opts.maxSeconds! : info.videoDuration,
      frames: capped ? null : info.frames,
      capped,
    },
    status,
    reasons,
    hdr,
    frames: (async function* () {
      yield* decodeVideo(file, width, height, { maxSeconds: opts.maxSeconds, info, status, background: opts.background });
      if (status.transparent) notes.push(transparentNote('The video has', opts.background));
    })(),
  };
}

function transparentNote(subject: string, background?: [number, number, number]): string {
  const colour = background ? `#${background.map((v) => v.toString(16).padStart(2, '0')).join('')}` : 'white';
  return `${subject} transparent pixels; they were screened over ${colour}. On the command line, use --background to set the colour behind them.`;
}

function openGif(file: string, display: DisplaySpec, opts: OpenOptions): Source {
  const gif = decodeGif(new Uint8Array(readFileSync(file)), { background: opts.background });
  const d = resolveDisplay(display, gif.width, gif.height, 'gif');
  const loop = opts.loop ?? true;
  const seq = loopGifFrames(loop ? gif : { ...gif, loopCount: null });
  // loopGifFrames adds an end marker for callers without explicit hold times.
  if (gif.frames.length > 1) seq.pop();
  const notes: string[] = [];
  const total = gif.delays.reduce((a, b) => a + b, 0);
  const loops = seq.length / gif.frames.length;
  const endTime = loops * total;
  if (loop && gif.loopCount !== null && gif.frames.length > 1) {
    notes.push(`GIF screened while looping: ${endTime.toFixed(2)} s, ${loops} loops of ${total.toFixed(2)} s.`);
  } else if (gif.frames.length > 1) {
    notes.push(`GIF plays once (${total.toFixed(2)} s).`);
  }
  if (gif.delayClamped) {
    notes.push('Some frame delays were 0 or 0.01 s; screened at 0.1 s as browsers play them. Other players may show them faster.');
  }
  if (gif.transparent) notes.push(transparentNote('The GIF has', opts.background));
  const reasons: Reason[] = [];
  if (gif.truncated) {
    reasons.push({
      code: 'incomplete',
      level: 'warn',
      message: `The GIF does not end with its trailer, so it was probably cut short; ${gif.frames.length} frames were read and later frames may be missing.`,
    });
  }
  if (gif.damagedFrames) {
    reasons.push({ code: 'incomplete', level: 'warn', message: damagedGifMessage(gif) });
  }
  const frames = (async function* () {
    for (const s of seq) yield { data: gif.frames[s.frame], t: s.t };
  })();
  const fps = gif.frames.length / Math.max(total, 1e-3);
  return { kind: 'gif', source: file, width: gif.width, height: gif.height, format: 'rgba', display: d, fps, endTime, notes, sampled: false, reasons, transparent: gif.transparent, frames };
}

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}

/**
 * True when a PNG file is an animated PNG (an acTL chunk before the first IDAT). pngjs decodes only the default
 * image of an APNG, so its animation would go unscreened.
 */
export function isApng(buf: Uint8Array): boolean {
  let p = 8;
  while (p + 8 <= buf.length) {
    const len = ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    p += 12 + len;
  }
  return false;
}

function readPng(file: string): PNG {
  const buf = readFileSync(file);
  if (isApng(buf)) {
    throw new Error(
      `${basename(file)} is an animated PNG (APNG). Stillfield cannot screen APNG animation yet; it does not report a ` +
        'result for it. Convert it to a looping GIF (for example `ffmpeg -f apng -i in.png -loop 0 out.gif`) and screen that.',
    );
  }
  return PNG.sync.read(buf);
}

export function pngFiles(path: string): string[] {
  return readdirSync(path).filter((f) => IMAGE_EXT.has(extname(f).toLowerCase())).map((f) => join(path, f));
}

function openPngSequence(path: string, display: DisplaySpec, fps: number, background?: [number, number, number]): Source {
  const files = statSync(path).isDirectory()
    ? pngFiles(path).sort(naturalSort)
    : [path];
  if (!files.length) throw new Error(`no .png files in ${path}`);
  const first = readPng(files[0]);
  const d = resolveDisplay(display, first.width, first.height, 'images');
  const bg = background ?? [255, 255, 255];
  const notes = [`${files.length} PNG file${files.length === 1 ? '' : 's'} at ${fps} fps.`];
  let noted = false;
  const frames = (async function* () {
    for (let i = 0; i < files.length; i++) {
      const png = i === 0 ? first : readPng(files[i]);
      if (png.width !== first.width || png.height !== first.height) {
        throw new Error(`${basename(files[i])} is ${png.width} x ${png.height}, expected ${first.width} x ${first.height}`);
      }
      const f = flatten(new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.length), bg);
      if (f.transparent && !noted) {
        noted = true;
        notes.push(transparentNote('The PNG files have', background));
      }
      yield { data: f.rgb, t: i / fps };
    }
  })();
  return {
    kind: 'images',
    source: path,
    width: first.width,
    height: first.height,
    format: 'rgb',
    display: d,
    fps,
    notes,
    sampled: false,
    frames,
  };
}
