// Thin wrappers around the system ffmpeg and ffprobe (run as separate programs; nothing is linked).
import { spawn, spawnSync } from 'node:child_process';
import { posix, win32 } from 'node:path';
import { mp4LastSampleTiming, mp4Structure, mp4VideoSampleCoverage } from './mp4-timing.ts';
import type { CropInfo } from '../core/types.ts';
import { flatten, srgbConverter } from './pixels.ts';
import { timedRgbFrameHeader, timedRgbHeader, TICKS_PER_SECOND } from './timed-rgb.ts';
import { ANIMATED_WEBP_NOT_CHECKED } from '../core/webp.ts';

export class ToolMissingError extends Error {}

/** ffprobe read the container and found no showable video stream. */
export class NoVideoStreamError extends Error {}

/** MP4 box structure read for one probe result, so decoding does not scan the same file twice. */
const probeMp4Structures = new WeakMap<Probe, ReturnType<typeof mp4Structure>>();
/** Video sample tables read for one probe result. `null` is a completed scan that proved nothing. */
const probeMp4Coverages = new WeakMap<Probe, ReturnType<typeof mp4VideoSampleCoverage>>();

function mp4Coverage(file: string, info: Probe): ReturnType<typeof mp4VideoSampleCoverage> {
  if (probeMp4Coverages.has(info)) return probeMp4Coverages.get(info) ?? null;
  const coverage = mp4VideoSampleCoverage(file, info.videoTrackId);
  probeMp4Coverages.set(info, coverage);
  return coverage;
}

function bin(name: 'ffmpeg' | 'ffprobe'): string {
  return (name === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH) || name;
}

export function hasTool(name: 'ffmpeg' | 'ffprobe'): boolean {
  const r = spawnSync(bin(name), ['-version'], { stdio: 'ignore' });
  return r.status === 0;
}

/** The tools that answered, by path. Asking starts a program, and one video needs them several times. */
const found = new Set<string>();

function toolReady(name: 'ffmpeg' | 'ffprobe'): boolean {
  if (!found.has(bin(name)) && hasTool(name)) found.add(bin(name));
  return found.has(bin(name));
}

/** What to say when a tool that answered before does not start any more. All that is remembered of it is forgotten. */
function notStarted(error: Error): Error {
  found.clear();
  versionCache = undefined;
  vpxCache = undefined;
  try {
    requireFfmpeg();
  } catch (e) {
    return e as Error;
  }
  return error;
}

export function requireFfmpeg(): void {
  if (!toolReady('ffmpeg') || !toolReady('ffprobe')) {
    throw new ToolMissingError(
      'ffmpeg and ffprobe are needed to read video and for --fix (ffmpeg 4.4 or newer). Install ffmpeg (https://ffmpeg.org/download.html, or ' +
        '`brew install ffmpeg`, `apt install ffmpeg`, `winget install ffmpeg`), or set FFMPEG_PATH and FFPROBE_PATH. ' +
        'GIFs, PNG sequences and web pages can be screened without them.',
    );
  }
}

let versionCache: [number, number] | null | undefined;

/** ffmpeg major and minor version, or null for a build that does not say (git builds are treated as new). */
export function ffmpegVersion(): [number, number] | null {
  if (versionCache !== undefined) return versionCache;
  const out = spawnSync(bin('ffmpeg'), ['-hide_banner', '-version'], { encoding: 'utf8' }).stdout ?? '';
  const m = /ffmpeg version n?(\d+)\.(\d+)/.exec(out);
  versionCache = m ? [Number(m[1]), Number(m[2])] : null;
  return versionCache;
}

/** `-fps_mode` arrived in ffmpeg 5.1; older builds take `-vsync`. */
export function passthroughArgs(v = ffmpegVersion()): string[] {
  if (v && (v[0] < 5 || (v[0] === 5 && v[1] < 1))) return ['-vsync', 'passthrough'];
  return ['-fps_mode', 'passthrough'];
}

export interface Probe {
  /** Size the picture is shown at, in square pixels and after rotation. */
  width: number;
  height: number;
  /** Shape of the stored pixels, width over height (1 when the file does not say). */
  pixelAspect: number;
  fps: number;
  /** Each frame holds two fields, taken one after the other. */
  interlaced: boolean;
  duration: number;
  /** Length of the video stream itself when the file says (not the container, which can include longer audio). */
  videoDuration: number | null;
  frames: number | null;
  codec: string;
  pixFmt: string;
  transfer: string;
  primaries: string;
  /** The colour matrix the file names ('' when it names none). */
  matrix: string;
  /** Sample range the file names: tv (limited), pc (full), or '' when it names none. */
  range: string;
  /** The video has transparency. */
  alpha: boolean;
  hasAudio: boolean;
  /** The input container start time, used to align copied audio to decoded video timestamps. */
  startTime?: number;
  /** Container format names ffprobe reports, comma separated. */
  formatName?: string;
  videoStartTime?: number;
  /** The video track's native duration in the MOV family, before any fallback estimates. */
  movDuration?: number;
  /** Position of the video stream in the file, for ffmpeg's -map, and how many moving pictures the file holds. */
  streamIndex: number;
  videoStreams: number;
  /** Container track ID of the selected video stream, when the format reports a numeric ID. */
  videoTrackId?: number;
  /** Codec of the first audio stream ('' when there is none). */
  audioCodec: string;
  /** Audio codecs in the order mapped by ffmpeg's 1:a selector. */
  audioCodecs?: string[];
  /** Display rotation in degrees from the stream's display matrix (ffmpeg applies it when decoding). */
  rotation: number;
}

function ratio(s: string | undefined): number {
  if (!s) return 0;
  const [a, b] = s.split('/').map(Number);
  return b ? a / b : a || 0;
}

/** Pixel formats with an alpha channel, as ffmpeg names them. */
const ALPHA_FORMAT = /^(?:yuva|rgba|bgra|argb|abgr|gbrap|ya\d|vuya|ayuv|pal8)/;

// ffmpeg reads a colon before the first slash as a protocol, and a leading dash as an option. Make every relative
// local name explicit; the name in messages stays the one the caller gave.
export function localPath(file: string, platform: NodeJS.Platform = process.platform): string {
  if (file.startsWith('./') || file.startsWith('../') || file.startsWith('.\\') || file.startsWith('..\\')) return file;
  if (platform === 'win32' && /^[a-z]:(?![\\/])/i.test(file)) return file;
  if (posix.isAbsolute(file) || win32.isAbsolute(file)) return file;
  return `./${file}`;
}

function probeErrorTail(file: string, stderr: string): string {
  const tail = stderr.trim().split('\n').pop() ?? '';
  const local = localPath(file);
  return local.startsWith('./') && !file.startsWith('./') ? tail.split(local).join(file) : tail;
}

export function probe(file: string): Probe {
  requireFfmpeg();
  const r = spawnSync(
    bin('ffprobe'),
    ['-v', 'error', '-show_entries', 'stream=index,id,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,nb_frames,duration,start_time,pix_fmt,color_transfer,color_primaries,color_space,color_range,sample_aspect_ratio,field_order:stream_disposition=default,attached_pic:stream_side_data_list:stream_tags=rotate,DURATION,alpha_mode:format=duration,start_time,format_name:format_tags=encoder,ENCODER', '-of', 'json', localPath(file)],
    { encoding: 'utf8', maxBuffer: 16 << 20 },
  );
  if (r.error) throw notStarted(r.error);
  if (r.status !== 0) throw new Error(`ffprobe could not read ${file}: ${probeErrorTail(file, r.stderr || '')}`);
  const j = JSON.parse(r.stdout);
  const formatNames = String(j.format?.format_name ?? '').split(',');
  const animatedWebp = formatNames.includes('webp_anim') || (j.streams || []).some((s: { codec_name?: string }) => s.codec_name === 'webp_anim');
  if (animatedWebp) throw new Error(ANIMATED_WEBP_NOT_CHECKED);
  // A cover picture is not the video. Among several streams players show the default one; an animated AVIF also holds
  // its first picture as a stream of one frame.
  const videos = (j.streams || []).filter((s: { codec_type: string; disposition?: { attached_pic?: number } }) =>
    s.codec_type === 'video' && !s.disposition?.attached_pic);
  const moving = videos.filter((s: { nb_frames?: string }) => s.nb_frames !== '1');
  const pool = moving.length ? moving : videos;
  const v = pool.find((s: { disposition?: { default?: number } }) => s.disposition?.default) ?? pool[0];
  if (!v) throw new NoVideoStreamError(`${file} has no video stream`);
  if (!(v.width > 0 && v.height > 0)) throw new Error(`the picture size of ${file} could not be read; try a newer ffmpeg`);
  const fps = ratio(v.avg_frame_rate) || ratio(v.r_frame_rate) || 30;
  const sideRot = (v.side_data_list || []).find((d: { rotation?: number }) => typeof d.rotation === 'number')?.rotation;
  const rotation = Number(sideRot ?? v.tags?.rotate ?? 0) || 0;
  // ffmpeg rotates frames while decoding, so a quarter turn swaps the picture's width and height
  const quarter = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const pixelAspect = ratio(String(v.sample_aspect_ratio ?? '').replace(':', '/')) || 1;
  const shownWidth = Math.max(1, Math.round(v.width * pixelAspect));
  const audioCodecs = (j.streams || []).filter((s: { codec_type: string }) => s.codec_type === 'audio')
    .map((s: { codec_name?: string }) => s.codec_name ?? '');
  const hasAudio = audioCodecs.length > 0;
  const frames = v.nb_frames ? Number(v.nb_frames) : null;
  const videoStartTime = Number(v.start_time) || 0;
  // ffmpeg's Matroska muxer writes the track's end on the container clock in DURATION.
  const tag = /^(\d+):(\d+):([\d.]+)$/.exec(String(v.tags?.DURATION ?? ''));
  const tagDuration = tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) : NaN;
  const formatEncoder = j.format?.tags?.ENCODER ?? j.format?.tags?.encoder;
  const ffmpegMatroska = j.format?.format_name?.includes('matroska') && /^Lavf/.test(formatEncoder ?? '');
  const movFormat = formatNames.includes('mov');
  const rawTrackId = v.id !== undefined ? Number(v.id) : NaN;
  const videoTrackId = Number.isInteger(rawTrackId) && rawTrackId > 0 ? rawTrackId : undefined;
  const taggedDuration = ffmpegMatroska ? tagDuration - videoStartTime : tagDuration;
  // ffprobe can report the longer container duration on each stream when Matroska lacks a native stream length.
  let streamDuration = ffmpegMatroska && taggedDuration > 0 ? taggedDuration : Number(v.duration);
  let mp4StructureResult: ReturnType<typeof mp4Structure> | undefined;
  // In a fragmented MOV or MP4 whose opening moov describes no samples, ffmpeg can report the end of
  // the decode or presentation timeline as the stream duration, not the length of the media. Whether it
  // does depends on the ffmpeg version and on the file, so the version is never used here. Instead the
  // file's own sample table decides: a clock start is subtracted only when the excess over the declared
  // sample durations equals that start within one frame, with the first decode time tried first. A missing
  // or unproven part leaves ffprobe's length unchanged, so an index or a movie header that promises
  // missing media cannot be hidden by the correction.
  let mp4CoverageResult: ReturnType<typeof mp4VideoSampleCoverage> | undefined;
  if (movFormat && videoStartTime > 0 && Number.isFinite(streamDuration) && streamDuration > videoStartTime) {
    mp4StructureResult = mp4Structure(file);
    if (mp4StructureResult.fragmented && mp4StructureResult.complete) {
      mp4CoverageResult = mp4VideoSampleCoverage(file, videoTrackId);
      const sampleDuration = mp4CoverageResult?.sampleDuration ?? 0;
      const firstDecodeTime = mp4CoverageResult?.firstDecodeTime ?? null;
      const frame = fps > 0 ? 1 / fps : 0.001;
      const promisedEnd = mp4CoverageResult?.promisedEnd ?? null;
      const decodeEnd = firstDecodeTime !== null ? firstDecodeTime + sampleDuration : 0;
      const promisesMore = promisedEnd !== null && decodeEnd > 0 && promisedEnd > decodeEnd + frame;
      const excess = streamDuration - sampleDuration;
      let clockStart: number | null = null;
      if (firstDecodeTime !== null && Math.abs(excess - firstDecodeTime) <= frame) clockStart = firstDecodeTime;
      else if (Math.abs(excess - videoStartTime) <= frame) clockStart = videoStartTime;
      if (sampleDuration > 0 && firstDecodeTime !== null && !promisesMore && clockStart !== null && streamDuration > sampleDuration) {
        streamDuration = Math.max(streamDuration - clockStart, sampleDuration);
      }
    }
  }
  const movDuration = movFormat && Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : undefined;
  const videoDuration =
    Number.isFinite(streamDuration) && streamDuration > 0
      ? streamDuration
      : Number.isFinite(taggedDuration) && taggedDuration > 0
        ? taggedDuration
        : frames && fps
          ? frames / fps
          : !hasAudio && Number(j.format?.duration) > 0
            ? Number(j.format.duration)
            : null;
  const containerStartTime = Number(j.format?.start_time);
  const out: Probe = {
    width: quarter ? v.height : shownWidth,
    height: quarter ? shownWidth : v.height,
    pixelAspect,
    rotation,
    fps,
    interlaced: /^(?:tt|bb|tb|bt)$/.test(v.field_order ?? ''),
    duration: Number(v.duration || j.format?.duration || 0),
    videoDuration,
    frames,
    codec: v.codec_name || '',
    pixFmt: v.pix_fmt || '',
    transfer: v.color_transfer || '',
    primaries: v.color_primaries || '',
    matrix: /^(?:unknown|unspecified|reserved)?$/.test(v.color_space ?? '') ? '' : v.color_space,
    range: /^(?:unknown|unspecified|reserved)?$/.test(v.color_range ?? '') ? '' : v.color_range,
    alpha: ALPHA_FORMAT.test(v.pix_fmt ?? '') || v.tags?.alpha_mode === '1',
    hasAudio,
    formatName: String(j.format?.format_name ?? ''),
    startTime: Number.isFinite(containerStartTime) ? containerStartTime : undefined,
    videoStartTime,
    movDuration,
    streamIndex: v.index ?? 0,
    videoStreams: pool.length,
    videoTrackId,
    audioCodec: audioCodecs[0] ?? '',
    audioCodecs,
  };
  if (mp4StructureResult) probeMp4Structures.set(out, mp4StructureResult);
  if (mp4CoverageResult !== undefined) probeMp4Coverages.set(out, mp4CoverageResult);
  return out;
}

export interface DecodedFrame {
  data: Uint8Array;
  /** HDR video only: the light of each pixel for the BT.1702 rule (see flashSteps). */
  steps?: Float32Array;
  t: number;
  /** Presentation time relative to the input container, before subtracting the first video timestamp. */
  sourceTime: number;
}

/** What a decode run found besides frames: filled in as decoding goes, final once the generator has ended. */
export interface DecodeStatus {
  frames: number;
  lastT: number;
  /** Whether a constant-rate encode would change frame placement or the final hold. */
  variableTiming?: boolean;
  /** A frame at or beyond this limit was left out, even if the file stated no duration. */
  cappedAt?: number;
  /**
   * End of the last frame read (its timestamp plus its own duration, from showinfo), or null when ffmpeg did not
   * give the duration (ffmpeg before 6.0, or a frame without one).
   */
  lastEnd: number | null;
  /** A fragmented MP4 can state the frame count of only the fragments that were read. */
  fragmentedMp4?: boolean;
  /** The fragmented MP4 file ends inside a top level box. */
  truncatedMp4?: boolean;
  /** ffmpeg passed through the times of an MP4 but left out its final zero length picture. */
  zeroLengthFinalMp4?: { declared: number; read: number };
  /** ffmpeg exit code (null until it has exited). */
  exitCode: number | null;
  /** Decoder or demuxer errors ffmpeg reported (damaged or missing data). */
  errors: string[];
  /** Whether a pixel was see-through, so the background showed. */
  transparent?: boolean;
}

const FAULT = '(?:Decoding error|Invalid data found|partial file|File ended prematurely|corrupt|error while decoding|concealing|Invalid NAL|missing picture|invalid as first byte of an EBML number|exceeds max length|exceeds containing master element|Invalid length|unknown length, yet|for which no syntax for parsing|Unknown-sized element|considered as invalid data|Invalid element\\s*$|\\bRead error|Error parsing frame sizes|Error parsing a (?:wavpack|prores) block)';
/**
 * ffmpeg's own error lines: they start with a component tag like `[h264 @ 0x...]` (or, in ffmpeg 4.x, with
 * "Error while decoding"). Other stderr lines (input name, metadata) are never matched, whatever they contain.
 */
const DECODE_ERROR = new RegExp(`^(?:(?:\\[[^\\]]+\\]\\s*)+.*${FAULT}|Error while decoding)`, 'i');
/**
 * Up to ffmpeg 8.0 showinfo writes the line of a frame first and its line break after that. An error of another thread
 * can come in between. It then ends that line, without its component tag.
 */
const JOINED_ERROR = new RegExp(`^\\[Parsed_showinfo[^\\]]*\\].*?\\btype:\\S (?=\\S)(.*${FAULT}.*)`, 'i');

let vpxCache: string | undefined;
/** ffmpeg's own VP8 and VP9 decoders drop the alpha layer of a WebM file; libvpx reads it. */
export function vpxDecoder(codec: string): string | null {
  vpxCache ??= spawnSync(bin('ffmpeg'), ['-hide_banner', '-decoders'], { encoding: 'utf8' }).stdout ?? '';
  const name = codec === 'vp9' ? 'libvpx-vp9' : 'libvpx';
  return new RegExp(`\\s${name}\\s`).test(vpxCache) ? name : null;
}

/** The colour matrix to read YUV with when the file names none: BT.709 for HD (ffmpeg would take BT.601 for any size). */
function inputMatrix(info: Probe, hdr: boolean): string {
  if (info.matrix) return '';
  if (hdr || info.primaries === 'bt2020') return ':in_color_matrix=bt2020';
  return info.primaries === 'bt709' || Math.min(info.width, info.height) >= 720 ? ':in_color_matrix=bt709' : '';
}

export interface OutputColor {
  /** ffmpeg names for the output stream and for swscale's RGB to YUV conversion. */
  matrix: string;
  /** Name swscale understands for the same matrix (BT.470BG and BT.2020NC are aliases there). */
  scaleMatrix: string;
  primaries: string;
  transfer: string;
  range: 'tv' | 'pc';
  /** Labels not passed to the encoder because its option parser has no name for them. */
  omitted: string[];
  /** True when the chosen pixels are limited range but the container cannot carry a range label. */
  rangeUnlabeled?: boolean;
  /** Plain report text: what was written, and what had to be chosen. */
  note: string;
  /** The part of `note` after its first sentence, for a report checked against the written file. */
  explanation: string;
}

const BT601_MATRIX = new Set(['smpte170m', 'bt470bg']);
const YUV_MATRICES = new Set(['bt709', 'smpte170m', 'bt470bg', 'bt2020nc']);

function namedColor(value: string): string {
  return /^(?:unknown|unspecified|reserved)?$/.test(value) ? '' : value;
}

function defaultPrimaries(matrix: string): string {
  if (matrix === 'bt470bg') return 'bt470bg';
  if (matrix === 'smpte170m') return 'smpte170m';
  return 'bt709';
}

function defaultTransfer(matrix: string): string {
  return BT601_MATRIX.has(matrix) ? 'smpte170m' : 'bt709';
}

export function colorName(value: string, transfer = false): string {
  if (transfer && value === 'bt470m') return 'gamma 2.2';
  if (transfer && value === 'bt470bg') return 'gamma 2.8';
  return ({
    bt709: 'BT.709',
    bt470m: 'BT.470 M',
    smpte170m: 'BT.601 (SMPTE 170M)',
    bt470bg: 'BT.601 (BT.470BG)',
    bt2020nc: 'BT.2020 non-constant luminance',
    bt2020: 'BT.2020',
    smpte432: 'Display P3',
    'iec61966-2-1': 'sRGB',
    gamma22: 'gamma 2.2',
    gamma28: 'gamma 2.8',
  } as Record<string, string>)[value] ?? value;
}

/**
 * ffprobe's colour words checked against ffmpeg's encoder in 4.4, 6.1 and 8. The encoder takes every
 * primaries word ffprobe prints. Transfer is the one family whose spellings differ: ffprobe names the
 * standards (bt470m, bt470bg), while ffmpeg 4.4 through 8 name the same curves gamma22 and gamma28.
 * Matrix support is narrower in ffmpeg 8's MPEG-4 encoder, so only the YUV matrices this program can
 * choose are passed; every other source matrix is normalized before encoding. A future word outside
 * these tables is left out rather than passed to a parser that would reject the whole encode.
 */
const ENCODER_PRIMARIES: Record<string, string> = {
  bt709: 'bt709', bt470m: 'bt470m', bt470bg: 'bt470bg', smpte170m: 'smpte170m', smpte240m: 'smpte240m',
  film: 'film', bt2020: 'bt2020', smpte428: 'smpte428', smpte431: 'smpte431', smpte432: 'smpte432',
  ebu3213: 'ebu3213', 'jedec-p22': 'jedec-p22',
};
const ENCODER_TRANSFER: Record<string, string> = {
  bt709: 'bt709', bt470m: 'gamma22', bt470bg: 'gamma28', smpte170m: 'smpte170m', smpte240m: 'smpte240m',
  linear: 'linear', log100: 'log100', log: 'log', log316: 'log316', log_sqrt: 'log_sqrt',
  'iec61966-2-4': 'iec61966-2-4', bt1361e: 'bt1361e', 'iec61966-2-1': 'iec61966-2-1',
  'bt2020-10': 'bt2020-10', 'bt2020-12': 'bt2020-12', smpte2084: 'smpte2084', smpte428: 'smpte428',
  'arib-std-b67': 'arib-std-b67',
};
const ENCODER_MATRIX = new Set(['bt709', 'bt470bg', 'smpte170m', 'bt2020nc']);

const H264_PRIMARIES: Record<string, number> = {
  bt709: 1, bt470m: 4, bt470bg: 5, smpte170m: 6, smpte240m: 7, film: 8, bt2020: 9,
  smpte428: 10, smpte431: 11, smpte432: 12, ebu3213: 22, 'jedec-p22': 22,
};
const H264_TRANSFER: Record<string, number> = {
  bt709: 1, bt470m: 4, gamma22: 4, bt470bg: 5, gamma28: 5, smpte170m: 6, smpte240m: 7, linear: 8,
  log100: 9, log: 9, log316: 10, log_sqrt: 10, 'iec61966-2-4': 11, bt1361e: 12, 'iec61966-2-1': 13, 'bt2020-10': 14,
  'bt2020-12': 15, smpte2084: 16, smpte428: 17, 'arib-std-b67': 18,
};
const H264_MATRIX: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020nc: 9 };

function h264ColorArgs(color: OutputColor): string | null {
  const primaries = H264_PRIMARIES[color.primaries];
  const transfer = H264_TRANSFER[color.transfer];
  const matrix = H264_MATRIX[color.matrix];
  if (primaries === undefined || transfer === undefined || matrix === undefined) return null;
  return `h264_metadata=colour_primaries=${primaries}:transfer_characteristics=${transfer}:matrix_coefficients=${matrix}:video_full_range_flag=${color.range === 'pc' ? 1 : 0}`;
}

let x264EncoderCache: boolean | undefined;

/** Whether this ffmpeg has a libx264 encoder. Encoder detection is needed by both colour and codec choices. */
function hasX264Encoder(): boolean {
  x264EncoderCache ??= spawnSync(bin('ffmpeg'), ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264') ?? false;
  return x264EncoderCache;
}

/**
 * Colour labels for a reduced flash video. The filter works on RGB pictures, so the encoder converts them back to
 * YUV with the same matrix it writes into the file. HDR and wide gamut input has already been converted to sRGB for
 * the screen; its output is honestly labelled as sRGB, not as the source's wider or brighter colour space.
 */
export function fixedOutputColor(info: Probe, opts: { out?: string; x264?: boolean } = {}): OutputColor {
  const sourceFullRange = info.range === 'pc' || /^yuvj/.test(info.pixFmt);
  let range: 'tv' | 'pc' = sourceFullRange ? 'pc' : 'tv';
  const x264 = opts.x264 ?? hasX264Encoder();
  // MOV and M4V hold no range in their nclc colour atom, and unlike H.264 the MPEG-4 Part 2 bitstream carries
  // none. Writing full range there makes every reader guess limited range and stretches the contrast. Write
  // limited range instead: the labels are truthful and the displayed levels stay the same.
  const movFamily = /\.(?:mov|m4v)$/i.test(opts.out ?? '');
  const movKind = opts.out?.toLowerCase().endsWith('.m4v') ? 'M4V' : 'MOV';
  const fullRangeLimitedForMov = sourceFullRange && !x264 && movFamily;
  if (fullRangeLimitedForMov) range = 'tv';
  const hd = Math.min(info.width, info.height) >= 720;
  const sourceMatrix = namedColor(info.matrix);
  const sourcePrimaries = namedColor(info.primaries);
  const sourceTransfer = namedColor(info.transfer);
  const hdr = /^(?:smpte2084|arib-std-b67)$/.test(sourceTransfer);
  const wide = /^(?:bt2020|smpte432)$/.test(sourcePrimaries);
  const sizeChoice = sourcePrimaries === 'bt709' || hd ? 'bt709' : 'smpte170m';
  const matrix = hdr || wide ? 'bt709' : YUV_MATRICES.has(sourceMatrix) ? sourceMatrix : sizeChoice;
  const wantedPrimaries = hdr || wide ? 'bt709' : sourcePrimaries || defaultPrimaries(matrix);
  const wantedTransfer = hdr || wide ? 'iec61966-2-1' : sourceTransfer || defaultTransfer(matrix);
  const omitted: string[] = [];
  const primaries = ENCODER_PRIMARIES[wantedPrimaries] ? wantedPrimaries : '';
  const transfer = ENCODER_TRANSFER[wantedTransfer] ? wantedTransfer : '';
  if (wantedPrimaries && !primaries) omitted.push(`primaries label ${wantedPrimaries}`);
  if (wantedTransfer && !transfer) omitted.push(`transfer label ${wantedTransfer}`);
  const written = `Colour written as ${colorName(matrix)} matrix, ${colorName(primaries || wantedPrimaries)} primaries, ${colorName(transfer || wantedTransfer, true)} transfer, ${range === 'pc' ? 'full' : 'limited'} range.`;
  let explanation: string;
  if (hdr) {
    explanation = `The ${sourceTransfer === 'smpte2084' ? 'PQ' : 'HLG'} source was converted to sRGB before filtering, so the output is SDR and does not keep the HDR transfer.`;
  } else if (wide) {
    explanation = `The ${colorName(sourcePrimaries)} source was converted to sRGB before filtering, so the output does not keep the wider primaries.`;
  } else if (!sourceMatrix || sourceMatrix === 'gbr') {
    const kind = sourceMatrix === 'gbr' ? 'RGB video has no YUV matrix' : 'the source named no colour matrix';
    explanation = `Since ${kind}, ${colorName(matrix)} was chosen for ${hd ? 'HD' : 'SD'} as players do.`;
  } else if (!YUV_MATRICES.has(sourceMatrix)) {
    explanation = `The source matrix ${sourceMatrix} is not kept, so ${colorName(matrix)} was chosen for ${hd ? 'HD' : 'SD'} and the conversion matches the label.`;
  } else if (!sourcePrimaries || !sourceTransfer || !info.range) {
    explanation = `Missing colour labels were filled in for the source's matrix and size.`;
  } else {
    explanation = fullRangeLimitedForMov ? `The other labels match the source.` : `The labels match the source.`;
  }
  if (fullRangeLimitedForMov) {
    explanation += ` The source is full range, but this encoder and ${movKind} container cannot label full range in a way players can read, so the copy's pixel values are limited range to keep the displayed levels even though the container carries no range label.`;
  }
  if (omitted.length) {
    explanation += ` The ${omitted.join(' and ')} ${omitted.length === 1 ? 'was' : 'were'} left out because this ffmpeg has no encoder option word for ${omitted.length === 1 ? 'it' : 'them'}.`;
  }
  const scaleMatrix = matrix === 'bt470bg' ? 'smpte170m' : matrix === 'bt2020nc' ? 'bt2020' : matrix;
  return { matrix, scaleMatrix, primaries, transfer, range, omitted, ...(fullRangeLimitedForMov && { rangeUnlabeled: true }), note: `${written} ${explanation}`, explanation };
}

/** Decode one frame of a finished video exactly as ffmpeg reads it, as RGB. Null means no frame could be read. */
export function firstFrameRgb(file: string): Uint8Array | null {
  const r = spawnSync(bin('ffmpeg'), [
    '-hide_banner', '-nostdin', '-v', 'error', '-i', localPath(file),
    '-map', '0:v:0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { maxBuffer: 64 << 20 });
  return r.status === 0 && r.stdout.length >= 3 ? new Uint8Array(r.stdout) : null;
}

/** The first decoded picture's own time on the input container clock, or undefined when ffmpeg does not say it. */
export function firstPictureContainerTime(file: string, info: Probe): number | undefined {
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info'];
  const vpx = info.alpha && /^vp[89]$/.test(info.codec) ? vpxDecoder(info.codec) : null;
  if (vpx) args.push('-c:v', vpx);
  args.push(
    '-copyts', '-i', localPath(file),
    '-map', `0:${info.streamIndex}`,
    '-vf', 'showinfo',
    '-frames:v', '1',
    '-f', 'null', '-',
  );
  const r = spawnSync(bin('ffmpeg'), args, { encoding: 'utf8', maxBuffer: 4 << 20, timeout: 10000, killSignal: 'SIGKILL', env: { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' } });
  if (r.status !== 0) return undefined;
  // Only showinfo's own lines: a title or file name can hold the same words.
  const m = /^\[Parsed_showinfo.*?\bpts:\s*(\S+)\s+pts_time:\s*([-+eE\d.]+)/m.exec(r.stderr ?? '');
  if (!m) return undefined;
  // Older ffmpeg rounds pts_time to six digits, which is up to 0.05 s off after hours on a transport stream's clock.
  const base = /^\[Parsed_showinfo.*?\bconfig in time_base:\s*(\d+\/\d+)/m.exec(r.stderr ?? '');
  const timeBase = base ? ratio(base[1]) : 0;
  const time = timeBase ? Number(m[1]) * timeBase : Number(m[2]);
  return Number.isFinite(time) ? time : undefined;
}

/** The first and last packet times of a video that is not an MP4 file, and how many packets it has. */
function lastPacketTiming(file: string, info: Probe): { start: number; pts: number; duration: number; packets: number } | null {
  if (info.videoDuration === null) return null;
  const r = spawnSync(bin('ffprobe'), [
    '-v', 'error', '-select_streams', String(info.streamIndex),
    '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', localPath(file),
  ], { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) return null;
  let startPts = Infinity;
  let lastPts = -Infinity;
  let duration = 0;
  let packets = 0;
  for (const line of (r.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    packets++;
    const [pts, hold] = line.split(',').map(Number.parseFloat);
    if (Number.isFinite(pts)) {
      if (pts < startPts) startPts = pts;
      if (pts > lastPts) {
        lastPts = pts;
        duration = hold > 0 ? hold : 0;
      }
    }
  }
  return Number.isFinite(startPts) && Number.isFinite(lastPts) && duration > 0 ? { start: startPts, pts: lastPts, duration, packets } : null;
}

/**
 * Decodes a video to 8 bit sRGB frames at `width` x `height` with presentation timestamps (seconds, from showinfo).
 * Frames keep their own timing (variable frame rate is preserved). With `reuse` one buffer is rewritten for every
 * frame, so the caller must not keep it.
 */
export async function* decodeVideo(
  file: string,
  width: number,
  height: number,
  opts: { info: Probe; maxSeconds?: number; status?: DecodeStatus; background?: [number, number, number]; reuse?: boolean; crop?: CropInfo },
): AsyncGenerator<DecodedFrame> {
  requireFfmpeg();
  const status = opts.status ?? { frames: 0, lastT: 0, lastEnd: null, exitCode: null, errors: [] };
  const { info } = opts;
  const fps = info.fps > 0 ? info.fps : 30;
  const toSrgb = srgbConverter(info.transfer, info.primaries, opts.background ?? [255, 255, 255]);
  const channels = info.alpha ? 4 : 3;
  const format = toSrgb ? (info.alpha ? 'rgba64le' : 'rgb48le') : info.alpha ? 'rgba' : 'rgb24';
  // The progress line ends without a line break, so an error printed after it would not be recognised.
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info'];
  const vpx = info.alpha && /^vp[89]$/.test(info.codec) ? vpxDecoder(info.codec) : null;
  if (vpx) args.push('-c:v', vpx);
  args.push('-i', localPath(file));
  const matrix = inputMatrix(info, /^(?:smpte2084|arib-std-b67)$/.test(info.transfer));
  // ffmpeg 8.0 reads the colour planes of 4:2:0 video wrong when it writes 16 bits, the filter is area and the height
  // stays the same: red becomes pink, and a red flash is missed. Bicubic reads them right in every version, and at the
  // same size it only changes how colour is spread between pixels. Any other size is scaled after that.
  const planes = (w: string | number, h: string | number, kept: boolean) =>
    toSrgb && kept && /420|^p01[026]/.test(info.pixFmt)
      ? `scale=iw:ih:flags=bicubic${matrix},format=${format},scale=${w}:${h}:flags=area`
      : `scale=${w}:${h}:flags=area${matrix}`;
  // A crop is named in the picture as shown: rotation and non square pixels are normalised first, then the
  // rectangle is cut exactly (odd positions included) and only that part is scaled to the size being screened.
  // It is cut from RGB: from an odd x, ffmpeg's crop reads the colour planes of 10 bit YUV from half a sample.
  const filters = opts.crop
    ? `${planes(info.width, info.height, true)},format=${format},crop=w=${opts.crop.width}:h=${opts.crop.height}:x=${opts.crop.x}:y=${opts.crop.y}:exact=1,scale=${width}:${height}:flags=area,showinfo=checksum=0`
    : `${planes(width, height, height === info.height)},showinfo=checksum=0`;
  args.push(
    '-map', `0:${info.streamIndex}`,
    '-vf', filters,
    ...passthroughArgs(),
    '-f', 'rawvideo', '-pix_fmt', format, 'pipe:1',
  );
  const p = spawn(bin('ffmpeg'), args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let startError: Error | undefined;
  p.on('error', (e) => (startError ??= e));
  const frameBytes = width * height * channels * (toSrgb ? 2 : 1);
  const times: number[] = [];
  const durations: number[] = [];
  let timeBase = 0;
  let errTail = '';
  let errBuf = '';
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (s: string) => {
    errBuf += s;
    let nl: number;
    while ((nl = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, nl);
      errBuf = errBuf.slice(nl + 1);
      const base = /Parsed_showinfo.*config in time_base:\s*(\d+\/\d+)/.exec(line);
      if (base) timeBase = ratio(base[1]);
      const m = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*(\S+)\s+pts_time:\s*(\S+)/.exec(line);
      if (m) {
        times.push(timeBase ? Number(m[1]) * timeBase : Number(m[2]));
        const d = /\bduration:\s*(\d+)\s+duration_time:\s*([+eE\d.]+)/.exec(line);
        durations.push(d ? (timeBase ? Number(d[1]) * timeBase : Number(d[2])) : NaN);
      }
      const message = m ? JOINED_ERROR.exec(line)?.[1] : line;
      if (message?.trim()) {
        errTail = message;
        if ((m || DECODE_ERROR.test(message)) && status.errors.length < 20) status.errors.push(message.trim());
      }
    }
  });
  const exit = new Promise<number>((res) => p.on('close', (code) => res(code ?? 1)));
  let frame: Uint8Array | null = null;
  let have = 0;
  let index = 0;
  let firstPts: number | null = null;
  let lastPts: number | null = null;
  const waitTime = async (i: number): Promise<number | undefined> => {
    for (let k = 0; k < 200 && times.length <= i; k++) await new Promise((r) => setTimeout(r, 5));
    return times[i];
  };
  for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
    for (let at = 0; at < chunk.length;) {
      frame ??= new Uint8Array(frameBytes);
      const part = chunk.subarray(at, at + frameBytes - have);
      frame.set(part, have);
      at += part.length;
      have += part.length;
      if (have < frameBytes) break;
      let data: Uint8Array = frame;
      if (!opts.reuse) frame = null;
      have = 0;
      let steps: Float32Array | undefined;
      if (toSrgb) ({ rgb: data, steps } = toSrgb(new Uint16Array(data.buffer), channels));
      if (info.alpha) {
        const flat = flatten(data, opts.background ?? [255, 255, 255]);
        data = flat.rgb;
        if (flat.transparent) status.transparent = true;
      }
      let t = await waitTime(index);
      if (t === undefined || !Number.isFinite(t)) t = lastPts === null ? 0 : lastPts + 1 / fps;
      lastPts = t;
      if (firstPts === null) firstPts = t;
      const relative = t - firstPts;
      // Read one frame past the limit so a recording with no stated length can still be
      // distinguished from one that ended naturally. Measure from the first video frame.
      if (opts.maxSeconds && relative >= opts.maxSeconds) {
        status.cappedAt = opts.maxSeconds;
        p.kill();
        p.stdout.destroy();
        status.exitCode = await exit;
        return;
      }
      // Container clocks can round a genuinely constant cadence by one tick (notably 1 ms in Matroska).
      const tolerance = Math.max(1e-6, Math.min(timeBase, 0.001));
      const own = durations[index];
      if (Math.abs(relative - index / fps) > tolerance || Math.abs(firstPts) > 1e-6 ||
          (Number.isFinite(own) && own > 0 && Math.abs(own - 1 / fps) > tolerance)) {
        status.variableTiming = true;
      }
      status.frames = ++index;
      status.lastT = relative;
      status.lastEnd = Number.isFinite(own) && own > 0 ? relative + own : null;
      yield { data, steps, t: relative, sourceTime: t };
    }
  }
  const code = await exit;
  status.exitCode = code;
  if (startError && index === 0) throw notStarted(startError);
  if (code !== 0 && index === 0) throw new Error(`ffmpeg could not decode ${file}: ${errTail}`);
  if (code !== 0) status.errors.push(`ffmpeg stopped with exit code ${code}: ${errTail.trim()}`);
  if (info.movDuration !== undefined) {
    const structure = probeMp4Structures.get(info) ?? mp4Structure(file);
    if (structure.fragmented && status.lastEnd === null) status.fragmentedMp4 = true;
    // An incomplete structure result is only returned on positive proof: fragment boxes in a file
    // that declares fragments, or a segment index whose own references reach past EOF.
    if (!structure.complete) status.truncatedMp4 = true;
  }
  // Older ffmpeg MOV/MP4 demuxers can shorten or clamp the last packet's duration on tracks with
  // edit lists (start offsets) or fragmented MP4s. When decoding finished cleanly and every sample
  // in the container was read, use the last sample's declared duration from stts/trun instead.
  // A reached length limit returns from the loop above; an unused limit must not disable this recovery.
  // The same table also names the zero length final packet ffmpeg 7.1 can write. ffmpeg's passthrough
  // output drops that packet when the earlier times are uneven, without an error and without a cut file.
  if (code === 0 && status.errors.length === 0 && index > 0 && info.movDuration !== undefined) {
    const coverage = mp4Coverage(file, info);
    if (coverage && coverage.samples === index && coverage.lastDuration > 0 &&
        (status.lastEnd === null || status.lastEnd + 1e-6 < info.movDuration)) {
      const containerEnd = Math.min(status.lastT + coverage.lastDuration, info.movDuration);
      if (status.lastEnd === null || containerEnd > status.lastEnd) {
        status.lastEnd = containerEnd;
      }
    }
    if (coverage && !coverage.fragmented && coverage.visibleSamples !== null &&
        coverage.decodeLastDuration === 0 && coverage.visibleSamples - index === 1) {
      status.zeroLengthFinalMp4 = { declared: coverage.visibleSamples, read: index };
    }
  }
  if (code === 0 && status.errors.length === 0 && index > 0 &&
      info.movDuration === undefined && info.videoDuration !== null &&
      (status.lastEnd === null || status.lastEnd + 1e-6 < info.videoDuration)) {
    const version = ffmpegVersion();
    if (version && version[0] < 7) {
      const timing = lastPacketTiming(file, info);
      if (timing && timing.packets === index) {
        const end = timing.start + info.videoDuration;
        if (timing.pts + timing.duration >= end - 0.001) {
          const containerEnd = Math.min(status.lastT + timing.duration, info.videoDuration);
          if (status.lastEnd === null || containerEnd > status.lastEnd) {
            status.lastEnd = containerEnd;
          }
        }
      }
    }
  }
}

const MP4_AUDIO = new Set(['aac', 'mp3', 'alac', 'ac3', 'eac3']);

export interface Encoder {
  write(frame: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

const GIF_PALETTE = 'split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a';

/** GIF frames have individual delays in hundredths of a second. Keep one picture per input frame. */
export function encodeTimedGif(out: string, width: number, height: number, delays: number[], loop: number): Encoder {
  requireFfmpeg();
  const encoder = startEncoder([
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'matroska', '-i', 'pipe:0',
    '-vf', GIF_PALETTE, ...passthroughArgs(), '-enc_time_base', '1/100',
    '-loop', String(loop), '-final_delay', String(Math.round(delays[delays.length - 1] * 100)), localPath(out),
  ], out);
  let tick = 0;
  let index = 0;
  return {
    async write(frame) {
      if (!index) await encoder.write(timedRgbHeader(width, height));
      const hold = Math.round(delays[index++] * TICKS_PER_SECOND);
      await encoder.write(timedRgbFrameHeader(frame.length, tick, hold));
      await encoder.write(frame);
      tick += hold;
    },
    close: encoder.close,
  };
}

/** Encodes rgb24 frames at a constant frame rate. `.gif` outputs use a generated palette. */
export function encodeVideo(
  out: string,
  width: number,
  height: number,
  fps: number,
  opts: { audioFrom?: string; audioCodec?: string; audioCodecs?: string[]; loop?: number; color?: OutputColor } = {},
): Encoder {
  requireFfmpeg();
  const gif = out.toLowerCase().endsWith('.gif');
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0'];
  if (gif) {
    // GIF muxer: -loop 0 loops forever, -1 plays once, n repeats n times
    args.push('-vf', GIF_PALETTE, '-loop', String(opts.loop ?? 0), localPath(out));
  } else {
    args.push(...videoOutputArgs(out, opts));
  }
  return startEncoder(args, out);
}

function filterPrimaries(primaries: string): string {
  // ffmpeg's setparams filter names EBU Tech. 3213-E primaries after the equivalent JEDEC P22 phosphors.
  return primaries === 'ebu3213' ? 'jedec-p22' : primaries;
}

function videoOutputArgs(
  out: string,
  opts: { audioFrom?: string; audioCodec?: string; audioCodecs?: string[]; audioOffset?: number; timed?: boolean; color?: OutputColor },
): string[] {
  const args: string[] = [];
  // Copy audio when MP4 supports its codec, otherwise re-encode to AAC.
  if (opts.audioFrom) {
    if (opts.audioOffset) args.push('-itsoffset', String(opts.audioOffset));
    args.push('-i', localPath(opts.audioFrom), '-map', '0:v', '-map', '1:a?');
    const codecs = opts.audioCodecs ?? [opts.audioCodec ?? ''];
    for (const [i, codec] of codecs.entries()) {
      const stream = opts.audioCodecs ? `:a:${i}` : ':a';
      if (MP4_AUDIO.has(codec)) args.push(`-c${stream}`, 'copy');
      else args.push(`-c${stream}`, 'aac', `-b${stream}`, '192k');
    }
  }
  const x264 = hasX264Encoder();
  if (x264) args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '16');
  else args.push('-c:v', 'mpeg4', '-q:v', '2');
  if (opts.timed) {
    // MPEG-4 Part 2 needs a denominator below 65536. With no B-frames, the last sample can carry its own duration.
    args.push(...passthroughArgs(), '-enc_time_base', x264 ? `1/${TICKS_PER_SECOND}` : '1/60000', '-bf', '0');
  }
  if (opts.color) {
    if (ENCODER_MATRIX.has(opts.color.matrix)) args.push('-colorspace', opts.color.matrix);
    const primaries = ENCODER_PRIMARIES[opts.color.primaries];
    const transfer = ENCODER_TRANSFER[opts.color.transfer];
    if (primaries) args.push('-color_primaries', primaries);
    if (transfer) args.push('-color_trc', transfer);
    args.push('-color_range', opts.color.range);
    if (x264) {
      const bitstream = h264ColorArgs(opts.color);
      if (bitstream) args.push('-bsf:v', bitstream);
    }
  }
  let filters = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  if (opts.color) {
    const params: string[] = [];
    if (ENCODER_PRIMARIES[opts.color.primaries]) params.push(`color_primaries=${filterPrimaries(opts.color.primaries)}`);
    if (ENCODER_TRANSFER[opts.color.transfer]) params.push(`color_trc=${opts.color.transfer}`);
    if (ENCODER_MATRIX.has(opts.color.matrix)) params.push(`colorspace=${opts.color.matrix}`);
    params.push(`range=${opts.color.range}`);
    filters += `,scale=out_color_matrix=${opts.color.scaleMatrix}:out_range=${opts.color.range},setparams=${params.join(':')},format=yuv420p`;
  }
  return [...args, '-pix_fmt', 'yuv420p', '-vf', filters, '-movflags', '+faststart', localPath(out)];
}

// Older ffmpeg encoders don't propagate the final block duration. Give the input track a nominal
// duration matching the last packet, which the output muxer can use for its final sample.
function legacyTrackDuration(input: string, info: Probe): number | undefined {
  const version = ffmpegVersion();
  if (!version || version[0] >= 7) return;
  if (info.movDuration !== undefined) {
    const timing = mp4LastSampleTiming(input, info.videoTrackId);
    if (timing && timing.lastDuration > 0) return Math.min(timing.lastDuration, info.movDuration);
  }
  if (info.videoDuration === null) return 1 / info.fps;
  const end = (info.videoStartTime ?? 0) + info.videoDuration;
  const r = spawnSync(bin('ffprobe'), [
    '-v', 'error', '-select_streams', String(info.streamIndex), '-read_intervals', `${Math.max(0, end - 1)}%`,
    '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', localPath(input),
  ], { encoding: 'utf8', maxBuffer: 16 << 20 });
  let lastPts = -Infinity;
  let duration = 1 / info.fps;
  for (const line of (r.stdout ?? '').split('\n')) {
    const [pts, hold] = line.split(',').map(Number);
    if (line && Number.isFinite(pts) && pts > lastPts) {
      lastPts = pts;
      if (hold > 0) duration = hold;
    }
  }
  return r.status === 0 && Number.isFinite(lastPts) && end > lastPts ? end - lastPts : duration;
}

export function encodeTimedVideo(out: string, width: number, height: number, input: string, info: Probe) {
  requireFfmpeg();
  // The video timestamps are already relative to the input start. Apply the same origin to the original audio.
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-copyts', '-f', 'matroska', '-i', 'pipe:0'];
  const nominalDuration = legacyTrackDuration(input, info);
  const encoder = startEncoder([...args, ...videoOutputArgs(out, {
    audioFrom: info.hasAudio ? input : undefined,
    audioCodec: info.audioCodec,
    audioCodecs: info.audioCodecs,
    audioOffset: -(info.startTime ?? 0),
    timed: true,
    color: fixedOutputColor(info, { out }),
  })], out);
  let last = -1;
  let pending: { frame: Uint8Array; time: number } | undefined;
  async function writeFrame(frame: Uint8Array, time: number, duration: number) {
    if (last < 0) await encoder.write(timedRgbHeader(width, height, nominalDuration));
    const tick = Math.max(last + 1, Math.round(time * TICKS_PER_SECOND));
    const hold = Math.max(1, Math.round(duration * TICKS_PER_SECOND));
    await encoder.write(timedRgbFrameHeader(frame.length, tick, hold));
    await encoder.write(frame);
    last = tick;
  }
  return {
    async write(frame: Uint8Array, time: number) {
      if (pending) await writeFrame(pending.frame, pending.time, time - pending.time);
      pending = { frame, time };
    },
    async close(finalDuration: number) {
      try {
        if (pending) await writeFrame(pending.frame, pending.time, finalDuration);
      } finally {
        await encoder.close();
      }
    },
  };
}

function startEncoder(args: string[], out: string): Encoder {
  const p = spawn(bin('ffmpeg'), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (s: string) => (err += s));
  const done = new Promise<number>((res) => p.on('close', (c) => res(c ?? 1)));
  let failed = false;
  let startError: Error | undefined;
  p.on('error', (e) => (startError ??= e));
  p.stdin.on('error', () => (failed = true));
  return {
    write(frame: Uint8Array) {
      if (startError) return Promise.reject(notStarted(startError));
      if (failed) return Promise.reject(new Error(`ffmpeg encoder stopped: ${err.trim()}`));
      return new Promise((res, rej) => {
        p.stdin.write(frame, (e) => (e ? rej(startError ? notStarted(startError) : e) : res()));
      });
    },
    async close() {
      p.stdin.end();
      const code = await done;
      if (startError) throw notStarted(startError);
      if (code !== 0) throw new Error(`ffmpeg could not write ${out}: ${err.trim()}`);
    },
  };
}
