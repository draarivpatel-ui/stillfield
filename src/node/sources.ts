// Opens a video, GIF, PNG sequence or web page as a stream of frames with the display size to screen it at.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { PNG } from 'pngjs';
import { damagedGifCountMessage, GifDecoder, GifPlayback, gifPlaybackLoops } from '../core/gif.ts';
import type { CropInfo, MediaInfo, Reason } from '../core/types.ts';
import { decodeVideo, probe, vpxDecoder } from './ffmpeg.ts';
import type { DecodeStatus } from './ffmpeg.ts';
import { cropNote, cropPixels, resolveCrop } from './crop.ts';
import type { CropSpec } from './crop.ts';
import { flatten, HDR_WHITE_NITS } from './pixels.ts';

export type DisplaySpec = 'auto' | 'native' | 'fullscreen' | { width: number; height: number };

export interface OpenOptions {
  display?: DisplaySpec;
  /** Part of a file to screen as the whole picture (never pages). */
  crop?: CropSpec;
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
  /** Reuse one GIF frame buffer while screening. Leave false when frames are kept or processed later. */
  reuseGifFrames?: boolean;
  /** The same for the frames of a video. */
  reuseVideoFrames?: boolean;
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
  /** Notes about the source. GIF decoding notes are complete after the frames have been consumed. */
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
  /** The rectangle of the complete shown picture that was screened. */
  crop?: CropInfo;
  /** True when any shown pixel in the source was transparent (GIF); complete after the frames have been consumed. */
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

/** True for a remote or file address whose path names a media file rather than a page. */
export function isMediaAddress(s: string): boolean {
  if (!/^(?:https?|file):\/\//i.test(s)) return false;
  try {
    return /\.(?:mp4|m4v|mov|mkv|webm|avi|m2ts|mts|ts|mpg|mpeg|mpe|ogv|flv|wmv|gif|png|apng|webp|avif)$/i.test(new URL(s).pathname);
  } catch {
    return false;
  }
}

/** Why --crop refuses an input that is not a local media file. */
export function cropInputError(input: string): string {
  return isMediaAddress(input)
    ? '--crop works on local video, GIF and PNG files, not media addresses. Download the file and screen that.'
    : '--crop works on video, GIF and PNG files, not pages';
}

const IMAGE_EXT = new Set(['.png', '.apng']);

/** Without Git LFS, a checkout has a small text file in the place of each large one. */
export function isLfsPointer(bytes: Buffer): boolean {
  return bytes.length < 1024 && bytes.toString('latin1').startsWith('version https://git-lfs.github.com/spec/');
}

function refuseLfsPointer(file: string): void {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size >= 1024 || !isLfsPointer(readFileSync(file))) return;
  throw new Error(`${basename(file)} is only a Git LFS pointer, the file itself was not downloaded. Run "git lfs pull", or give actions/checkout "lfs: true"`);
}

export async function openSource(input: string, opts: OpenOptions = {}): Promise<Source> {
  const display = opts.display ?? 'auto';
  if (!isUrl(input)) refuseLfsPointer(input);
  if (isUrl(input) || /\.html?$/i.test(input)) {
    if (opts.crop) throw new Error(cropInputError(input));
    const { openUrl } = await import('./url.ts');
    return openUrl(input, opts);
  }
  const st = statSync(input);
  if (st.isDirectory()) return openPngSequence(input, display, opts.fps ?? 30, opts.background, opts.maxSeconds, opts.crop);
  const ext = extname(input).toLowerCase();
  if (ext === '.gif') return openGif(input, display, opts);
  if (IMAGE_EXT.has(ext)) return openPngSequence(input, display, opts.fps ?? 30, opts.background, opts.maxSeconds, opts.crop);
  return openVideo(input, display, opts);
}

async function openVideo(file: string, display: DisplaySpec, opts: OpenOptions): Promise<Source> {
  const info = probe(file);
  const crop = opts.crop ? resolveCrop(opts.crop, info.width, info.height) : undefined;
  const contentWidth = crop?.width ?? info.width;
  const contentHeight = crop?.height ?? info.height;
  const d = resolveDisplay(display, contentWidth, contentHeight, 'video');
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
  if (crop) notes.push(cropNote(crop));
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
    crop,
    frames: (async function* () {
      yield* decodeVideo(file, width, height, { maxSeconds: opts.maxSeconds, info, status, background: opts.background, reuse: opts.reuseVideoFrames, crop });
      if (status.transparent) notes.push(transparentNote('The video has', opts.background));
    })(),
  };
}

function transparentNote(subject: string, background?: [number, number, number]): string {
  const colour = background ? `#${background.map((v) => v.toString(16).padStart(2, '0')).join('')}` : 'white';
  return `${subject} transparent pixels; they were screened over ${colour}. On the command line, use --background to set the colour behind them.`;
}

function openGif(file: string, display: DisplaySpec, opts: OpenOptions): Source {
  const playback = new GifPlayback(new GifDecoder(readFileSync(file), { background: opts.background }));
  const gif = playback;
  const cached = playback.usesCache;
  const crop = opts.crop ? resolveCrop(opts.crop, gif.width, gif.height) : undefined;
  const contentWidth = crop?.width ?? gif.width;
  const contentHeight = crop?.height ?? gif.height;
  const d = resolveDisplay(display, contentWidth, contentHeight, 'gif');
  const loop = opts.loop ?? true;
  const total = gif.delays.reduce((a, b) => a + b, 0);
  // loopGifFrames adds an end marker for callers without explicit hold times; playback itself has no such frame.
  const playLoops = gifPlaybackLoops(gif.frameCount, total, loop ? gif.loopCount : null);
  const endTime = playLoops * total;
  const notes: string[] = [];
  if (loop && gif.loopCount !== null && gif.frameCount > 1) {
    notes.push(`GIF screened while looping: ${endTime.toFixed(2)} s, ${playLoops} loops of ${total.toFixed(2)} s.`);
  } else if (!loop && gif.loopCount !== null && gif.frameCount > 1) {
    notes.push(`Looping GIF screened once (${total.toFixed(2)} s).`);
  } else if (gif.frameCount > 1) {
    notes.push(`GIF plays once (${total.toFixed(2)} s).`);
  }
  if (gif.delayClamped) {
    notes.push('Some frame delays were 0 or 0.01 s; screened at 0.1 s as browsers play them. Other players may show them faster.');
  }
  if (crop) notes.push(cropNote(crop));
  const reasons: Reason[] = [];
  if (opts.maxSeconds !== undefined) {
    reasons.push({
      code: 'limit-not-applied',
      level: 'info',
      message: 'The --max-seconds limit applies to videos only and was not used for this GIF.',
    });
  }
  if (gif.truncated) {
    reasons.push({
      code: 'incomplete',
      level: 'warn',
      message: `The GIF does not end with its trailer, so it was probably cut short; ${gif.frameCount} frames were read and later frames may be missing.`,
    });
  }
  let transparent = false;
  if (cached) {
    transparent = playback.cacheState!.transparent;
    if (transparent) notes.push(transparentNote('The GIF has', opts.background));
    if (playback.cacheState!.damagedFrames) {
      reasons.push({ code: 'incomplete', level: 'warn', message: damagedGifCountMessage(playback.cacheState!.damagedFrames, gif.frameCount) });
    }
  }
  const frames = (async function* () {
    const state = { transparent: false, damagedFrames: 0 };
    let t = 0;
    for (let l = 0; l < playLoops; l++) {
      let i = 0;
      for (const data of playback.frames(state, { reuse: opts.reuseGifFrames === true })) {
        yield { data: crop ? cropPixels(data, gif.width, crop, 4) : data, t };
        t += gif.delays[i++];
      }
    }
    if (!cached) {
      transparent = state.transparent;
      if (transparent) notes.push(transparentNote('The GIF has', opts.background));
      if (state.damagedFrames) {
        reasons.push({ code: 'incomplete', level: 'warn', message: damagedGifCountMessage(state.damagedFrames, gif.frameCount) });
      }
    }
  })();
  const fps = gif.frameCount / Math.max(total, 1e-3);
  return {
    kind: 'gif',
    source: file,
    width: contentWidth,
    height: contentHeight,
    format: 'rgba',
    display: d,
    fps,
    endTime,
    mediaSize: crop ? { width: gif.width, height: gif.height } : undefined,
    notes,
    sampled: false,
    reasons,
    crop,
    get transparent() { return transparent; },
    frames,
  };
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
  refuseLfsPointer(file);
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

function openPngSequence(path: string, display: DisplaySpec, fps: number, background?: [number, number, number], maxSeconds?: number, cropSpec?: CropSpec): Source {
  const files = statSync(path).isDirectory()
    ? pngFiles(path).sort(naturalSort)
    : [path];
  if (!files.length) throw new Error(`no .png files in ${path}`);
  const first = readPng(files[0]);
  const crop = cropSpec ? resolveCrop(cropSpec, first.width, first.height) : undefined;
  const contentWidth = crop?.width ?? first.width;
  const contentHeight = crop?.height ?? first.height;
  const d = resolveDisplay(display, contentWidth, contentHeight, 'images');
  const bg = background ?? [255, 255, 255];
  const notes = [`${files.length} PNG file${files.length === 1 ? '' : 's'} at ${fps} fps.`];
  if (crop) notes.push(cropNote(crop));
  const reasons: Reason[] = [];
  if (maxSeconds !== undefined) {
    reasons.push({
      code: 'limit-not-applied',
      level: 'info',
      message: 'The --max-seconds limit applies to videos only and was not used for PNG files.',
    });
  }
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
      yield { data: crop ? cropPixels(f.rgb, first.width, crop, 3) : f.rgb, t: i / fps };
    }
  })();
  return {
    kind: 'images',
    source: path,
    width: contentWidth,
    height: contentHeight,
    format: 'rgb',
    display: d,
    fps,
    mediaSize: crop ? { width: first.width, height: first.height } : undefined,
    notes,
    sampled: false,
    reasons,
    crop,
    frames,
  };
}
