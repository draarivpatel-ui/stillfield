// High level Node API: screen a file or URL, write a reduced flash version, build SARIF.
import { extname, basename, dirname, join, relative, resolve, sep } from 'node:path';
import { FlashAnalyzer, VERSION } from '../core/analyzer.ts';
import { DARK_BACKGROUND_RULE_TEXT, selectBackgroundReport } from '../core/background.ts';
import { setMarkerContext } from '../core/markers.ts';
import type { MarkerContext } from '../core/markers.ts';
import { PRESENTATION_OFFSET_MIN_SECONDS, presentationOffsetNote } from '../core/format.ts';
import { ReducedFlashFilter } from '../core/fix.ts';
import { GifDecoder, GifPlayback, gifPlaybackLoops } from '../core/gif.ts';
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { AreaRule, NotScreened, Reason, Report } from '../core/types.ts';
import { colorName, decodeVideo, encodeTimedGif, encodeTimedVideo, encodeVideo, firstFrameRgb, firstPictureContainerTime, fixedOutputColor, probe } from './ffmpeg.ts';
import type { DecodeStatus, OutputColor, Probe } from './ffmpeg.ts';
import { openSource, isApng, isGifFile, readPngFile } from './sources.ts';
import type { OpenOptions, Source } from './sources.ts';

/** Machine readable proof that one input could not be screened. It is not a report and makes no pass or fail claim. */
export function notScreenedResult(source: string, error: string, level: 'error' | 'warning' = 'error'): NotScreened {
  const result: NotScreened = { schema: 'stillfield/not-screened@1', tool: { name: 'stillfield', version: VERSION }, source, error };
  if (level !== 'error') result.level = level;
  return result;
}

const videoProbes = new WeakMap<Report, Probe>();

/** Measure the shift from the first picture's screening time to the player clock used in SRT. Failure means unknown, not an error. */
export function measurePresentationOffset(input: string, report?: Report): { presentationOffset: number; presentationOffsetKnown: boolean } {
  try {
    const info = (report ? videoProbes.get(report) : undefined) ?? probe(input);
    const first = firstPictureContainerTime(input, info);
    if (first === undefined || info.startTime === undefined) return { presentationOffset: 0, presentationOffsetKnown: false };
    // A positive start in the MOV family is an empty wait every track shares. Players keep that wait on the file's clock.
    const start = info.startTime > 0 && (info.formatName ?? '').split(',').includes('mov') ? 0 : info.startTime;
    return { presentationOffset: Math.max(0, first - start), presentationOffsetKnown: true };
  } catch {
    return { presentationOffset: 0, presentationOffsetKnown: false };
  }
}

export interface ScreenOptions extends OpenOptions {
  areaRule?: AreaRule;
  redBlackFloor?: number;
  timeline?: boolean;
  onProgress?: (frames: number, t: number) => void;
}

export async function screen(input: string, opts: ScreenOptions = {}): Promise<Report> {
  return (await screenWithTiming(input, opts)).report;
}

async function screenWithTiming(input: string, opts: ScreenOptions): Promise<{ report: Report; variableTiming: boolean }> {
  const white = await screenSingleWithTiming(input, opts);
  if (
    white.transparent &&
    (white.report.media.kind === 'gif' || white.report.media.kind === 'apng') &&
    opts.background === undefined &&
    white.report.wcag231 === 'pass'
  ) {
    const dark = await screenSingleWithTiming(input, { ...opts, background: [0, 0, 0] });
    const label = white.report.media.kind === 'apng' ? 'APNG' : 'GIF';
    const selected = selectBackgroundReport(white.report, dark.report, label, true);
    return { report: selected, variableTiming: selected === dark.report ? dark.variableTiming : white.variableTiming };
  }
  return { report: white.report, variableTiming: white.variableTiming };
}

async function screenSingleWithTiming(
  input: string,
  opts: ScreenOptions,
): Promise<{ report: Report; variableTiming: boolean; transparent: boolean }> {
  const src = await openSource(input, { ...opts, reuseGifFrames: true, reuseVideoFrames: true });
  const a = new FlashAnalyzer({
    width: src.width,
    height: src.height,
    format: src.format,
    displayWidth: src.display.width,
    displayHeight: src.display.height,
    fps: src.fps,
    areaRule: opts.areaRule,
    redBlackFloor: opts.redBlackFloor,
    timeline: opts.timeline ?? true,
    sampled: src.sampled,
  });
  // WCAG counts no flash whose darker side is over 0.8 of white. BT.1702 does for HDR, so a second count follows its rule.
  const bright = src.hdr
    ? new FlashAnalyzer({ ...a.opts, format: 'luminance', darkLimit: Infinity, timeline: false, media: undefined }, false)
    : null;
  let last = 0;
  for await (const f of src.frames) {
    a.push(f.data, f.t);
    if (f.steps) bright?.push(f.steps, f.t);
    last = f.t;
    if (opts.onProgress && a.frames % 30 === 0) opts.onProgress(a.frames, f.t);
  }
  if (a.frames === 0) throw new Error(`no frames could be read from ${input}`);
  for (const r of coverageReasons(src, a.frames, last)) a.addReason(r);
  for (const r of src.reasons ?? []) a.addReason(r);
  const end = src.status?.lastEnd ?? src.endTime;
  if (bright?.generalFails && !a.generalFails) {
    const w = bright.finish(end).worstWindows[0];
    a.addReason({
      code: 'hdr-flash',
      level: 'warn',
      message:
        `${w.peakFlashesPerSecond}${w.rateIsMinimum ? ' or more' : ''} flashes per second in bright HDR light over ` +
        `${w.peakArea.toLocaleString('en-US')} CSS px. They are over the limit of ITU-R BT.1702 for HDR; WCAG 2.3.1 does not count flashes this bright.`,
      start: w.start,
      end: w.end,
      peakFlashesPerSecond: w.peakFlashesPerSecond,
      peakArea: w.peakArea,
    });
  }
  const r = a.finish(end);
  if (src.crop) r.settings.crop = src.crop;
  r.media.source = input;
  r.media.kind = src.kind;
  r.media.notes = [...src.notes, ...r.media.notes];
  r.media.width = src.mediaSize?.width ?? src.width;
  r.media.height = src.mediaSize?.height ?? src.height;
  const markerContext: MarkerContext = {
    loopDuration: src.playDuration,
    looping: src.looped,
  };
  if (src.videoProbe) videoProbes.set(r, src.videoProbe);
  if (src.videoProbe && r.reasons.some((x) => x.start !== undefined)) {
    const measured = measurePresentationOffset(input, r);
    Object.assign(markerContext, measured);
    if (
      !r.reasons.some((x) => x.code === 'incomplete' && x.end !== undefined) &&
      measured.presentationOffsetKnown &&
      measured.presentationOffset + 1e-9 >= PRESENTATION_OFFSET_MIN_SECONDS
    ) {
      r.presentationOffset = round3(measured.presentationOffset);
    }
  }
  setMarkerContext(r, markerContext);
  const duration = src.expected?.duration;
  const variableTiming = !!src.status?.variableTiming ||
    (src.status !== undefined && duration != null && Math.abs(duration - a.frames / src.fps) > 0.001);
  return { report: r, variableTiming, transparent: !!src.transparent };
}

/**
 * Checks after decoding that the whole file was read: ffmpeg exits 0 on many truncated or damaged files and simply
 * stops early, so the frames read are compared with what the file says it holds.
 */
export function coverageReasons(src: Source, frames: number, lastT: number): Reason[] {
  const out: Reason[] = [];
  const st = src.status;
  const exp = src.expected;
  const cap = st?.cappedAt ?? null;
  if (cap != null) {
    out.push({
      code: 'incomplete',
      level: 'warn',
      message: `Only the first ${cap} s were screened (a length limit was set); the rest of the file was not read.`,
    });
  }
  if (st?.truncatedMp4) {
    out.push({
      code: 'incomplete',
      level: 'warn',
      message: 'The end of this video file is missing, so pictures after the last one read can be missing too.',
    });
  }
  if (st?.zeroLengthFinalMp4) {
    const miss = st.zeroLengthFinalMp4;
    out.push({
      code: 'incomplete',
      level: 'warn',
      message:
        `The file lists ${miss.declared} pictures in the part it shows, but ffmpeg read ${miss.read}. ` +
        'The final picture has a stated length of zero, and ffmpeg does not pass it through with the other frame times. It was not screened.',
    });
  }
  if (st && st.errors.length) {
    out.push({
      code: 'incomplete',
      level: 'warn',
      message: `ffmpeg reported damaged or missing data (${st.errors.length} message${st.errors.length === 1 ? '' : 's'}, first: ${st.errors[0]}); frames may be missing from the screen.`,
    });
  }
  if (exp && cap == null) {
    // The end of what was read is the last frame's timestamp plus its own duration when ffmpeg gives it: a variable
    // frame rate file (a screen recording, a slideshow) can hold its last frame for seconds, far longer than the
    // average frame. Without that duration, one average frame is assumed.
    const frameDur = src.fps > 0 ? 1 / src.fps : 0;
    const ownEnd = src.status?.lastEnd ?? null;
    const readSeconds = ownEnd !== null && ownEnd >= lastT ? ownEnd : lastT + frameDur;
    const missingS = exp.duration !== null ? exp.duration - readSeconds : 0;
    const missingFrames = exp.frames !== null ? exp.frames - frames : 0;
    // Without each frame's own duration (ffmpeg before 6.0), a long held last frame looks like a gap; then reading
    // every stated frame counts as no gap. A fragmented MP4 can state only the frames of the fragments read,
    // so its count is not used as proof that the end was reached.
    const allFrames = ownEnd === null && !st?.fragmentedMp4 && exp.frames !== null && frames >= exp.frames;
    // The frame count is used only when the length is unknown: an edit list (a stream copy cut) hides frames
    // that the count still includes.
    if ((!allFrames && missingS > 0.5) || (exp.duration === null && exp.frames !== null && missingFrames > Math.max(2, 0.5 * src.fps))) {
      out.push({
        code: 'incomplete',
        level: 'warn',
        start: round3(readSeconds),
        end: exp.duration !== null ? round3(exp.duration) : undefined,
        message:
          `Decoding stopped early: ${frames} frames (${readSeconds.toFixed(2)} s) were read, but the file says it holds ` +
          `${[exp.frames !== null ? `${exp.frames} frames` : '', exp.duration !== null ? `${exp.duration.toFixed(2)} s` : ''].filter(Boolean).join(', ')}. ` +
          'The rest was not screened; the file may be truncated or damaged.',
      });
    }
  }
  return out;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

export interface FixResult {
  output: string;
  before: Report;
  after: Report;
  tries: { tau: number; wcag231: Report['wcag231']; verdict: Report['verdict'] }[];
  timingWarning?: string;
}

export function defaultFixPath(input: string): string {
  const ext = extname(input).toLowerCase() === '.gif' ? '.gif' : '.mp4';
  return join(dirname(input), `${basename(input, extname(input))}.reduced${ext}`);
}

/**
 * Writes a reduced flash version of a video or GIF, then screens the written file again. The time constant of the
 * filter doubles while the output still fails, up to `maxTries`. Never claims the output is safe.
 */
export async function fix(
  input: string,
  output: string | undefined,
  opts: ScreenOptions & { maxTries?: number; tau?: number } = {},
): Promise<FixResult> {
  if (opts.crop) throw new Error('--crop cannot be used with --fix; crop a copy first, then repair that file');
  const pngBytes = existsSync(input) && statSync(input).isFile() ? readPngFile(input) : null;
  if (pngBytes && isApng(pngBytes)) {
    throw new Error('Stillfield cannot write a reduced flash APNG yet, so nothing was written.');
  }
  const inputExt = extname(input).toLowerCase();
  if (['.webp', '.png', '.apng'].includes(inputExt) && isGifFile(input)) {
    throw new Error('the input is a GIF with another name. Rename it to .gif before writing a reduced flash version');
  }
  const out = output ?? defaultFixPath(input);
  if (sameFile(out, input)) throw new Error('--fix-out is the same file as the input; refusing to overwrite the original');
  const outExt = extname(out).toLowerCase();
  const isGif = inputExt === '.gif';
  if (isGif ? outExt !== '.gif' : !['.mp4', '.mov', '.m4v', '.mkv'].includes(outExt)) {
    throw new Error(`--fix-out must end in ${isGif ? '.gif for a GIF input' : '.mp4, .mov, .m4v or .mkv for a video input'} (got "${out}")`);
  }
  const { report: before, variableTiming } = await screenWithTiming(input, opts);
  if (!before.complete) throw new Error('the input could not be read in full (see the warnings), so no reduced flash version was written');
  const fixOpts: ScreenOptions =
    opts.background === undefined && before.reasons.some((r) => r.code === 'flash-on-dark-background')
      ? { ...opts, background: [0, 0, 0] }
      : opts;
  if (isGif) {
    const g = new GifDecoder(readFileSync(input), { background: fixOpts.background });
    if (g.frameCount < 2) throw new Error('the GIF has a single frame; there is no flashing to reduce, so nothing was written');
  }
  const tries: FixResult['tries'] = [];
  let tau = opts.tau ?? 1;
  let after = before;
  let timingWarning: string | undefined;
  const maxTries = opts.maxTries ?? 3;
  // Write to a new file of this run's own next to the output (same extension, so ffmpeg picks the same muxer), and
  // move it into place only once it is written and screened. Cleanup only ever deletes that file, never `out`.
  const tmp = join(dirname(out), `.${basename(out, extname(out))}.stillfield-tmp-${process.pid}-${randomBytes(4).toString('hex')}${extname(out)}`);
  if (existsSync(tmp)) throw new Error(`temporary file ${tmp} already exists`);
  try {
    for (let i = 0; i < maxTries; i++) {
      let colorNote: string | undefined;
      if (isGif) await fixGif(input, tmp, before, tau, fixOpts);
      else {
        const written = await fixVideo(input, tmp, before, tau, variableTiming, fixOpts.background);
        timingWarning = written.timingWarning;
        colorNote = written.colorNote;
      }
      // screen the written file, at the same display size and rules as the input
      after = await screen(tmp, { ...fixOpts, display: before.settings.display });
      after.media.source = out;
      if (colorNote) after.media.notes.push(colorNote);
      tries.push({ tau, wcag231: after.wcag231, verdict: after.verdict });
      // a written file that could not be screened in full is not retried: a stronger filter would not help
      if (after.wcag231 === 'pass' || !after.complete) break;
      tau *= 2;
    }
    // checked again just before the move, in case `out` appeared as a link to the input meanwhile
    if (sameFile(out, input)) throw new Error('--fix-out is the same file as the input; refusing to overwrite the original');
    renameSync(tmp, out);
  } catch (e) {
    // never leave a half written file behind that looks like a finished one
    rmSync(tmp, { force: true });
    throw e;
  }
  return { output: out, before, after, tries, ...(timingWarning && { timingWarning }) };
}

/**
 * True when two paths name the same file: the same device and inode. This catches a case variant on a case
 * insensitive volume (macOS and Windows defaults), a symlink and a hard link, which a string compare misses.
 */
export function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  if (!existsSync(a) || !existsSync(b)) return false;
  const sa = statSync(a, { bigint: true });
  const sb = statSync(b, { bigint: true });
  return sa.dev === sb.dev && sa.ino === sb.ino;
}

/** Mean absolute RGB level difference, or null when the frames cannot be compared. */
function meanByteDifference(a: Uint8Array, b: Uint8Array): number | null {
  if (a.length !== b.length || !a.length) return null;
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
  return total / a.length;
}

function writtenColourSentence(actual: Probe): string {
  const matrix = actual.matrix ? `${colorName(actual.matrix)} matrix` : 'no matrix label';
  const primaries = actual.primaries ? `${colorName(actual.primaries)} primaries` : 'no primaries label';
  const transfer = actual.transfer ? `${colorName(actual.transfer, true)} transfer` : 'no transfer label';
  const range = actual.range === 'pc' ? 'full range' : actual.range === 'tv' ? 'limited range' : 'no range label';
  return `Colour written as ${matrix}, ${primaries}, ${transfer}, ${range}.`;
}

function requestedColourSentence(color: OutputColor): string {
  const matrix = color.matrix ? `${colorName(color.matrix)} matrix` : 'no matrix label';
  const primaries = color.primaries ? `${colorName(color.primaries)} primaries` : 'no primaries label';
  const transfer = color.transfer ? `${colorName(color.transfer, true)} transfer` : 'no transfer label';
  const range = color.range === 'pc' ? 'full range' : 'limited range';
  return `Colour requested as ${matrix}, ${primaries}, ${transfer}, ${range}.`;
}

/** A report sentence when the written file cannot be probed, so its real labels are unknown. */
function unverifiedColorNote(color: OutputColor, firstFrameMeanDifference: number | null): string {
  let explanation = color.explanation;
  if (firstFrameMeanDifference !== null && firstFrameMeanDifference > 8) {
    explanation += ` The first decoded frame is an average of ${firstFrameMeanDifference.toFixed(1)} levels away from the frame sent to the encoder, so players can show different brightness.`;
  }
  return `${requestedColourSentence(color)} ${explanation} The written colour labels could not be read back after encoding, so the written file's real labels are unknown.`;
}

/** A report sentence based on the file ffmpeg really wrote, not only on the labels it was asked to write. */
function verifiedColorNote(color: OutputColor, written: Probe, firstFrameMeanDifference: number | null): string {
  let explanation = color.explanation;
  const mismatches: string[] = [];
  if (written.matrix !== color.matrix) mismatches.push(`matrix is ${written.matrix || 'unlabelled'}, not ${color.matrix}`);
  if (color.primaries && written.primaries !== color.primaries) mismatches.push(`primaries are ${written.primaries || 'unlabelled'}, not ${color.primaries}`);
  if (color.transfer && written.transfer !== color.transfer) mismatches.push(`transfer is ${written.transfer || 'unlabelled'}, not ${color.transfer}`);
  if (!color.rangeUnlabeled && written.range !== color.range) mismatches.push(`range is ${written.range || 'unlabelled'}, not ${color.range}`);
  if (mismatches.length) {
    explanation = explanation.replace(/The (?:other )?labels match the source\./, 'The labels in the written file do not all match the source.');
    explanation += ` The written file differs from what was requested: ${mismatches.join('; ')}.`;
  }
  if (firstFrameMeanDifference !== null && firstFrameMeanDifference > 8) {
    explanation += ` The first decoded frame is an average of ${firstFrameMeanDifference.toFixed(1)} levels away from the frame sent to the encoder, so players can show different brightness.`;
  }
  return `${writtenColourSentence(written)} ${explanation}`;
}

async function fixVideo(input: string, out: string, before: Report, tau: number, variableTiming: boolean, background?: [number, number, number]): Promise<{ timingWarning?: string; colorNote: string }> {
  const info = probe(input);
  const color = fixedOutputColor(info, { out });
  // process at the source size, capped at 1920 px wide to keep memory reasonable
  const k = Math.min(1, 1920 / info.width);
  const w = Math.max(2, Math.round((info.width * k) / 2) * 2);
  const h = Math.max(2, Math.round((info.height * k) / 2) * 2);
  const filter = new ReducedFlashFilter({
    width: w,
    height: h,
    format: 'rgb',
    displayWidth: before.settings.display.width,
    displayHeight: before.settings.display.height,
    redBlackFloor: before.settings.thresholds.redBlackFloor,
    tau,
    fps: info.fps,
  });
  const enc: {
    write(frame: Uint8Array, time: number): Promise<void>;
    close(finalDuration: number): Promise<void>;
  } = variableTiming ? encodeTimedVideo(out, w, h, input, info) :
    encodeVideo(out, w, h, Math.round(info.fps * 1000) / 1000, {
      audioFrom: info.hasAudio ? input : undefined,
      audioCodec: info.audioCodec,
      audioCodecs: info.audioCodecs,
      color,
    });
  const status: DecodeStatus = { frames: 0, lastT: 0, lastEnd: null, exitCode: null, errors: [] };
  let firstFiltered: Uint8Array | undefined;
  let finalDuration: number;
  try {
    for await (const f of decodeVideo(input, w, h, { info, status, background })) {
      const filtered = filter.process(f.data, f.t);
      firstFiltered ??= filtered.slice();
      await enc.write(filtered, f.sourceTime);
    }
  } finally {
    const end = status.lastEnd ?? info.videoDuration;
    finalDuration = end !== null && end > status.lastT ? end - status.lastT : 1 / info.fps;
    await enc.close(finalDuration);
  }
  if (status.exitCode !== 0 || status.errors.length) {
    throw new Error(`ffmpeg reported an error while reading ${input}: ${status.errors.join('; ')}`);
  }
  // A partial encode can be a perfectly readable file. Compare both decodes before publishing it.
  if (status.frames !== before.media.frames) {
    throw new Error(`Read ${status.frames} frames while filtering ${input}, expected ${before.media.frames} from the initial screen`);
  }
  let written: Probe | null = null;
  try {
    written = probe(out);
  } catch {
    // A failed read-back is not proof that the encode failed. The copy is screened immediately
    // afterwards; only this label check is missing.
  }
  const writtenFirst = firstFrameRgb(out);
  const firstFrameMeanDifference = firstFiltered && writtenFirst ? meanByteDifference(firstFiltered, writtenFirst) : null;
  let timingWarning: string | undefined;
  if (variableTiming && written) {
    const writtenDuration = written.videoDuration;
    const expectedDuration = status.lastT + finalDuration;
    // The Matroska muxer rounds to milliseconds. Older ffmpeg encoders can drop much more.
    if (writtenDuration !== null && writtenDuration + 0.001 < expectedDuration) {
      timingWarning = `ffmpeg shortened the video by ${(expectedDuration - writtenDuration).toFixed(3)} s. The final video frame may be held for less time. Try a newer ffmpeg build.`;
    }
  }
  return {
    ...(timingWarning && { timingWarning }),
    colorNote: written ? verifiedColorNote(color, written, firstFrameMeanDifference) : unverifiedColorNote(color, firstFrameMeanDifference),
  };
}

async function fixGif(input: string, out: string, before: Report, tau: number, opts: ScreenOptions): Promise<void> {
  const playback = new GifPlayback(new GifDecoder(readFileSync(input), { background: opts.background }));
  const gif = playback;
  // A looping GIF: run three loops so the filter is in its steady state, and write the last loop (its wrap then
  // matches its start). A GIF that plays once is filtered and written once, from its start, and still plays once.
  const total = gif.delays.reduce((a, b) => a + b, 0);
  const once = gif.loopCount === null;
  const playLoops = gifPlaybackLoops(gif.frameCount, total, once ? null : 0, once ? 0 : 3 * total, once ? 1 : 3);
  const filter = new ReducedFlashFilter({
    width: gif.width,
    height: gif.height,
    format: 'rgba',
    displayWidth: before.settings.display.width,
    displayHeight: before.settings.display.height,
    redBlackFloor: before.settings.thresholds.redBlackFloor,
    tau,
  });
  const enc = encodeTimedGif(out, gif.width, gif.height, gif.delays, gif.loopCount ?? -1);
  const rgb = new Uint8Array(gif.width * gif.height * 3);
  let t = 0;
  for (let l = 0; l < playLoops; l++) {
    let i = 0;
    for (const frame of playback.frames(undefined, { reuse: true })) {
      const res = filter.process(frame, t);
      if (l === playLoops - 1) {
        for (let p = 0, q = 0; p < res.length; p += 4, q += 3) {
          rgb[q] = res[p];
          rgb[q + 1] = res[p + 1];
          rgb[q + 2] = res[p + 2];
        }
        await enc.write(rgb);
      }
      t += gif.delays[i++];
    }
  }
  await enc.close();
}

// ---------------------------------------------------------------- SARIF 2.1.0

const RULES: Record<string, { name: string; text: string }> = {
  'general-flash': { name: 'GeneralFlash', text: 'More than three general flashes in one second over the area limit (WCAG 2.2 SC 2.3.1).' },
  'red-flash': { name: 'RedFlash', text: 'More than three red flashes in one second over the area limit (WCAG 2.2 SC 2.3.1).' },
  'general-at-limit': { name: 'GeneralFlashAtLimit', text: 'Exactly three general flashes in one second over the area limit.' },
  'red-at-limit': { name: 'RedFlashAtLimit', text: 'Exactly three red flashes in one second over the area limit.' },
  'general-near-area': { name: 'GeneralFlashNearArea', text: 'Fast general flashing over 80% to 100% of the area limit.' },
  'red-near-area': { name: 'RedFlashNearArea', text: 'Fast red flashing over 80% to 100% of the area limit.' },
  'general-spatial-flash': { name: 'GeneralSpatialFlash', text: 'General flashes change place inside one field; WCAG does not say whether these count together.' },
  'red-spatial-flash': { name: 'RedSpatialFlash', text: 'Red flashes change place inside one field; WCAG does not say whether these count together.' },
  'flash-on-dark-background': { name: 'FlashOnDarkBackground', text: DARK_BACKGROUND_RULE_TEXT },
  'extended-flashing': { name: 'ExtendedFlashing', text: 'Two or more flashes a second sustained for 4 s within 5 s (not a WCAG rule).' },
  'low-frame-rate': { name: 'LowFrameRate', text: 'Frame rate under 20 fps can hide flashes.' },
  'too-short': { name: 'TooShort', text: 'Less than one second of content was screened.' },
  'small-frame': { name: 'SmallFrame', text: 'The frame is smaller than the area limit at the size screened, so it cannot fail there, but it flashes fast.' },
  'hdr-flash': { name: 'HdrFlash', text: 'More than three flashes in one second in bright HDR light (ITU-R BT.1702, not a WCAG rule).' },
  'incomplete': { name: 'Incomplete', text: 'Part of the content was not screened (decoding stopped early, or a length cap was reached).' },
  'sample-rate': { name: 'SampleRate', text: 'The content was sampled at a lower frame rate than it plays at, or its frame rate is unknown.' },
  'uncontrolled-content': { name: 'UncontrolledContent', text: 'Part of a page plays in real time outside the controlled clock, so it was not reliably screened.' },
  'no-frames': { name: 'NoFrames', text: 'No frames were screened.' },
  'limit-not-applied': { name: 'LimitNotApplied', text: 'A length limit was set but applies to videos only and was not used for this file.' },
};

/** Every reason code has a SARIF rule (checked by the tests). */
export const SARIF_RULE_IDS = Object.keys(RULES);

function sarifUri(source: string, baseDir: string): string {
  return /^[a-z]+:\/\//i.test(source)
    ? source
    : relative(baseDir, source)
        .split(sep)
        .map((part) => encodeURIComponent(part))
        .join('/');
}

export function toSarif(reports: Report[], baseDir = process.cwd(), notScreened: NotScreened[] = []): object {
  const ids = Object.keys(RULES);
  const rules = ids.map((id) => ({
    id,
    name: RULES[id].name,
    shortDescription: { text: RULES[id].text },
    helpUri: 'https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html',
  }));
  if (notScreened.length) {
    rules.push({
      id: 'not-screened',
      name: 'NotScreened',
      shortDescription: { text: 'The input could not be read, so no flash screen ran.' },
      helpUri: 'https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html',
    });
  }
  const cropped = reports.flatMap((r) => {
    const crop = r.settings?.crop;
    return crop
      ? [{
          artifact: sarifUri(r.media.source, baseDir),
          crop,
          meaning: 'Only this rectangle of the shown picture was screened, as the whole picture.',
        }]
      : [];
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'stillfield',
            version: reports[0]?.tool.version ?? notScreened[0]?.tool.version ?? VERSION,
            informationUri: 'https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html',
            rules,
          },
        },
        results: [
          ...reports.flatMap((r) =>
            r.reasons.map((x) => ({
              ruleId: x.code,
              ruleIndex: ids.indexOf(x.code),
              level: x.level === 'fail' ? 'error' : x.level === 'warn' ? 'warning' : 'note',
              message: {
                text:
                  (x.start !== undefined ? `${x.start.toFixed(2)} s to ${(x.end ?? x.start).toFixed(2)} s: ` : '') +
                  x.message +
                  (r.settings?.crop ? ' Only the cropped part was screened.' : '') +
                  ' Screening result, not a certification.' +
                  (x.start !== undefined && presentationOffsetNote(r) ? `\n${presentationOffsetNote(r)}` : ''),
              },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: {
                      uri: sarifUri(r.media.source, baseDir),
                    },
                  },
                },
              ],
              properties: { start: x.start, end: x.end, peakFlashesPerSecond: x.peakFlashesPerSecond, peakArea: x.peakArea },
            })),
          ),
          ...notScreened.map((x) => ({
            ruleId: 'not-screened',
            ruleIndex: ids.length,
            level: x.level === 'warning' ? 'warning' : 'error',
            message: { text: `${x.error} The input was not screened; no pass or fail is claimed.` },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: sarifUri(x.source, baseDir) },
                },
              },
            ],
            properties: { screened: false },
          })),
        ],
        ...(cropped.length ? { properties: { screenedRegions: cropped } } : {}),
      },
    ],
  };
}
