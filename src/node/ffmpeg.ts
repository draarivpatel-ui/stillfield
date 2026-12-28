// Thin wrappers around the system ffmpeg and ffprobe (run as separate programs; nothing is linked).
import { spawn, spawnSync } from 'node:child_process';
import { mp4LastSampleTiming } from './mp4-timing.ts';
import { flatten, srgbConverter } from './pixels.ts';
import { timedRgbFrameHeader, timedRgbHeader, TICKS_PER_SECOND } from './timed-rgb.ts';

export class ToolMissingError extends Error {}

function bin(name: 'ffmpeg' | 'ffprobe'): string {
  return (name === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH) || name;
}

export function hasTool(name: 'ffmpeg' | 'ffprobe'): boolean {
  const r = spawnSync(bin(name), ['-version'], { stdio: 'ignore' });
  return r.status === 0;
}

export function requireFfmpeg(): void {
  if (!hasTool('ffmpeg') || !hasTool('ffprobe')) {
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
  /** The video has transparency. */
  alpha: boolean;
  hasAudio: boolean;
  /** The input container start time, used to align copied audio to decoded video timestamps. */
  startTime?: number;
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

// Keep a leading dash in a local path from becoming an ffprobe or ffmpeg option.
function localPath(file: string): string {
  return file.startsWith('-') ? `./${file}` : file;
}

export function probe(file: string): Probe {
  requireFfmpeg();
  const r = spawnSync(
    bin('ffprobe'),
    ['-v', 'error', '-show_entries', 'stream=index,id,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,nb_frames,duration,start_time,pix_fmt,color_transfer,color_primaries,color_space,sample_aspect_ratio,field_order:stream_disposition=default,attached_pic:stream_side_data_list:stream_tags:format=duration,start_time,format_name:format_tags', '-of', 'json', localPath(file)],
    { encoding: 'utf8', maxBuffer: 16 << 20 },
  );
  if (r.status !== 0) throw new Error(`ffprobe could not read ${file}: ${(r.stderr || '').trim().split('\n').pop()}`);
  const j = JSON.parse(r.stdout);
  // A cover picture is not the video. Among several streams players show the default one; an animated AVIF also holds
  // its first picture as a stream of one frame.
  const videos = (j.streams || []).filter((s: { codec_type: string; disposition?: { attached_pic?: number } }) =>
    s.codec_type === 'video' && !s.disposition?.attached_pic);
  const moving = videos.filter((s: { nb_frames?: string }) => s.nb_frames !== '1');
  const pool = moving.length ? moving : videos;
  const v = pool.find((s: { disposition?: { default?: number } }) => s.disposition?.default) ?? pool[0];
  if (!v) throw new Error(`${file} has no video stream`);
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
  let videoStartTime = Number(v.start_time) || 0;
  const formatName = j.format?.format_name ?? '';
  const isMatroskaFamily = formatName.includes('matroska') || formatName.includes('webm');
  // Who wrote a number decides what it means. ffmpeg's Matroska muxer states a track's END on the
  // container clock in its DURATION tag (and the segment length); mkvmerge states a LENGTH (last end
  // minus first timestamp) in both. A remux keeps the input's tags, so a copied Lavf ENCODER tag
  // alone cannot tell them apart: mkvmerge's own statistics tags on the track can. Tag names can
  // carry a language suffix (-eng), so match the base name case-insensitively.
  const streamTags: Record<string, string> = v.tags ?? {};
  const formatTags: Record<string, string> = j.format?.tags ?? {};
  const tagValue = (tags: Record<string, string>, name: string): string | undefined => {
    for (const [k, val] of Object.entries(tags)) {
      const upper = k.toUpperCase();
      if (upper === name || upper.startsWith(`${name}-`)) return val;
    }
    return undefined;
  };
  const mkvmergeTrack = Object.keys(streamTags).some((k) => /^_STATISTICS_/i.test(k));
  const formatTagValues = Object.values(formatTags).map(String);
  const lavfFormat = formatTagValues.some((val) => /^Lavf\d/.test(val));
  const durTag = /^(\d+):(\d+):([\d.]+)$/.exec(tagValue(streamTags, 'DURATION') ?? '');
  const tagDuration = durTag ? Number(durTag[1]) * 3600 + Number(durTag[2]) * 60 + Number(durTag[3]) : NaN;
  if (isMatroskaFamily) {
    // Never trust the reported start_time for Matroska and WebM: it can belong to the container or
    // to another stream (audio from 0, video from 10 s). The first packets of the chosen stream say
    // where the video really starts; with B-frames or an open GOP the first packet in decode order
    // is not always the one with the smallest presentation time, so take the smallest of them.
    const first = spawnSync(bin('ffprobe'), [
      '-v', 'error', '-select_streams', String(v.index ?? 0), '-read_intervals', '%+#64',
      '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', localPath(file),
    ], { encoding: 'utf8', maxBuffer: 1 << 20 });
    if (first.status === 0) {
      let startPts = Infinity;
      for (const line of (first.stdout ?? '').split('\n')) {
        const pts = Number(line.split(',')[0]);
        if (line && Number.isFinite(pts) && pts < startPts) startPts = pts;
      }
      if (Number.isFinite(startPts)) videoStartTime = startPts;
    }
  }
  // Correct a number that may be stated on the container clock (an end) instead of as a length.
  // When the origin of a number is not certain, keep the longer length: a wrong "incomplete" is
  // acceptable, a cut file that passes is not.
  const trackLength = (end: number): number => {
    if (!isMatroskaFamily || !Number.isFinite(end)) return end;
    if (mkvmergeTrack) return end; // mkvmerge states a length
    if (lavfFormat) return end - videoStartTime; // ffmpeg's muxer states the end on the container clock
    return Math.max(end, end - videoStartTime);
  };
  const movDuration = formatName.split(',').includes('mov') && Number(v.duration) > 0
    ? Number(v.duration) : undefined;
  const rawTrackId = v.id !== undefined ? Number(v.id) : NaN;
  const videoTrackId = Number.isInteger(rawTrackId) && rawTrackId > 0 ? rawTrackId : undefined;
  const taggedDuration = trackLength(tagDuration);
  const streamDuration = trackLength(Number(v.duration));
  const containerDuration = !hasAudio && Number(j.format?.duration) > 0 ? Number(j.format.duration) : NaN;
  // With no writer signal at all, the container length is the only number a cut cannot shrink (the
  // header keeps it while packet-estimated stream lengths shrink), so it wins; keep the longer of
  // it and its start-corrected value.
  const uncertainLength = isMatroskaFamily && !mkvmergeTrack && !lavfFormat && Number.isFinite(containerDuration)
    ? Math.max(containerDuration, containerDuration - videoStartTime)
    : NaN;
  const videoDuration =
    Number.isFinite(uncertainLength) && uncertainLength > 0
      ? uncertainLength
      : Number.isFinite(taggedDuration) && taggedDuration > 0
        ? taggedDuration
        : Number.isFinite(streamDuration) && streamDuration > 0
          ? streamDuration
          : frames && fps
            ? frames / fps
            : Number.isFinite(containerDuration) && containerDuration > 0
              ? isMatroskaFamily
                ? Math.max(containerDuration, containerDuration - videoStartTime)
                : containerDuration
              : null;
  return {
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
    alpha: ALPHA_FORMAT.test(v.pix_fmt ?? '') || v.tags?.alpha_mode === '1',
    hasAudio,
    startTime: Number(j.format?.start_time) || 0,
    videoStartTime,
    movDuration,
    streamIndex: v.index ?? 0,
    videoStreams: pool.length,
    videoTrackId,
    audioCodec: audioCodecs[0] ?? '',
    audioCodecs,
  };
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
   * give the duration (ffmpeg before 5.0, or a frame without one).
   */
  lastEnd: number | null;
  /** ffmpeg exit code (null until it has exited). */
  exitCode: number | null;
  /** Decoder or demuxer errors ffmpeg reported (damaged or missing data). */
  errors: string[];
  /** Whether a pixel was see-through, so the background showed. */
  transparent?: boolean;
}

/**
 * ffmpeg's own error lines: they start with a component tag like `[h264 @ 0x...]` (or, in ffmpeg 4.x, with
 * "Error while decoding"). Other stderr lines (input name, metadata) are never matched, whatever they contain.
 */
const DECODE_ERROR = /^(?:(?:\[[^\]]+\]\s*)+.*(?:Decoding error|Invalid data found|partial file|File ended prematurely|corrupt|error while decoding|concealing|Invalid NAL|missing picture)|Error while decoding)/i;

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

/**
 * Reads the last video packet's presentation time and duration from ffprobe, on the container clock.
 * The read window starts a second before the last decoded frame's position, so a long held last
 * frame is still found. Returns null when ffprobe fails or no packet has a duration.
 */
function lastPacketTiming(file: string, info: Probe, lastT: number): { pts: number; duration: number } | null {
  if (info.videoDuration === null) return null;
  const lastContainerT = (info.videoStartTime ?? 0) + lastT;
  const windowStart = Math.max(0, lastContainerT - 1);
  const r = spawnSync(bin('ffprobe'), [
    '-v', 'error', '-select_streams', String(info.streamIndex), '-read_intervals', `${windowStart}%`,
    '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', localPath(file),
  ], { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) return null;
  let lastPts = -Infinity;
  let duration = 0;
  for (const line of (r.stdout ?? '').split('\n')) {
    const [pts, hold] = line.split(',').map(Number);
    if (line && Number.isFinite(pts) && pts > lastPts) {
      lastPts = pts;
      // A later packet without its own duration must not inherit an earlier packet's: that hold
      // belongs to the earlier packet, and reusing it here would overstate where the video ends.
      duration = hold > 0 ? hold : 0;
    }
  }
  return Number.isFinite(lastPts) && duration > 0 ? { pts: lastPts, duration } : null;
}

/**
 * Decodes a video to 8 bit sRGB frames at `width` x `height` with presentation timestamps (seconds, from showinfo).
 * Frames keep their own timing (variable frame rate is preserved).
 */
export async function* decodeVideo(
  file: string,
  width: number,
  height: number,
  opts: { info: Probe; maxSeconds?: number; status?: DecodeStatus; background?: [number, number, number] },
): AsyncGenerator<DecodedFrame> {
  requireFfmpeg();
  const status = opts.status ?? { frames: 0, lastT: 0, lastEnd: null, exitCode: null, errors: [] };
  const { info } = opts;
  const fps = info.fps > 0 ? info.fps : 30;
  const toSrgb = srgbConverter(info.transfer, info.primaries);
  const channels = info.alpha ? 4 : 3;
  const format = toSrgb ? (info.alpha ? 'rgba64le' : 'rgb48le') : info.alpha ? 'rgba' : 'rgb24';
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'info'];
  const vpx = info.alpha && /^vp[89]$/.test(info.codec) ? vpxDecoder(info.codec) : null;
  if (vpx) args.push('-c:v', vpx);
  args.push('-i', file);
  args.push(
    '-map', `0:${info.streamIndex}`,
    '-vf', `scale=${width}:${height}:flags=area${inputMatrix(info, /^(?:smpte2084|arib-std-b67)$/.test(info.transfer))},showinfo`,
    ...passthroughArgs(),
    '-f', 'rawvideo', '-pix_fmt', format, 'pipe:1',
  );
  const p = spawn(bin('ffmpeg'), args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
      else if (line.trim()) {
        errTail = line;
        if (DECODE_ERROR.test(line) && status.errors.length < 20) status.errors.push(line.trim());
      }
    }
  });
  const exit = new Promise<number>((res) => p.on('close', (code) => res(code ?? 1)));
  let pending: Buffer[] = [];
  let have = 0;
  let index = 0;
  let firstPts: number | null = null;
  let lastPts: number | null = null;
  const waitTime = async (i: number): Promise<number | undefined> => {
    for (let k = 0; k < 200 && times.length <= i; k++) await new Promise((r) => setTimeout(r, 5));
    return times[i];
  };
  for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
    pending.push(chunk);
    have += chunk.length;
    while (have >= frameBytes) {
      const all = Buffer.concat(pending);
      let data: Uint8Array = new Uint8Array(all.buffer, all.byteOffset, frameBytes).slice();
      let steps: Float32Array | undefined;
      if (toSrgb) ({ rgb: data, steps } = toSrgb(new Uint16Array(data.buffer), channels));
      if (info.alpha) {
        const flat = flatten(data, opts.background ?? [255, 255, 255]);
        data = flat.rgb;
        if (flat.transparent) status.transparent = true;
      }
      const rest = all.subarray(frameBytes);
      pending = rest.length ? [rest] : [];
      have = rest.length;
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
  if (code !== 0 && index === 0) throw new Error(`ffmpeg could not decode ${file}: ${errTail}`);
  if (code !== 0) status.errors.push(`ffmpeg stopped with exit code ${code}: ${errTail.trim()}`);
  // Older ffmpeg MOV/MP4 demuxers can shorten or clamp the last packet's duration on tracks with
  // edit lists (start offsets) or fragmented MP4s. When decoding finished cleanly and every sample
  // in the container was read, use the last sample's declared duration from stts/trun instead.
  if (code === 0 && status.errors.length === 0 && !opts.maxSeconds && index > 0 &&
      info.movDuration !== undefined &&
      (status.lastEnd === null || status.lastEnd + 1e-6 < info.movDuration)) {
    const timing = mp4LastSampleTiming(file, info.videoTrackId);
    if (timing && timing.samples === index && timing.lastDuration > 0) {
      const containerEnd = Math.min(status.lastT + timing.lastDuration, info.movDuration);
      if (status.lastEnd === null || containerEnd > status.lastEnd) {
        status.lastEnd = containerEnd;
      }
    }
  }
  // Older ffmpeg builds can report no duration, or a shortened one, for the last frame of a
  // Matroska, WebM or MPEG-TS file, so a valid file whose last frame is held appears cut short.
  // When decoding finished cleanly and the container states a length, read the last packet's own
  // duration and use it, but only when that packet reaches the stated end: a truncated file stops
  // short of it and is still reported as incomplete.
  if (code === 0 && status.errors.length === 0 && !opts.maxSeconds && index > 0 &&
      info.movDuration === undefined && info.videoDuration !== null &&
      (status.lastEnd === null || status.lastEnd + 1e-6 < info.videoDuration)) {
    const version = ffmpegVersion();
    if (version && version[0] < 7) {
      const timing = lastPacketTiming(file, info, status.lastT);
      if (timing) {
        const end = (info.videoStartTime ?? 0) + info.videoDuration;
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
  opts: { audioFrom?: string; audioCodec?: string; audioCodecs?: string[]; loop?: number } = {},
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

function videoOutputArgs(
  out: string,
  opts: { audioFrom?: string; audioCodec?: string; audioCodecs?: string[]; audioOffset?: number; timed?: boolean },
): string[] {
  const args: string[] = [];
  // Copy audio when MP4 supports its codec, otherwise re-encode to AAC.
  if (opts.audioFrom) {
    if (opts.audioOffset) args.push('-itsoffset', String(opts.audioOffset));
    args.push('-i', opts.audioFrom, '-map', '0:v', '-map', '1:a?');
    const codecs = opts.audioCodecs ?? [opts.audioCodec ?? ''];
    for (const [i, codec] of codecs.entries()) {
      const stream = opts.audioCodecs ? `:a:${i}` : ':a';
      if (MP4_AUDIO.has(codec)) args.push(`-c${stream}`, 'copy');
      else args.push(`-c${stream}`, 'aac', `-b${stream}`, '192k');
    }
  }
  const x264 = spawnSync(bin('ffmpeg'), ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264');
  if (x264) args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '16');
  else args.push('-c:v', 'mpeg4', '-q:v', '2');
  if (opts.timed) {
    // MPEG-4 Part 2 needs a denominator below 65536. With no B-frames, the last sample can carry its own duration.
    args.push(...passthroughArgs(), '-enc_time_base', x264 ? `1/${TICKS_PER_SECOND}` : '1/60000', '-bf', '0');
  }
  return [...args, '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-movflags', '+faststart', localPath(out)];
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
  p.stdin.on('error', () => (failed = true));
  return {
    write(frame: Uint8Array) {
      if (failed) return Promise.reject(new Error(`ffmpeg encoder stopped: ${err.trim()}`));
      return new Promise((res, rej) => {
        p.stdin.write(frame, (e) => (e ? rej(e) : res()));
      });
    },
    async close() {
      p.stdin.end();
      const code = await done;
      if (code !== 0) throw new Error(`ffmpeg could not write ${out}: ${err.trim()}`);
    },
  };
}
