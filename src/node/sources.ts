// Opens a video, GIF, PNG sequence or web page as a stream of frames with the display size to screen it at.
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { constants, inflateRawSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { damagedGifCountMessage, GifDecoder, GifPlayback } from '../core/gif.ts';
import { ApngDecoder, ApngPlayback, damagedApngCountMessage, MISNAMED_APNG_NOT_CHECKED } from '../core/apng.ts';
import { animationPlaybackLoops } from '../core/animation.ts';
import { isWebp, webpAnimationState, webpNotCheckedMessage } from '../core/webp.ts';
import type { CropInfo, MediaInfo, Reason } from '../core/types.ts';
import { decodeVideo, probe, vpxDecoder } from './ffmpeg.ts';
import type { DecodeStatus, Probe } from './ffmpeg.ts';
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
  /** Reuse one GIF or APNG frame buffer while screening. Leave false when frames are kept or processed later. */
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
  expected?: { duration: number | null; frames: number | null };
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
  /** One play of a looping GIF or APNG, seconds. */
  playDuration?: number;
  /** True when screening repeated that play. */
  looped?: boolean;
  /** ffprobe facts for a video, kept for exact marker timing after screening. */
  videoProbe?: Probe;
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

function fitReferenceWhenLarger(w: number, h: number): { width: number; height: number } {
  const fit = fitReference(w, h);
  return fit.width > w || fit.height > h ? fit : { width: w, height: h };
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

function readStart(file: string, bytes: number): Buffer {
  const fd = openSync(file, 'r');
  try {
    const out = Buffer.alloc(bytes);
    const got = readSync(fd, out, 0, bytes, 0);
    return out.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

export function isPngFile(file: string): boolean {
  try {
    return statSync(file).isFile() && hasPngSignature(readStart(file, 8));
  } catch {
    return false;
  }
}

/** True when a local file starts with the GIF signature. */
export function isGifFile(file: string): boolean {
  try {
    return statSync(file).isFile() && movingMediaSignature(readStart(file, 6)) === 'gif';
  } catch {
    return false;
  }
}

function ascii4(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function uint32(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

const HEIF_SEQUENCE_BRANDS = new Set(['msf1', 'avis', 'hevc', 'hevx', 'hevm', 'hevs', 'vvis', 'avcs', 'evbs', 'evms', 'jpgs', 'j2ks', 'j2is', 'jxss']);
const HEIF_STILL_MAJOR_BRANDS = new Set(['mif1', 'mif2', 'mif3', 'miaf', 'avif', 'heic', 'heix', 'heim', 'heis', 'vvic', 'avci', 'evbi', 'evmi', 'jpeg', 'j2ki', 'jxsi', '1pic']);

/**
 * Whether an ISO BMFF brand set is timed visual media. Still HEIF brands are items, not tracks; the generic
 * isom/mp42 brands are left as video because they do not say whether the tracks are pictures or sound.
 */
function ftypMovingPicture(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const size = uint32(bytes, 0);
  if (size < 16) return true;
  const major = ascii4(bytes, 8);
  const available = Math.min(size, bytes.length);
  const brands = [major];
  for (let at = 16; at + 4 <= available; at += 4) brands.push(ascii4(bytes, at));
  if (brands.some((brand) => HEIF_SEQUENCE_BRANDS.has(brand))) return true;
  if (bytes.length < size) return true;
  if (HEIF_STILL_MAJOR_BRANDS.has(major)) return false;
  return true;
}

/** The moving container a file really starts with, independent of the name it was given. */
export function movingMediaSignature(bytes: Uint8Array): 'gif' | 'video' | null {
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif';
  if (bytes.length < 12) return null;
  // Matroska and WebM start with the EBML header. ISO BMFF (MP4, MOV, M4V and AVIF sequences) has ftyp at byte 4.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video';
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return ftypMovingPicture(bytes) ? 'video' : null;
  }
  // RIFF holds both WebP and AVI; only AVI is video ffmpeg can screen here.
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x41 && bytes[9] === 0x56 && bytes[10] === 0x49 && bytes[11] === 0x20) return 'video';
  return null;
}

/** Reads the small container headers needed before a picture extension chooses a decoder. */
function readContainerStart(file: string): Buffer {
  const first = readStart(file, 16);
  if (first.length >= 12 && first[4] === 0x66 && first[5] === 0x74 && first[6] === 0x79 && first[7] === 0x70) {
    const size = uint32(first, 0);
    if (size > first.length && size <= 1024) return readStart(file, size);
    return first;
  }
  return first;
}

/** Reads a file only when its first eight bytes are the PNG signature; animation is decided from the bytes. */
export function readPngFile(file: string, start = readStart(file, 8)): Buffer | null {
  return hasPngSignature(start) ? readFileSync(file) : null;
}

/** Refuses animated or uncertain WebP before its extension sends it down another path. */
function refuseUncheckedWebp(file: string): void {
  if (!isWebp(readStart(file, 12))) return;
  const state = webpAnimationState(readFileSync(file));
  if (state !== 'still') throw new Error(webpNotCheckedMessage(state));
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
  const start = st.isFile() ? readContainerStart(input) : null;
  const moving = start && (IMAGE_EXT.has(ext) || ext === '.webp') ? movingMediaSignature(start) : null;
  if (moving === 'gif') {
    const gif = openGif(input, display, opts);
    if (ext === '.webp' && display === 'auto') gif.display = fitReferenceWhenLarger(gif.width, gif.height);
    return gif;
  }
  if (moving === 'video') return openVideo(input, display, opts);
  const pngBytes = st.isFile() && start ? readPngFile(input, start) : null;
  if (pngBytes && isApng(pngBytes)) {
    if (IMAGE_EXT.has(ext)) return openApng(input, pngBytes, display, opts);
    throw new Error(MISNAMED_APNG_NOT_CHECKED);
  }
  if (st.isFile()) refuseUncheckedWebp(input);
  if (ext === '.gif') return openGif(input, display, opts);
  if (IMAGE_EXT.has(ext)) {
    const bytes = pngBytes ?? readFileSync(input);
    return openPngSequence(input, display, opts.fps ?? 30, opts.background, opts.maxSeconds, opts.crop, bytes);
  }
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
      duration: info.videoDuration,
      frames: info.frames,
    },
    status,
    reasons,
    hdr,
    crop,
    videoProbe: info,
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

interface DecodeState {
  transparent: boolean;
  damagedFrames: number;
}

/** One animated image with alpha, GIF or APNG, in the shape the shared screening path needs. */
interface AlphaAnimation {
  kind: 'gif' | 'apng';
  label: 'GIF' | 'APNG';
  width: number;
  height: number;
  frameCount: number;
  delays: number[];
  /** Whole plays: 0 for ever, otherwise the number of times it plays. */
  plays: number;
  /** False when it plays exactly once. */
  looping: boolean;
  delayClamped: boolean;
  delayNote: string;
  truncated: boolean;
  truncatedMessage: (frameCount: number) => string;
  damagedMessage: (damagedFrames: number, frameCount: number) => string;
  /** Leniently accepted or memory-related structure notes. */
  structureNotes?: string[];
  cacheState: DecodeState | null;
  frames(state: DecodeState, opts: { reuse?: boolean }): Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

function openLoopedAnimation(file: string, display: DisplaySpec, opts: OpenOptions, animation: AlphaAnimation): Source {
  const crop = opts.crop ? resolveCrop(opts.crop, animation.width, animation.height) : undefined;
  const contentWidth = crop?.width ?? animation.width;
  const contentHeight = crop?.height ?? animation.height;
  const d = resolveDisplay(display, contentWidth, contentHeight, animation.kind);
  const loop = opts.loop ?? true;
  const total = animation.delays.reduce((a, b) => a + b, 0);
  const playLoops = animationPlaybackLoops(animation.frameCount, total, loop ? animation.plays : 1);
  const endTime = playLoops * total;
  const notes: string[] = [];
  if (loop && animation.looping && animation.frameCount > 1 && playLoops > 1) {
    notes.push(`${animation.label} screened while looping: ${endTime.toFixed(2)} s, ${playLoops} loops of ${total.toFixed(2)} s.`);
  } else if (!loop && animation.looping && animation.frameCount > 1) {
    notes.push(`Looping ${animation.label} screened once (${total.toFixed(2)} s).`);
  } else if (animation.frameCount > 1) {
    notes.push(`${animation.label} plays once (${total.toFixed(2)} s).`);
  }
  if (animation.delayClamped) {
    notes.push(animation.delayNote);
  }
  if (crop) notes.push(cropNote(crop));
  if (animation.structureNotes) notes.push(...animation.structureNotes);
  const reasons: Reason[] = [];
  if (opts.maxSeconds !== undefined) {
    reasons.push({
      code: 'limit-not-applied',
      level: 'info',
      message: `The --max-seconds limit applies to videos only and was not used for this ${animation.label}.`,
    });
  }
  if (animation.truncated) {
    reasons.push({
      code: 'incomplete',
      level: 'warn',
      message: animation.truncatedMessage(animation.frameCount),
    });
  }
  let transparent = false;
  const cached = animation.cacheState !== null;
  if (cached) {
    transparent = animation.cacheState!.transparent;
    if (transparent) notes.push(transparentNote(`The ${animation.label} has`, opts.background));
    if (animation.cacheState!.damagedFrames) {
      reasons.push({ code: 'incomplete', level: 'warn', message: animation.damagedMessage(animation.cacheState!.damagedFrames, animation.frameCount) });
    }
  }
  const frames = (async function* () {
    const state = { transparent: false, damagedFrames: 0 };
    let t = 0;
    for (let l = 0; l < playLoops; l++) {
      let i = 0;
      for await (const data of animation.frames(state, { reuse: opts.reuseGifFrames === true })) {
        yield { data: crop ? cropPixels(data, animation.width, crop, 4) : data, t };
        t += animation.delays[i++];
      }
    }
    if (!cached) {
      transparent = state.transparent;
      if (transparent) notes.push(transparentNote(`The ${animation.label} has`, opts.background));
      if (state.damagedFrames) {
        reasons.push({ code: 'incomplete', level: 'warn', message: animation.damagedMessage(state.damagedFrames, animation.frameCount) });
      }
    }
  })();
  const fps = animation.frameCount / Math.max(total, 1e-3);
  return {
    kind: animation.kind,
    source: file,
    width: contentWidth,
    height: contentHeight,
    format: 'rgba',
    display: d,
    fps,
    endTime,
    mediaSize: crop ? { width: animation.width, height: animation.height } : undefined,
    notes,
    sampled: false,
    reasons,
    crop,
    playDuration: total,
    looped: loop && animation.looping && animation.frameCount > 1 && playLoops > 1,
    get transparent() { return transparent; },
    frames,
  };
}

function openGif(file: string, display: DisplaySpec, opts: OpenOptions): Source {
  const playback = new GifPlayback(new GifDecoder(readFileSync(file), { background: opts.background }));
  const plays = playback.loopCount === null ? 1 : playback.loopCount === 0 ? 0 : playback.loopCount + 1;
  return openLoopedAnimation(file, display, opts, {
    kind: 'gif',
    label: 'GIF',
    width: playback.width,
    height: playback.height,
    frameCount: playback.frameCount,
    delays: playback.delays,
    plays,
    looping: playback.loopCount !== null,
    delayClamped: playback.delayClamped,
    delayNote: 'Some frame delays were 0 or 0.01 s; screened at 0.1 s as browsers play them. Other players may show them faster.',
    truncated: playback.truncated,
    truncatedMessage: (frameCount) => `The GIF does not end with its trailer, so it was probably cut short; ${frameCount} frames were read and later frames may be missing.`,
    damagedMessage: damagedGifCountMessage,
    cacheState: playback.cacheState,
    frames: (state, frameOpts) => playback.frames(state, frameOpts),
  });
}

async function openApng(file: string, bytes: Uint8Array, display: DisplaySpec, opts: OpenOptions): Promise<Source> {
  const playback = await ApngPlayback.create(new ApngDecoder(bytes, { background: opts.background }));
  const structureNotes = [...playback.notes];
  if (!playback.usesCache) {
    structureNotes.push('The decoded pictures need more than 256 MiB, so the APNG was decoded picture by picture for each loop instead of being kept in memory.');
  }
  return openLoopedAnimation(file, display, opts, {
    kind: 'apng',
    label: 'APNG',
    width: playback.width,
    height: playback.height,
    frameCount: playback.frameCount,
    delays: playback.delays,
    plays: playback.numPlays,
    looping: playback.numPlays !== 1,
    delayClamped: playback.delayClamped,
    delayNote: 'Some frame delays were 0.01 s or less; screened at 0.1 s as browsers play them. Other players may show them faster.',
    truncated: playback.truncated,
    truncatedMessage: (frameCount) => `The APNG is cut short, damaged, or does not hold its declared frames; ${frameCount} frames were read and later frames may be missing.`,
    damagedMessage: damagedApngCountMessage,
    structureNotes,
    cacheState: playback.cacheState,
    frames: (state, frameOpts) => playback.frames(state, frameOpts),
  });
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

// zlib Technical Details, "Maximum Compression Factor": one deflate byte can describe at most 1032 bytes out.
const PNG_DEFLATE_MAX_OUTPUT = 1032n;

function pngSamplesPerPixel(colorType: number): number | null {
  return colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : null;
}

function pngPlainScanlineBytes(width: number, height: number, bitDepth: number, colorType: number): bigint | null {
  const samples = pngSamplesPerPixel(colorType);
  if (!width || !height || !samples || ![1, 2, 4, 8, 16].includes(bitDepth)) return null;
  const rowBits = BigInt(width) * BigInt(samples * bitDepth);
  return BigInt(height) * (1n + (rowBits + 7n) / 8n);
}

const PNG_ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** Exact bytes in one inflated PNG picture datastream, including each row's filter byte. */
function pngScanlineBytes(width: number, height: number, bitDepth: number, colorType: number, interlace: number): bigint | null {
  const plain = pngPlainScanlineBytes(width, height, bitDepth, colorType);
  if (!plain || interlace !== 1) return interlace === 0 ? plain : null;
  const samples = pngSamplesPerPixel(colorType)!;
  const bits = BigInt(samples * bitDepth);
  let total = 0n;
  for (const [x0, y0, xs, ys] of PNG_ADAM7) {
    const pw = width > x0 ? BigInt(Math.ceil((width - x0) / xs)) : 0n;
    const ph = height > y0 ? BigInt(Math.ceil((height - y0) / ys)) : 0n;
    if (pw && ph) total += ph * (1n + (pw * bits + 7n) / 8n);
  }
  return total;
}

/** The concatenated IDAT bytes of a structurally readable still PNG, or null when pngjs should keep its own error. */
function pngCompressedData(buf: Uint8Array): { width: number; height: number; needed: bigint; compressed: Uint8Array } | null {
  if (!hasPngSignature(buf) || buf.length < 29 || ascii4(buf, 12) !== 'IHDR') return null;
  const ihdrLength = uint32(buf, 8);
  if (ihdrLength < 13) return null;
  const width = uint32(buf, 16);
  const height = uint32(buf, 20);
  const needed = pngScanlineBytes(width, height, buf[24], buf[25], buf[28]);
  if (!needed) return null;
  let p = 8 + 12 + ihdrLength;
  const pieces: Uint8Array[] = [];
  while (p + 8 <= buf.length) {
    const len = uint32(buf, p);
    const type = ascii4(buf, p + 4);
    if (len > buf.length - p - 12) return null;
    if (type === 'IDAT') pieces.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
    if (type === 'IEND') break;
  }
  if (!pieces.length) return null;
  return { width, height, needed, compressed: pieces.length === 1 ? pieces[0] : Buffer.concat(pieces) };
}

/**
 * Refuses a PNG whose picture data ends early or is broken. pngjs 7 ignores those zlib errors in a picture that is not
 * interlaced and fills the missing part with whatever its memory held, so its result cannot show the fault.
 */
function refuseIncompletePngStream(file: string, buf: Uint8Array): void {
  const png = pngCompressedData(buf);
  if (!png || png.needed > BigInt(Number.MAX_SAFE_INTEGER - 1)) return;
  // One block for the whole picture: many small ones cost more time and memory.
  const room = Math.max(64, Number(png.needed) + 1);
  const damaged = new Error(`the PNG picture data in ${basename(file)} is damaged`);
  const [method, flags] = png.compressed;
  // The two bytes before the data: deflate, a window of at most 32 KB, a right check value and no preset dictionary.
  if ((method & 15) !== 8 || method >> 4 > 7 || (method * 256 + flags) % 31 || flags & 32) throw damaged;
  let length: number;
  try {
    // Raw inflation skips the checksum and bytes after the end. The flush keeps a whole picture that lacks only the end mark.
    length = inflateRawSync(png.compressed.subarray(2), { maxOutputLength: room, chunkSize: room, finishFlush: constants.Z_SYNC_FLUSH }).length;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'Z_DATA_ERROR') throw damaged;
    // More data than the picture needs is no early end, and neither is a lack of memory: pngjs decides those.
    if (code !== 'Z_BUF_ERROR') return;
    length = 0;
  }
  if (BigInt(length) < png.needed) {
    throw new Error(`the PNG picture data in ${basename(file)} ends before the stated ${png.width} x ${png.height} picture is complete`);
  }
}

function pngDataTooShort(buf: Uint8Array): { width: number; height: number } | null {
  if (!hasPngSignature(buf) || buf.length < 29 || ascii4(buf, 12) !== 'IHDR') return null;
  const ihdrLength = uint32(buf, 8);
  if (ihdrLength < 13) return null;
  const width = uint32(buf, 16);
  const height = uint32(buf, 20);
  const needed = pngPlainScanlineBytes(width, height, buf[24], buf[25]);
  if (!needed) return null;
  let compressed = 0n;
  let p = 8 + 12 + ihdrLength;
  if (p > buf.length) {
    // Even a cut or overlong IHDR has told us the picture size. Count the bytes physically after its data as an upper bound.
    const possible = BigInt(buf.length - 29);
    return possible * PNG_DEFLATE_MAX_OUTPUT < needed ? { width, height } : null;
  }
  while (p + 8 <= buf.length) {
    const len = uint32(buf, p);
    const type = ascii4(buf, p + 4);
    const available = buf.length - p;
    if (len > available - 12) {
      // A broken length cannot name data the file does not have. Count every byte physically left as a safe upper bound.
      const possible = compressed + BigInt(Math.max(0, available - 8));
      return possible * PNG_DEFLATE_MAX_OUTPUT < needed ? { width, height } : null;
    }
    if (type === 'IDAT') compressed += BigInt(len);
    if (compressed * PNG_DEFLATE_MAX_OUTPUT >= needed) return null;
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return compressed * PNG_DEFLATE_MAX_OUTPUT < needed ? { width, height } : null;
}

function refuseShortPng(buf: Uint8Array): void {
  const short = pngDataTooShort(buf);
  if (short) throw new Error(`the PNG picture is stated as ${short.width} x ${short.height}, but its data is too short for that picture`);
}

function readPng(file: string, bytes?: Buffer): PNG {
  refuseLfsPointer(file);
  const buf = bytes ?? readFileSync(file);
  if (isWebp(buf)) {
    const state = webpAnimationState(buf);
    if (state !== 'still') throw new Error(webpNotCheckedMessage(state));
  }
  if (isApng(buf)) {
    throw new Error(
      `${basename(file)} is an animated PNG (APNG). Screen it as its own file; it cannot be one frame of a PNG folder.`,
    );
  }
  refuseShortPng(buf);
  refuseIncompletePngStream(file, buf);
  return PNG.sync.read(buf);
}

export function pngFiles(path: string): string[] {
  return readdirSync(path).filter((f) => IMAGE_EXT.has(extname(f).toLowerCase())).map((f) => join(path, f));
}

function openPngSequence(path: string, display: DisplaySpec, fps: number, background?: [number, number, number], maxSeconds?: number, cropSpec?: CropSpec, firstBytes?: Buffer): Source {
  const folder = statSync(path).isDirectory();
  const files = folder ? pngFiles(path).sort(naturalSort) : [path];
  if (!files.length) throw new Error(`no .png files in ${path}`);
  const read = (file: string, bytes?: Buffer): PNG => {
    try {
      return readPng(file, bytes);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // In a folder the reader has to know which of the pictures it is.
      throw folder && !message.includes(basename(file)) ? new Error(`${basename(file)}: ${message}`) : e;
    }
  };
  const first = read(files[0], files.length === 1 ? firstBytes : undefined);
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
      const png = i === 0 ? first : read(files[i]);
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
