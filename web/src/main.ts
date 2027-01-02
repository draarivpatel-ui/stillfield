// The Stillfield page. Media is decoded here frame by frame (never playing) and screened in a worker.
import { damagedGifMessage, decodeGif, damagedApngMessage, decodeApng, animationLoopTimestamps, selectBackgroundReport, CLIPS, isWebp, webpAnimationState, webpNotCheckedMessage } from '../../src/core/index.ts';
import type { Report, WorstWindow } from '../../src/core/index.ts';
import { fmtTime as fmt } from '../../src/core/format.ts';
import { countFailureMarkers, formatMarkers, setMarkerContext } from '../../src/core/markers.ts';
import type { MarkerContext } from '../../src/core/markers.ts';
import type { FieldSnapshot, FromWorker, Still, ToWorker } from './protocol.ts';
import { areaChart, fixChart, rateChart, setChartSize } from './charts.ts';
import { drawField, drawStill } from './field.ts';
import { cutShort, detectFrameRate, shownTrackId, type CutShort, type FrameRate } from './framerate.ts';
import { ownRateText } from './messages.ts';
import { decodeVideo } from './decode.ts';
import { FrameReader } from './seek.ts';
import type { Reason } from '../../src/core/index.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const MAX_SECONDS = 300;
/** Fastest rate the page samples a video at when it cannot read every frame (each sample is one seek). */
const MAX_SAMPLE_FPS = 60;
const REFERENCE = { width: 1024, height: 768 };

const SAMPLES: { name: string; label: string }[] = [
  { name: 'fail-full-4hz', label: '4 flashes a second, full screen' },
  { name: 'fail-red-4hz', label: 'Saturated red and grey, 4 a second' },
  { name: 'borderline-area-over', label: '4 a second over 117% of the area limit' },
  { name: 'borderline-area-under', label: '4 a second over 85% of the area limit' },
  { name: 'fail-counterphase-halves', label: 'Two halves flashing in counter phase' },
  { name: 'borderline-3hz-full', label: 'Exactly 3 a second, full screen' },
  { name: 'pass-full-2hz', label: '2 a second, full screen' },
  { name: 'pass-slow-fade', label: 'Slow fade, 1 a second' },
];

interface Result {
  before: Report;
  after: Report;
  stills: Still[];
  snaps: FieldSnapshot[];
  name: string;
  synthetic: boolean;
}

let worker: Worker | null = null;
let job = new AbortController();
let current: Result | null = null;
let selected = 0;
/** Set by the drop handler when several files are dropped at once; added to the report notes and cleared. */
let extraFilesNote = '';

/** Ends the job on screen, its worker included, and returns the signal of the next one. */
function newJob(): AbortSignal {
  job.abort();
  worker?.terminate();
  worker = null;
  job = new AbortController();
  $('busy-title').textContent = 'Screening';
  return job.signal;
}

function newWorker(): Worker {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  return worker;
}

// ------------------------------------------------------------------ view states

function show(state: 'empty' | 'busy' | 'error' | 'report'): void {
  for (const id of ['empty', 'busy', 'error', 'report']) $(id).hidden = id !== state;
  $('result').setAttribute('aria-busy', String(state === 'busy'));
}

// Only at the visitor's start or stop, never on progress, completion or a redraw.
// Focus the stable section, not the verdict that the live region will announce.
function revealResult(): void {
  if (!window.matchMedia('(max-width: 53.75em)').matches) return;
  const result = $('result');
  result.focus({ preventScroll: true });
  result.scrollIntoView({ block: 'start' });
}

function busy(name: string, frac: number, detail: string): void {
  show('busy');
  $('busy-name').textContent = name;
  const p = Math.max(0, Math.min(1, frac));
  $('meter-fill').style.width = `${(p * 100).toFixed(1)}%`;
  $('busy-title').parentElement!.querySelector('.meter')!.setAttribute('aria-valuenow', String(Math.round(p * 100)));
  $('busy-detail').textContent = detail;
}

function fail(message: string, cli?: string): void {
  $('error-text').textContent = message;
  const pre = $('error-cli');
  pre.hidden = !cli;
  pre.textContent = cli ?? '';
  show('error');
}

/** The text size set in the browser, against the usual 16 px. */
const textScale = () => parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const rate = (v: number, min = false) => `${Number.isInteger(v) ? v : v.toFixed(1)}${min ? '+' : ''}`;

/** How the report names timing read from the container, without inventing a rate the file does not give. */
function fileRateNote(rate: FrameRate | null | undefined, readFrom = true): string {
  if (!rate) return '';
  const where = rate.container === 'mp4' ? 'MP4' : 'WebM';
  const lastLengthUnknown = rate.frames?.lastHoldUnknown ? ', last picture length unknown' : '';
  if (!(rate.fps > 0)) return ` (frame times read from the ${where} file, which gives no frame rate${lastLengthUnknown})`;
  return ` (frame rate ${rate.fps.toFixed(3)} fps${readFrom ? `, read from the ${where} file` : ''}${lastLengthUnknown})`;
}
const changingPlace = (w: WorstWindow) => w.code === 'general-spatial-flash' || w.code === 'red-spatial-flash';

// ------------------------------------------------------------------ settings

function settings() {
  return {
    display: ($('display') as HTMLSelectElement).value,
    area: ($('area') as HTMLSelectElement).value,
    fps: ($('fps') as HTMLSelectElement).value,
  };
}

function displayFor(spec: string, w: number, h: number, kind: 'video' | 'gif' | 'apng'): { width: number; height: number } {
  const fit = () => {
    const k = Math.min(REFERENCE.width / w, REFERENCE.height / h);
    return { width: Math.max(2, Math.round(w * k)), height: Math.max(2, Math.round(h * k)) };
  };
  if (spec === 'native') return { width: w, height: h };
  if (spec === 'fullscreen') return fit();
  const m = /^(\d+)x(\d+)$/.exec(spec);
  if (m) {
    // fit the media inside the chosen screen, keeping its shape
    const W = Number(m[1]);
    const H = Number(m[2]);
    const k = Math.min(W / w, H / h);
    return { width: Math.round(w * k), height: Math.round(h * k) };
  }
  return kind === 'video' ? fit() : { width: w, height: h };
}

// ------------------------------------------------------------------ running a job

/** Only the sample whose result is shown is pressed, also after a file or a stopped job. */
function pressShownSample(): void {
  const shown = current?.synthetic ? current.name : '';
  document.querySelectorAll<HTMLElement>('#samples button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.name === shown)));
}

function runJob(
  signal: AbortSignal,
  start: (w: Worker) => Promise<void>,
  name: string,
  synthetic: boolean,
  expectSeconds: number,
  opts?: { progressOffset?: number; progressScale?: number; detailSuffix?: string; next?: (r: Result) => boolean; markerContext?: MarkerContext },
): void {
  const w = newWorker();
  // The analysis itself broke. End the job, so that no other way of reading starts and takes the message off the page.
  const stop = (message: string) => {
    fail(message);
    job.abort();
  };
  const t0 = performance.now();
  const offset = opts?.progressOffset ?? 0;
  const scale = opts?.progressScale ?? 1;
  const suffix = opts?.detailSuffix ?? '';
  busy(name, offset, offset > 0 ? 'Checking over a dark background' : 'Starting');
  w.onmessage = (e: MessageEvent<FromWorker>) => {
    if (signal.aborted) return;
    const m = e.data;
    if (m.type === 'progress') {
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      const frac = expectSeconds ? m.t / expectSeconds : 0;
      busy(name, offset + frac * scale, `${fmt(m.t)} of ${fmt(expectSeconds)} screened, ${m.frames} frames, ${secs} s${suffix}`);
    } else if (m.type === 'done') {
      if (opts?.markerContext) setMarkerContext(m.before, opts.markerContext);
      const result: Result = { before: m.before, after: m.after, stills: m.stills, snaps: m.snaps, name, synthetic };
      if (opts?.next?.(result)) return;
      current = result;
      render(current);
    } else if (m.type === 'error') {
      stop(m.message);
    }
  };
  w.onerror = (e) => {
    if (!signal.aborted) stop(`The analysis stopped: ${e.message}`);
  };
  start(w).catch((err) => {
    if (!signal.aborted) fail(err instanceof Error ? err.message : String(err));
  });
}

function post(w: Worker, m: ToWorker, transfer: Transferable[] = []): void {
  w.postMessage(m, transfer);
}

/** The frame a video shows now, with its time, or null when this browser cannot give it. */
function shownFrame(v: HTMLVideoElement): VideoFrame | null {
  try {
    return new VideoFrame(v);
  } catch {
    return null;
  }
}

/** Whether two RGBA pictures are exactly the same, compared as whole words and ending at the first difference. */
const samePixels = (a: Uint8ClampedArray, b: Uint8ClampedArray): boolean => {
  if (a.length !== b.length) return false;
  const aw = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const bw = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let i = 0; i < aw.length; i++) if (aw[i] !== bw[i]) return false;
  return true;
};

/** What the page says about a file whose own metadata points past its end: firm when its tables or segment index prove it, narrow when only a box header does. */
const cutMessage = (cut: CutShort) =>
  cut === 'cut'
    ? 'This file is cut short: its own metadata points to media data past the end of the file, so the end could not be screened.'
    : cut === 'short'
    ? 'This file is cut short: it declares more data than it holds, so pictures at its end can be missing from this screen.'
    : 'This file may be cut short: its container declares data past the end of the file, but its frame tables could not be read to say which part is missing.';

/** Refuses a file nothing could be decoded from, naming the cut short when the container proves it. */
async function throwIfUnreadable(blob: Blob, err: unknown): Promise<never> {
  const cut = await cutShort(blob);
  if (cut && cut !== 'whole') {
    throw new Error(`${cutMessage(cut)} Screen it with the command line, which reports what part could be read.`);
  }
  throw err;
}

async function screenVideo(blob: Blob, name: string, signal: AbortSignal): Promise<void> {
  const s = settings();
  busy(name, 0, 'Reading video');
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.playsInline = true;
  v.src = url;
  let cancelPresentationWatch: (() => void) | null = null;
  const release = () => {
    signal.removeEventListener('abort', release);
    cancelPresentationWatch?.();
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  };
  signal.addEventListener('abort', release, { once: true });
  // Removing the source can leave a pending load or seek without a completion event.
  const waitFor = (event: 'loadeddata' | 'seeked', video = v) => new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', startLimit);
      signal.removeEventListener('abort', abort);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', error);
    };
    const ready = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const error = () => {
      cleanup();
      reject(new Error('This browser cannot decode this video. Try an MP4 (H.264) or WebM file, or use the command line, which reads anything ffmpeg reads.'));
    };
    // Browsers can hold back the first picture while the tab is hidden, so that time does not count. The second player
    // of the exact reader does not wait for it: seeking goes on with the player that has loaded.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startLimit = () => {
      clearTimeout(timer);
      if (event === 'loadeddata' && document.hidden && video === v) return;
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('Reading a video frame timed out. Try screening the file with the command line.'));
      }, event === 'seeked' ? 10000 : 30000);
    };
    startLimit();
    if (event === 'loadeddata') document.addEventListener('visibilitychange', startLimit);
    signal.addEventListener('abort', abort);
    video.addEventListener(event, ready);
    video.addEventListener('error', error);
  });
  try {
    try {
      await waitFor('loadeddata');
    } catch (err) {
      // Nothing could be decoded: refuse, and name the cut short when the container itself proves it.
      await throwIfUnreadable(blob, err);
    }
    signal.throwIfAborted();
    const W = v.videoWidth;
    const H = v.videoHeight;
    if (!W || !H) throw new Error('This browser shows no picture for this file. Either it cannot decode the video, or the file holds only sound. Try an MP4 (H.264) or WebM file, or use the command line, which reads anything ffmpeg reads.');
    // A browser can end a seek before the picture it found is up. Watch the time of every presented frame:
    // only a new callback inside the frame sought after this seek is proof that the frame came up.
    const frameCallbackVideo = v as HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };
    let presentedTime: number | null = null;
    let presentationCount = 0;
    let presentationHandle: number | null = null;
    let presentationWatchLive = true;
    const presentationWakes: (() => void)[] = [];
    // Called when the first picture is read: while a callback is pending, WebKit in a hidden tab can end that seek with
    // the picture that was up before, and the first picture has none before it to show that.
    const startPresentationWatch = () => {
      if (!frameCallbackVideo.requestVideoFrameCallback || cancelPresentationWatch) return;
      const watch = () => {
        if (signal.aborted || !presentationWatchLive) return;
        presentationHandle = frameCallbackVideo.requestVideoFrameCallback!((_now, metadata) => {
          presentationCount++;
          presentedTime = metadata.mediaTime;
          for (const wake of presentationWakes.splice(0)) wake();
          if (!signal.aborted && presentationWatchLive) watch();
        });
      };
      watch();
      cancelPresentationWatch = () => {
        presentationWatchLive = false;
        if (presentationHandle !== null) frameCallbackVideo.cancelVideoFrameCallback?.(presentationHandle);
      };
    };
    type PresentationSnapshot = { count: number; time: number | null };
    let seekSnapshot: PresentationSnapshot = { count: 0, time: null };
    // A WebM from MediaRecorder has no length in its header (duration Infinity); seeking far past the end makes the
    // browser read to the end and find it. Then back to the start.
    const seekTo = (t: number) => {
      seekSnapshot = { count: presentationCount, time: presentedTime };
      v.currentTime = t;
      return waitFor('seeked');
    };
    const initialTime = v.currentTime;
    let duration = v.duration;
    if (!Number.isFinite(duration)) {
      try {
        await seekTo(1e101);
        duration = v.duration;
        await seekTo(0);
      } catch (err) {
        // A cut file can fail the very seek that would find its end: name the cut short instead of a bare timeout.
        await throwIfUnreadable(blob, err);
      }
    }
    const decode = s.fps === 'auto' && typeof VideoDecoder !== 'undefined' && typeof VideoFrame !== 'undefined';
    // Browser video track lists are not implemented everywhere. When one exists, its selected numeric
    // ID lets the MP4 reader time and decode the same track the player shows; otherwise several tracks
    // leave that choice unconfirmed and the report must say so.
    const trackList = (v as HTMLVideoElement & { videoTracks?: ArrayLike<{ id?: string; selected?: boolean }> }).videoTracks;
    const rate = await detectFrameRate(blob, decode, shownTrackId(trackList));
    // A first picture decoded, so the readable part is screened as it is: a cut short file is marked
    // incomplete rather than refused, and a failure found in the part read still stands.
    const cut = rate?.container === 'webm' ? (rate.cut ? 'short' : null) : await cutShort(blob);
    signal.throwIfAborted();
    const isCut = cut !== null && cut !== 'whole';
    // The list of an MP4 that is cut short names frames that are not there: sample what can be read. In a WebM every
    // frame stands beside its own time, so the list holds only frames that are there.
    const frames = isCut && cut !== 'short' ? null : rate?.frames;
    if (frames && duration < MAX_SECONDS && frames.at[frames.to - 1] >= duration) {
      // The length in the header can be too short. Chromium finds that out when it reads the end.
      await seekTo(duration);
      duration = v.duration;
    }
    const measured = duration;
    // The header of a cut file still gives the length of the whole one. What was read ends with its last frame.
    if (cut === 'short' && frames && rate) {
      const { at, to } = frames;
      // The rate in the header can be anything, so the last frame stays as long as the others do on average.
      duration = Math.min(duration, at[to - 1] + (to > 1 ? (at[to - 1] - at[0]) / (to - 1) : 1 / rate.fps));
    }
    const lengthKnown = Number.isFinite(duration) && duration > 0;
    const limit = lengthKnown ? Math.min(duration, MAX_SECONDS) : MAX_SECONDS;
    let reader = frames
      ? new FrameReader(frames, limit, lengthKnown && duration <= MAX_SECONDS, async (t) => {
          await seekTo(t);
          const frame = shownFrame(v);
          frame?.close();
          return frame && frame.timestamp / 1e6;
        })
      : null;
    // A saved stream can have a long empty lead-in. Find the player's clock before setting the progress bar.
    const saved = frames && frames.from === 0 && frames.at[0] >= limit && duration > MAX_SECONDS;
    const ready = saved && await reader?.begin(initialTime, () => v.currentTime);
    signal.throwIfAborted();
    const total = reader?.sampleEnd ?? limit;
    if (saved && !ready) reader = null;
    const fps = s.fps === 'auto' ? (rate && Number.isFinite(rate.maxFps) ? Math.min(rate.fps, MAX_SAMPLE_FPS) : MAX_SAMPLE_FPS) : Number(s.fps);
    const fpsText = Number.isInteger(fps) ? String(fps) : fps.toFixed(3);
    const cli = 'Screen the file with the command line, which reads every frame with its own timing.';
    const display = displayFor(s.display, W, H, 'video');
    // frames are drawn at the display size, capped at 1280 px wide (the analysis grid follows the display size)
    const k = Math.min(1, 1280 / display.width);
    const fw = Math.max(2, Math.round(display.width * k));
    const fh = Math.max(2, Math.round(display.height * k));
    const start = { type: 'start', width: fw, height: fh, format: 'rgba', displayWidth: display.width, displayHeight: display.height, fps, areaRule: s.area } as const;
    const media = { source: name, kind: 'video', width: W, height: H } as const;
    const cuts: Reason[] = isCut ? [{ code: 'incomplete', level: 'warn', message: `${cutMessage(cut)} ${cli}` }] : [];
    const reasons = [...cuts];
    if (rate?.trackCertain === false) {
      const message = rate.videoTracks && rate.videoTracks > 1
        ? `The file has ${rate.videoTracks} video tracks, and this browser does not confirm which one it shows. The timing and pixels of another track may have been read, so flashing can be missed. ${cli}`
        : `The video track named by this browser does not match a playable video track in the file. The timing and pixels of another track may have been read, so flashing can be missed. ${cli}`;
      reasons.push({ code: 'incomplete', level: 'warn', message });
    }
    if (!lengthKnown) {
      reasons.push({
        code: 'incomplete',
        level: 'warn',
        message: `The video's length could not be read, so up to ${MAX_SECONDS} s were screened in the browser and anything after that was not. ${cli}`,
      });
    } else if (saved && !reader?.unread().count) {
      const how = total < limit
        ? `This player shows pictures from zero, so only the first ${+total.toFixed(3)} s on its clock were sampled.`
        : `The player could not confirm where the video starts. Samples were taken on its clock up to ${total} s.`;
      reasons.push({
        code: 'incomplete',
        level: 'warn',
        message: `The first picture in the file starts at ${+frames.at[0].toFixed(3)} s. ${how} Flashing may have been missed. ${cli}`,
      });
    } else if (duration > MAX_SECONDS) {
      reasons.push({
        code: 'incomplete',
        level: 'warn',
        start: MAX_SECONDS,
        end: duration,
        message: `Only the first ${MAX_SECONDS} s of ${duration.toFixed(1)} s were screened in the browser; the rest was not. ${cli}`,
      });
    }
    const canvas = new OffscreenCanvas(fw, fh);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const notes: string[] = [];
    if (rate?.transfer === 'smpte2084' || rate?.transfer === 'arib-std-b67') {
      const plain = rate.transfer === 'smpte2084' ? 'PQ' : 'HLG';
      notes.push(`HDR source (${plain}, ${rate.transfer}); this browser decoded the frames to sRGB. Flashes in brighter HDR light were not checked with the ITU-R BT.1702 rule. Screen the file with the command line for that check.`);
    }
    if (extraFilesNote) {
      notes.push(extraFilesNote);
      extraFilesNote = '';
    }
    runJob(signal, async (w) => {
      try {
        if (!saved && rate?.samples && !rate.transfer && frames && !isCut && lengthKnown) {
          const own = [`Decoded by this browser with WebCodecs at each frame's own time${fileRateNote(rate, false)}.`, ...notes];
          let started = false;
          const ok = await decodeVideo(blob, v, rate.samples, frames, ctx, w, () => {
            post(w, { ...start, media: { ...media, notes: own }, reasons });
            started = true;
          }, signal, MAX_SECONDS, waitFor).catch(() => false);
          if (signal.aborted) return;
          if (ok) {
            post(w, { type: 'end', endTime: total, sampled: false });
            return;
          }
          if (started) {
            $('busy-title').textContent = 'Screening again from the start';
            busy(name, 0, 'The first check could not be verified. Trying again with the video player.');
            notes.push('The first check could not be verified, so screening started over with the video player.');
          }
        }
        // A fresh start replaces both analyzers, all stills and all counts from a failed decode.
        if (!saved && !(await reader?.begin(initialTime))) reader = null;
        const lateStart = reader?.lateStart ?? null;
        if (lateStart !== null) {
          const s3 = (t: number) => +t.toFixed(3);
          const message = `No frame starts before ${s3(total)} s in this browser. The first frame starts at ${s3(lateStart)} s. ${cli}`;
          post(w, { ...start, media: { ...media, fps: 0, notes }, reasons: [...cuts, { code: 'incomplete', level: 'warn', message }] });
          post(w, { type: 'end', sampled: false });
          return;
        }
        const every = (rate && s.fps === 'auto' && reader?.everyFrame(1 / rate.fps)) || [];
        const shots = every.length ? every : reader?.evenly(fps);
        /** What to say about frames that were or may have been missed. Known only after the last seek. */
        const missedFrames = (): string | null => {
          const { count, missed } = reader?.unread() ?? { count: 0, missed: 0 };
          if (reader?.unchecked) return `This browser did not go on showing or naming the frames it was asked for, so ${reader.unchecked} of the video's ${count} frames could not be checked and flashing in them can be missed. ${cli}`;
          if (rate && missed) {
            const how = every.length ? '' : ` when it was sampled at ${fpsText} fps${rate.fps > 0 ? ` (its frame rate is ${rate.fps.toFixed(2)})` : ''}`;
            return `${reader!.named ? '' : 'At least '}${missed} of the video's ${count} frames were not read${how}, so flashing in them can be missed. ${cli}`;
          }
          if (doubtful) return `This browser could not confirm that ${doubtful} frame${doubtful === 1 ? '' : 's'} came up after seeking, so flashing in them can be missed. ${cli}`;
          if (rate?.tooManySamples) return `The file lists more than 1,000,000 video samples, more than the browser reads one by one, so it was sampled at ${fpsText} fps by seeking; flashing between the samples can be missed. ${cli}`;
          // Without the browser's word for every frame, go by the frame rate.
          if (reader?.complete || (rate && rate.maxFps <= fps * 1.001)) return null;
          const how = every.length ? 'and this browser could not confirm that it showed every frame' : `so it was sampled at ${fpsText} fps by seeking`;
          if (!rate || !Number.isFinite(rate.maxFps)) return `The video's frame rate could not be read from the file, ${how}; a video with more frames a second can hide flashing between the samples. ${cli}`;
          return `The video has ${ownRateText(rate)} ${every.length ? how : `but was sampled at ${fpsText} fps`}, so flashing between the samples can be missed. ${cli}`;
        };
        notes.unshift(`Decoded by this browser${every.length ? ', seeking to each frame at its own time' : ` and sampled at ${fpsText} fps by seeking, aiming at the middle of each frame`}${fileRateNote(rate)}.`);
        post(w, { ...start, media: { ...media, notes }, reasons });
        // The final picture can be shorter than a sampling interval.
        const n = shots ? shots.length : Math.max(1, Math.ceil(total * fps - 1e-6));
        let sent = 0;
        // WebKit on Linux draws nothing from a video after a seek, although its frames have the pictures.
        let unseen = false;
        // Safari shows nothing before the first picture, when that one starts later than the video. There is no picture
        // to read then. The file has to say so itself: when its times are not known, or when the browser counts them
        // from another start, the report says what was not shown. A browser that counts from the first picture gives a
        // length that is shorter by the time before it, or shows pictures before the file has any.
        let gap = false;
        let shownFrom = 0;
        const firstAt = rate?.frames ? rate.frames.at[rate.frames.from] : Infinity;
        const check = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true })!;
        const paints = (source: HTMLVideoElement | VideoFrame) => {
          check.clearRect(0, 0, 16, 16);
          check.drawImage(source, 0, 0, 16, 16);
          return new Uint32Array(check.getImageData(0, 0, 16, 16).data.buffer).some((pixel) => pixel !== 0);
        };
        let endTime: number | undefined = lengthKnown ? total : undefined;
        // The presentation stamp belongs to the frame it names. Some browsers give the frame's exact start, some the
        // position it was sought to (the middle here). Both are inside that frame, while the frame before is outside it.
        // Two milliseconds backwards are for clocks rounded to whole milliseconds; at 60 fps or less that cannot reach
        // the frame before.
        const presentationMatches = (time: number | null, frameStart: number, frameEnd: number) =>
          time !== null && time + 0.002 >= frameStart && time < frameEnd;
        type PresentationOutcome = 'confirmed' | 'unconfirmed' | 'no-clock';
        const waitForPresentation = async (frameStart: number, frameEnd: number, beforeSeek: PresentationSnapshot): Promise<PresentationOutcome> => {
          if (!frameCallbackVideo.requestVideoFrameCallback) {
            await new Promise((r) => setTimeout(r, 10));
            signal.throwIfAborted();
            await Promise.race([
              new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
              // A hidden tab has no animation frames.
              new Promise<void>((resolve) => setTimeout(resolve, 100)),
              new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
            ]);
            return 'no-clock';
          }
          // When the frame sought was already up before the seek, there need not be another presentation.
          if (presentationMatches(beforeSeek.time, frameStart, frameEnd)) return 'confirmed';
          const end = performance.now() + 100;
          while (true) {
            // An old stamp in the same interval proves nothing: the callback count must have advanced after this seek.
            if (presentationCount !== beforeSeek.count && presentationMatches(presentedTime, frameStart, frameEnd)) return 'confirmed';
            const left = end - performance.now();
            if (left <= 0) return 'unconfirmed';
            let wake = () => {};
            const changed = new Promise<void>((resolve) => {
              wake = resolve;
              presentationWakes.push(wake);
            });
            await Promise.race([changed, new Promise((r) => setTimeout(r, left))]);
            const at = presentationWakes.indexOf(wake);
            if (at >= 0) presentationWakes.splice(at, 1);
            signal.throwIfAborted();
          }
        };
        // Browsers present nothing while the tab is hidden, so nothing can be confirmed there.
        const untilVisible = async (): Promise<boolean> => {
          if (!document.hidden) return false;
          const title = $('busy-title').textContent;
          $('busy-title').textContent = 'Waiting until this tab is in front';
          await new Promise<void>((resolve, reject) => {
            const done = () => {
              document.removeEventListener('visibilitychange', change);
              signal.removeEventListener('abort', stop);
              $('busy-title').textContent = title;
            };
            const change = () => { if (!document.hidden) { done(); resolve(); } };
            const stop = () => { done(); reject(signal.reason); };
            document.addEventListener('visibilitychange', change);
            signal.addEventListener('abort', stop);
          });
          return true;
        };
        // Doubtful repeats matter only where the page would otherwise call every frame read. Sampling already says
        // what it can miss, and a browser that names its pictures is checked by those names.
        const needsPictureCheck = !!(rate && rate.maxFps <= fps * 1.001);
        let beforePicture: Uint8ClampedArray | null = null;
        let beforeShotFrame = -1;
        let doubtful = 0;
        read: for (let i = 0; i < n; i++) {
          if (signal.aborted) return;
          let t = i / fps;
          let target: number;
          const shot = shots?.[i];
          if (shot) ({ t, target } = shot);
          else {
            const end = Number.isFinite(v.duration) ? Math.min(v.duration, total) : total;
            if (t >= end) break;
            target = t + Math.min(end - t, 1 / fps) / 2;
          }
          let found = false;
          let right = false;
          let blank = false;
          let nothing = false;
          let sourceWasVideo = false;
          for (let tries = 5; tries && !right; tries--) {
            try {
              if (reader && shots) found = await reader.show(target, shots[i].frame);
              else await seekTo(target);
            } catch (err) {
              if (signal.aborted) return;
              if (!isCut) throw err;
              // A file known to be cut short can refuse seeks past its readable part: keep what decoded and
              // end the report there. Nothing decoded at all is a refusal, not a report.
              if (!sent) await throwIfUnreadable(blob, err);
              endTime = t;
              break read;
            }
            if (signal.aborted) return;
            // The video can move on to another frame at any moment, so the time and the picture come from one object.
            let frame = found ? shownFrame(v) : null;
            // Some versions give a rotated video unrotated frames. The size can also change in the middle of a video.
            const fits = () => frame !== null && frame.displayWidth === v.videoWidth && frame.displayHeight === v.videoHeight;
            const upright = fits();
            let source: HTMLVideoElement | VideoFrame = upright ? frame! : v;
            blank = source === v && !paints(v);
            if (blank) {
              frame ??= shownFrame(v);
              nothing = frame === null && typeof VideoFrame !== 'undefined';
              // After a stretch without a picture Safari can show nothing for the first one either, however long the page
              // waits. The next seek brings it up, so seek again within the same frame.
              for (let again = 5; again && nothing && !unseen && target >= firstAt; again--) {
                try {
                  await seekTo(target + (again % 2) / 1000);
                } catch {
                  if (signal.aborted) return;
                  break;
                }
                await new Promise((r) => setTimeout(r, 50));
                if (signal.aborted) return;
                frame = shownFrame(v);
                nothing = frame === null;
              }
              // A frame that is see-through itself draws nothing either, and then nothing is lost.
              if (paints(v)) blank = false;
              else if (fits()) {
                source = frame!;
                blank = false;
              }
            }
            sourceWasVideo = source === v;
            // A video with transparency leaves the canvas as it was where it is see-through: start every frame from white,
            // as for GIFs, not from the frame before.
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, fw, fh);
            ctx.drawImage(source, 0, 0, fw, fh);
            const time = upright ? frame!.timestamp / 1e6 : null;
            frame?.close();
            right = !found || reader!.drawn(time);
          }
          if (blank && nothing && !sent && target < firstAt) {
            gap = true;
            continue;
          }
          // When a frame never came up, the one before it stays, not some other picture. The warning counts it.
          if (reader?.named && !(found && right) && (sent || i + 1 < n)) continue;
          unseen ||= blank;
          if (!sent) shownFrom = target;
          let img = ctx.getImageData(0, 0, fw, fh);
          const unproven = !(reader?.named && found);
          const repeated = !!(unproven && needsPictureCheck && beforePicture && sourceWasVideo && samePixels(img.data, beforePicture));
          const sameSourceSample = repeated && shot !== undefined && shot.frame === beforeShotFrame;
          let sameAsBefore = repeated;
          if (repeated && !sameSourceSample) {
            const frameStart = shot?.start ?? t;
            const frameEnd = shot?.end ?? Math.min(t + 1 / fps, total);
            let outcome: PresentationOutcome;
            do {
              // What was sought while the tab was hidden is sought again when it is in front, from another frame:
              // a browser need not present the same one twice.
              if (await untilVisible()) {
                await seekTo(0);
                await (reader && shot ? reader.show(target, shot.frame) : seekTo(target));
              }
              outcome = await waitForPresentation(frameStart, frameEnd, seekSnapshot);
            } while (outcome !== 'confirmed' && document.hidden);
            if (signal.aborted) return;
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, fw, fh);
            ctx.drawImage(v, 0, 0, fw, fh);
            img = ctx.getImageData(0, 0, fw, fh);
            const stillSame = samePixels(img.data, beforePicture!);
            sameAsBefore = stillSame;
            // Without the times of the frames, two samples can be of one frame, so a repeat says nothing.
            if (shots && outcome === 'unconfirmed' && stillSame) doubtful++;
          }
          if (unproven && needsPictureCheck) {
            if (!beforePicture || beforePicture.length !== img.data.length) beforePicture = new Uint8ClampedArray(img.data);
            else if (!sameAsBefore) beforePicture.set(img.data);
          } else beforePicture = null;
          beforeShotFrame = shot?.frame ?? -1;
          post(w, { type: 'frame', data: img.data.buffer, t }, [img.data.buffer]);
          sent++;
          if (unproven && needsPictureCheck) startPresentationWatch();
        }
        if (unseen || (gap && !sent)) {
          w.terminate();
          throw new Error('This browser did not show the video frames. Try another browser or screen the file with the Stillfield command line.');
        }
        const message = missedFrames();
        const late: Reason[] = message ? [{ code: 'sample-rate', level: 'warn', message }] : [];
        const sameClock = rate?.frames?.end !== undefined && Math.abs(measured - rate.frames.end) < firstAt / 2;
        if (gap && !(sameClock && shownFrom >= firstAt)) {
          late.push({ code: 'incomplete', level: 'warn', start: 0, end: shownFrom, message: `This browser showed no picture before ${+shownFrom.toFixed(2)} s, and the file does not say that its first one starts there, so flashing before that can be missed. ${cli}` });
        }
        post(w, { type: 'end', endTime, sampled: message !== null, reasons: late });
      } finally {
        if (!signal.aborted) release();
      }
    }, name, false, total);
  } catch (err) {
    if (!signal.aborted) release();
    throw err;
  }
}

interface WebAnimation {
  width: number;
  height: number;
  frames: Uint8Array[];
  delays: number[];
  /** Whole plays: 0 for ever, otherwise the number of times it plays. */
  plays: number;
  looping: boolean;
  delayClamped: boolean;
  transparent: boolean;
  truncated: boolean;
  damagedFrames: number;
  notes: string[];
  memoryLimited: boolean;
  kind: 'gif' | 'apng';
  label: 'GIF' | 'APNG';
  delayNote: string;
  truncatedMessage: () => string;
  damagedMessage: () => string;
}

function fromGif(gif: ReturnType<typeof decodeGif>): WebAnimation {
  return {
    ...gif,
    plays: gif.loopCount === null ? 1 : gif.loopCount === 0 ? 0 : gif.loopCount + 1,
    looping: gif.loopCount !== null,
    notes: [],
    memoryLimited: false,
    kind: 'gif',
    label: 'GIF',
    delayNote: 'Some frame delays were 0 or 0.01 s; screened at 0.1 s as browsers play them.',
    truncatedMessage: () => `The GIF does not end with its trailer, so it was probably cut short; ${gif.frames.length} frames were read and later frames may be missing.`,
    damagedMessage: () => damagedGifMessage(gif),
  };
}

function fromApng(apng: Awaited<ReturnType<typeof decodeApng>>): WebAnimation {
  return {
    ...apng,
    plays: apng.numPlays,
    looping: apng.numPlays !== 1,
    kind: 'apng',
    label: 'APNG',
    delayNote: 'Some frame delays were 0.01 s or less; screened at 0.1 s as browsers play them.',
    truncatedMessage: () => apng.memoryLimited
      ? (apng.notes.find((n) => n.includes('decoded picture memory')) ?? 'The APNG needs more decoded picture memory than the page allows, so the file is incomplete.')
      : `The APNG is cut short, damaged, or does not hold its declared frames; ${apng.frames.length} frames were read and later frames may be missing.`,
    damagedMessage: () => damagedApngMessage(apng),
  };
}

/** Timestamps for analysing an animated image while looping, with a final hold marker. */
function loopAnimationFrames(animation: WebAnimation): { frame: number; t: number }[] {
  return animationLoopTimestamps(animation.frames.length, animation.delays, animation.memoryLimited ? 1 : animation.plays);
}

async function sendAnimationFrames(
  w: Worker,
  signal: AbortSignal,
  animation: WebAnimation,
  seq: ReturnType<typeof loopAnimationFrames>,
  display: { width: number; height: number },
  total: number,
  fps: number,
  areaRule: string,
  name: string,
  notes: string[],
  reasons: Reason[],
): Promise<void> {
  post(w, { type: 'start', width: animation.width, height: animation.height, format: 'rgba', displayWidth: display.width, displayHeight: display.height, fps, areaRule, media: { source: name, kind: animation.kind, width: animation.width, height: animation.height, notes }, sampled: false, reasons });
  for (let i = 0; i < seq.length; i++) {
    if (signal.aborted) return;
    const copy = animation.frames[seq[i].frame].slice();
    post(w, { type: 'frame', data: copy.buffer, t: seq[i].t }, [copy.buffer]);
    if (i % 30 === 29) await new Promise((r) => setTimeout(r, 0));
  }
  post(w, { type: 'end', endTime: total });
}

async function screenAnimation(bytes: Uint8Array, name: string, signal: AbortSignal, kind: 'gif' | 'apng'): Promise<void> {
  const s = settings();
  if (signal.aborted) return;
  const decode = async (background?: [number, number, number]): Promise<WebAnimation> =>
    kind === 'gif' ? fromGif(decodeGif(bytes, { background })) : fromApng(await decodeApng(bytes, { background }));
  busy(name, 0, `Reading ${kind === 'gif' ? 'GIF' : 'animated PNG'}`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const animation = await decode();
  if (signal.aborted) return;
  if (!animation.frames.length) throw new Error(`The ${animation.label} has no pictures to screen.`);
  const seq = loopAnimationFrames(animation);
  // The worker knows the exact end time, so it does not need the helper's final hold marker.
  if (animation.frames.length > 1) seq.pop();
  const display = displayFor(s.display, animation.width, animation.height, animation.kind);
  const onePlay = animation.delays.reduce((sum, delay) => sum + delay, 0);
  const total = onePlay * (seq.length / animation.frames.length);
  const fps = seq.length / total;
  const markerContext: MarkerContext = {
    loopDuration: onePlay,
    looping: animation.looping && animation.frames.length > 1 && seq.length > animation.frames.length,
  };
  const baseNotes: string[] = animation.notes.filter((n) => !n.includes('decoded picture memory'));
  if (animation.looping && animation.frames.length > 1 && seq.length > animation.frames.length) baseNotes.push(`Screened while looping, ${total.toFixed(2)} s.`);
  if (animation.delayClamped) baseNotes.push(animation.delayNote);
  if (extraFilesNote) {
    baseNotes.push(extraFilesNote);
    extraFilesNote = '';
  }
  const whiteNotes = animation.transparent ? [...baseNotes, 'Transparent pixels were screened over white.'] : baseNotes;
  const reasons: Reason[] = animation.truncated
    ? [{ code: 'incomplete', level: 'warn', message: animation.truncatedMessage() }]
    : [];
  if (animation.damagedFrames) reasons.push({ code: 'incomplete', level: 'warn', message: animation.damagedMessage() });
  runJob(
    signal,
    (w) => sendAnimationFrames(w, signal, animation, seq, display, total, fps, s.area, name, whiteNotes, reasons),
    name,
    false,
    total,
    animation.transparent
      ? {
          progressScale: 0.5,
          markerContext,
          next: (white) => {
            if (white.before.wcag231 !== 'pass' || signal.aborted) return false;
            worker?.terminate();
            worker = null;
            animation.frames.length = 0; // all of them are sent; do not hold the pictures of both runs at once
            void (async () => {
              const darkAnimation = await decode([0, 0, 0]);
              if (signal.aborted) return;
              const darkSeq = loopAnimationFrames(darkAnimation);
              if (darkAnimation.frames.length > 1) darkSeq.pop();
              const darkTotal = darkAnimation.delays.reduce((sum, delay) => sum + delay, 0) * (darkSeq.length / darkAnimation.frames.length);
              const darkFps = darkSeq.length / darkTotal;
              const darkNotes = [
                ...baseNotes,
                'Transparent pixels were screened over #000000.',
              ];
              runJob(
                signal,
                (w) => sendAnimationFrames(w, signal, darkAnimation, darkSeq, display, darkTotal, darkFps, s.area, name, darkNotes, reasons),
                name,
                false,
                darkTotal,
                {
                  progressOffset: 0.5,
                  progressScale: 0.5,
                  detailSuffix: ' (dark background)',
                  markerContext,
                  next: (dark) => {
                    const chosen = selectBackgroundReport(white.before, dark.before, animation.label);
                    if (chosen === dark.before) return false;
                    current = white;
                    render(current);
                    return true;
                  },
                },
              );
            })().catch((e) => {
              if (!signal.aborted) fail(e instanceof Error ? e.message : String(e));
            });
            return true;
          },
        }
      : { markerContext },
  );
}

/** True when PNG bytes hold an APNG animation control chunk before the first image data. */
function isApngBytes(bytes: Uint8Array): boolean {
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    p += 12 + len;
  }
  return false;
}

async function screenBlob(blob: Blob, name: string, signal: AbortSignal): Promise<void> {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (signal.aborted) return;
  if (isWebp(head)) {
    const state = webpAnimationState(new Uint8Array(await blob.arrayBuffer()));
    if (signal.aborted) return;
    if (state !== 'still') throw new Error(webpNotCheckedMessage(state));
  }
  const isGif = head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46;
  if (isGif) return screenAnimation(new Uint8Array(await blob.arrayBuffer()), name, signal, 'gif');
  const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  if (isPng) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (signal.aborted) return;
    if (isApngBytes(bytes)) return screenAnimation(bytes, name, signal, 'apng');
  }
  return screenVideo(blob, name, signal);
}

async function screenUrl(raw: string, signal: AbortSignal): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('That is not a full URL. It should start with https://.');
    return;
  }
  const cli = `stillfield ${url.href}`;
  busy(url.href, 0, 'Fetching');
  let res: Response;
  try {
    res = await fetch(url.href, { mode: 'cors', signal });
  } catch {
    if (signal.aborted) return;
    fail('The file could not be fetched: the server is unreachable, or it does not let other pages read its files (cross origin). Download the file and drop it here, or screen the URL with the command line:', cli);
    return;
  }
  if (!res.ok) {
    fail(`The server answered ${res.status} ${res.statusText}.`, cli);
    return;
  }
  const type = res.headers.get('content-type') ?? '';
  if (/text\/html/i.test(type)) {
    fail('That is a web page. A page cannot record another site, so web pages are screened with the command line, which records the page in Chromium under a controlled clock:', cli);
    return;
  }
  const blob = await res.blob();
  const rawName = url.pathname.split('/').pop() || url.hostname;
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    // keep rawName as it appears in the address when it contains a bare '%'
  }
  await screenBlob(blob, name, signal);
}

// ------------------------------------------------------------------ rendering

const VERDICT_WORD = { pass: 'Pass', warn: 'Warning', fail: 'Fail' } as const;

function render(r: Result): void {
  pressShownSample();
  const rep = r.before;
  const v = $('verdict');
  v.textContent = VERDICT_WORD[rep.verdict];
  v.className = `verdict ${rep.verdict}`;
  show('report');
  $('download-markers').hidden = countFailureMarkers(rep) === 0 && rep.complete;
  const g = rep.general;
  const red = rep.red;
  const areaPct = Math.round(Math.max(g.maxAreaRatio, red.maxAreaRatio) * 100);
  const failS = rep.failSeconds ?? Math.max(g.failSeconds, red.failSeconds);
  $('figures').innerHTML = [
    ['General flashes a second', rate(g.maxFlashesPerSecond, g.rateIsMinimum), ''],
    ['Red flashes a second', rate(red.maxFlashesPerSecond, red.rateIsMinimum), ''],
    ['Fast flashing area', String(areaPct), '% of limit'],
    ['Time over the rule', failS.toFixed(1), 's'],
  ]
    .map(([dt, dd, unit]) => `<div><dt>${dt}</dt><dd>${dd}${unit ? `<small>${unit}</small>` : ''}</dd></div>`)
    .join('');
  const reasons = rep.reasons.length
    ? rep.reasons
    : [{ level: 'pass', message: `No flashing over the thresholds was found. WCAG 2.2 SC 2.3.1: passes this screen.`, start: undefined, end: undefined }];
  $('reasons').innerHTML = reasons
    .map((x) => {
      const when = x.start !== undefined && x.end !== undefined ? `${fmt(x.start)} to ${fmt(x.end)}` : '';
      return `<li><span class="badge ${x.level === 'info' ? 'warn' : x.level}">${x.level === 'pass' ? 'pass' : x.level}</span><span class="when">${when}</span><span class="msg">${esc(x.message)}</span></li>`;
    })
    .join('');
  const m = rep.media;
  const s = rep.settings;
  $('figures').hidden = !m.frames;
  for (const panel of $('report').querySelectorAll<HTMLElement>('.panel')) panel.hidden = !m.frames;
  if (!m.frames) {
    $('media-line').textContent = [m.source, `${m.width} x ${m.height}`, ...m.notes].join('  ·  ');
    return;
  }
  $('media-line').textContent = [
    m.source,
    `${m.width} x ${m.height}`,
    `${m.duration.toFixed(2)} s`,
    `${m.frames} frames`,
    `screened at ${s.display.width} x ${s.display.height} CSS px`,
    `area rule ${s.areaRule}, limit ${n0(s.areaLimit)} CSS px`,
    ...m.notes,
  ].join('  ·  ');

  $('rate-legend').innerHTML = `<span><i class="area"></i>General</span><span style="color:var(--series-red)"><i></i>Red</span><span style="color:var(--fail)"><i class="dash"></i>Limit, 3 a second</span>`;
  $('fix-legend').innerHTML = `<span><i class="area"></i>Before</span><span style="color:var(--series-after)"><i></i>After, general</span><span style="color:var(--series-after)"><i class="dash"></i>After, red</span>`;

  // windows table
  const tbody = ($('windows') as HTMLTableElement).tBodies[0];
  tbody.innerHTML = rep.worstWindows
    .map(
      (w, i) => `<tr tabindex="0" data-i="${i}" aria-selected="false"><td>${fmt(w.start)}</td><td>${fmt(w.end)}</td><td><span class="lvl ${w.level}" title="${w.level}"></span><span class="kind">${w.kind === 'general' ? 'General' : 'Red'}${changingPlace(w) ? ', changing place' : ''}</span><span class="sr-only">, ${w.level}</span></td><td class="num">${rate(w.peakFlashesPerSecond, w.rateIsMinimum)}</td><td class="num">${n0(w.peakArea)}</td><td class="num">${Math.round((100 * w.peakArea) / s.areaLimit)}%</td></tr>`,
    )
    .join('');
  ($('windows') as HTMLTableElement).hidden = rep.worstWindows.length === 0;
  $('windows-empty').hidden = rep.worstWindows.length > 0;
  tbody.querySelectorAll('tr').forEach((tr) => {
    const pick = () => select(Number(tr.dataset.i));
    tr.addEventListener('click', pick);
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pick();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = tr[e.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling'] as HTMLElement | null;
        next?.focus();
        if (next) select(Number(next.dataset.i));
      }
    });
  });

  // reduced flash filter
  const a = r.after;
  const af = a.general.maxFlashesPerSecond;
  const ar = a.red.maxFlashesPerSecond;
  $('fix-verdict').innerHTML =
    rep.verdict === 'pass' && rep.reasons.length === 0
      ? `The screen found nothing over the thresholds, so there is nothing the filter needs to fix. After the filter: <strong>${VERDICT_WORD[a.verdict].toLowerCase()}</strong>.`
      : `After the filter: <strong>${VERDICT_WORD[a.verdict].toLowerCase()}</strong>, WCAG 2.3.1 ${a.wcag231 === 'fail' ? 'still fails' : 'passes this screen'}. Peak ${rate(af)} general and ${rate(ar)} red flashes a second over an area above the limit.`;
  // The command line refuses --fix for an animated PNG, so the page does not send anybody there.
  const fixable = rep.media.kind !== 'apng';
  $('fix-how').textContent = `The browser filters the frames it screened. ${fixable ? 'To write a file and screen the written file, run' : 'Stillfield cannot write a reduced flash animated PNG yet.'}`;
  $('fix-cli').hidden = !fixable;
  $('fix-cli').textContent = r.synthetic ? 'stillfield clip.mp4 --fix' : `stillfield "${r.name.replace(/"/g, '\\"')}" --fix`;
  select(0);
}

/**
 * The report gives the first window that holds the most fast flashing area. For the picture, slide that window so
 * the fast flashing cells sit around its centre, as long as it still holds all of them.
 */
function centred(r: WorstWindow['region'], snap: FieldSnapshot, display: { width: number; height: number }): WorstWindow['region'] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let by = 0; by < snap.bh; by++) {
    for (let bx = 0; bx < snap.bw; bx++) {
      if (snap.blocks[by * snap.bw + bx] < 7) continue;
      const cx = bx * snap.blockCssW;
      const cy = by * snap.blockCssH;
      // cells in and around the reported window (half a window each side)
      if (cx + snap.blockCssW <= r.x - r.width / 2 || cx >= r.x + 1.5 * r.width || cy + snap.blockCssH <= r.y - r.height / 2 || cy >= r.y + 1.5 * r.height) continue;
      x0 = Math.min(x0, cx); y0 = Math.min(y0, cy);
      x1 = Math.max(x1, cx + snap.blockCssW); y1 = Math.max(y1, cy + snap.blockCssH);
    }
  }
  if (!Number.isFinite(x0)) return r;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  // centre on the fast flashing cells; when they are larger than the window, keep it inside them
  const fit = (lo: number, hi: number, size: number, max: number) => {
    const c = Math.round((lo + hi) / 2 - size / 2);
    return hi - lo > size ? clamp(c, 0, max - size) : clamp(c, Math.max(0, hi - size), Math.min(lo, max - size));
  };
  const nx = fit(x0, x1, r.width, display.width);
  const ny = fit(y0, y1, r.height, display.height);
  return { ...r, x: Math.max(0, nx), y: Math.max(0, ny) };
}

/**
 * The still to show for a moment: among the stills in the second before it, the one where the marked region is
 * brightest, so a flash is shown in its bright state rather than its dark one.
 */
function nearestStill(stills: Still[], t: number, region: WorstWindow['region'] | null = null, display?: { width: number; height: number }, kind: 'general' | 'red' = 'general'): Still | null {
  let best: Still | null = null;
  let bestScore = -1;
  for (const s of stills) {
    if (s.t > t + 1e-6 || s.t < t - 1) continue;
    let sum = 0;
    let n = 0;
    const k = display ? s.width / display.width : 1;
    const x0 = region ? Math.floor(region.x * k) : 0;
    const y0 = region ? Math.floor(region.y * k) : 0;
    const x1 = region ? Math.min(s.width, Math.ceil((region.x + region.width) * k)) : s.width;
    const y1 = region ? Math.min(s.height, Math.ceil((region.y + region.height) * k)) : s.height;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const p = (y * s.width + x) * 4;
      const r = s.before[p], g = s.before[p + 1], b = s.before[p + 2];
      sum += kind === 'red' ? r - (g + b) / 2 : r + g + b;
      n++;
    }
    const score = n ? sum / n : 0;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  if (best) return best;
  for (const s of stills) if (!best || Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
  return best;
}

/** The width and the text size of the drawings on screen. */
let drawn = '';
const drawingSize = () => `${$('rate-chart').clientWidth} ${textScale()}`;

function select(i: number): void {
  if (!current?.before.media.frames) return;
  const rep = current.before;
  selected = i;
  drawn = drawingSize();
  const w: WorstWindow | undefined = rep.worstWindows[i];
  ($('windows') as HTMLTableElement).tBodies[0].querySelectorAll('tr').forEach((tr) => tr.setAttribute('aria-selected', String(Number(tr.dataset.i) === i)));
  const peak = w ? w.peakTime : (rep.general.worstTime ?? rep.red.worstTime ?? rep.media.duration / 2);
  const kind = w?.kind ?? 'general';
  // field snapshot nearest the peak, same kind
  let snap: FieldSnapshot | null = null;
  for (const s of current.snaps) if (s.kind === kind && (!snap || Math.abs(s.t - peak) < Math.abs(snap.t - peak))) snap = s;
  const region = w && snap ? centred(w.region, snap, rep.settings.display) : (w?.region ?? null);
  const still = nearestStill(current.stills, peak, region, rep.settings.display, kind);
  drawStill($('still') as HTMLCanvasElement, still?.before ?? null, still, region, rep.settings.display);
  drawField($('fieldmap') as HTMLCanvasElement, snap, region, rep.settings, Math.min(2, textScale()));
  const areaWords = w
    ? changingPlace(w)
      ? `${n0(w.peakArea)} CSS px net changing area, ${Math.round((100 * w.peakArea) / rep.settings.areaLimit)}% of the limit; WCAG does not say whether these count`
      : `${n0(w.peakArea)} CSS px flashing more than 3 times a second, ${Math.round((100 * w.peakArea) / rep.settings.areaLimit)}% of the limit`
    : '';
  $('field-caption').textContent = w
    ? `${w.kind === 'general' ? 'General' : 'Red'} flashes at ${fmt(w.peakTime)}  ·  ${areaWords}  ·  field ${w.region.width} x ${w.region.height} CSS px around the fast flashing area`
    : 'No stretch came near the thresholds, so there is no field to map. The still is from the moment with the most flashing.';
  setChartSize($('rate-chart').clientWidth, textScale());
  $('rate-chart').innerHTML = rateChart(rep, selected);
  $('area-chart').innerHTML = areaChart(rep, selected);
  setChartSize($('fix-chart').clientWidth, textScale());
  $('fix-chart').innerHTML = fixChart(rep, current.after);
  // before and after are compared in the middle of the window, once the filter has had time to act
  const mid = w ? (w.start + w.end) / 2 : peak;
  const pair = nearestStill(current.stills, Math.max(mid, Math.min(peak + 0.5, w?.end ?? peak)), region, rep.settings.display, kind);
  drawStill($('still-before') as HTMLCanvasElement, pair?.before ?? null, pair, null, rep.settings.display);
  drawStill($('still-after') as HTMLCanvasElement, pair?.after ?? null, pair, null, rep.settings.display);
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// ------------------------------------------------------------------ wiring

/** Runs a job of its own and shows why it failed, unless it was stopped or replaced meanwhile. */
function run(work: (signal: AbortSignal) => Promise<void>): void {
  const signal = newJob();
  work(signal).catch((e) => {
    if (!signal.aborted) fail(e instanceof Error ? e.message : String(e));
  });
  revealResult();
}

function start(blob: Blob, name: string): void {
  run((signal) => {
    busy(name, 0, 'Reading file');
    return screenBlob(blob, name, signal);
  });
}

function setup(): void {
  // Browsers can leave a partly visible link clipped when it gets keyboard focus.
  const rail = $('rail');
  rail.addEventListener('focusin', (event) => {
    const { left, right } = (event.target as HTMLElement).getBoundingClientRect();
    if (left < 0) rail.scrollLeft += Math.floor(left);
    else if (right > rail.clientWidth) rail.scrollLeft += Math.ceil(right - rail.clientWidth);
  });
  const file = $('file') as HTMLInputElement;
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    extraFilesNote = '';
    if (f) start(f, f.name);
    file.value = '';
  });
  // the chosen setting as text, for the style sheet to show in full when the text is large
  for (const pick of document.body.querySelectorAll<HTMLElement>('.pick')) {
    const select = pick.querySelector('select')!;
    const write = () => { pick.dataset.value = select.selectedOptions[0].text; };
    select.addEventListener('change', write);
    window.addEventListener('pageshow', write); // a browser may bring back an earlier choice
    write();
  }
  const drop = $('drop');
  const over = (on: boolean) => (e: DragEvent) => {
    e.preventDefault();
    drop.classList.toggle('is-over', on);
  };
  // The whole page takes a drop. The zone is part of it, so it needs no listeners of its own.
  document.body.addEventListener('dragover', over(true));
  document.body.addEventListener('dragleave', over(false));
  document.body.addEventListener('drop', (e) => {
    over(false)(e);
    const files = e.dataTransfer?.files;
    const f = files?.[0];
    extraFilesNote = files && files.length > 1 && f
      ? `Only the first of ${files.length} dropped files was opened: ${f.name}.`
      : '';
    if (f) start(f, f.name);
  });
  $('url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    extraFilesNote = '';
    const u = ($('url') as HTMLInputElement).value.trim();
    if (u) run((signal) => screenUrl(u, signal));
  });
  $('cancel').addEventListener('click', () => {
    newJob();
    pressShownSample();
    show(current ? 'report' : 'empty');
    revealResult();
  });
  $('again').addEventListener('click', () => {
    // Keep the current report until a file is actually chosen; canceling
    // the picker must not lose the report being read.
    file.click();
  });
  $('download-json').addEventListener('click', () => {
    if (!current) return;
    const blob = new Blob([JSON.stringify(current.before, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${current.name.replace(/[^\w.-]+/g, '_')}.stillfield.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('download-markers').addEventListener('click', () => {
    if (!current) return;
    const blob = new Blob([formatMarkers(current.before, 'srt')], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const stem = current.name.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_');
    a.download = `${stem}.flashes.srt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  const list = $('samples');
  list.innerHTML = SAMPLES.map((s) => {
    const spec = CLIPS.find((c) => c.name === s.name)!;
    const ex = spec.expect!.verdict;
    return `<li><button type="button" data-name="${s.name}" aria-pressed="false"><span>${s.label}</span><span class="expect ${ex}" aria-label="expected result ${ex}">${ex}</span></button></li>`;
  }).join('');
  list.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', (event) => {
      extraFilesNote = '';
      list.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      const name = b.dataset.name!;
      const spec = CLIPS.find((c) => c.name === name)!;
      runJob(newJob(), async (w) => post(w, { type: 'synthetic', name, areaRule: settings().area }), `${name}`, true, spec.duration);
      if (event.isTrusted) revealResult(); // not the demo selected by the URL below
    }),
  );
  // a synthetic clip can be preselected for screenshots and demos: #sample=<name>
  const m = /sample=([\w.-]+)/.exec(location.hash);
  if (m) (list.querySelector(`button[data-name="${m[1]}"]`) as HTMLButtonElement | null)?.click();
}

setup();
let resizeTimer = 0;
// A new window width changes the size of the charts, and so does a new text size in the browser. Nothing is drawn
// again without one of them: the result is a live region, and a screen reader may read it twice.
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => current && !$('report').hidden && drawn !== drawingSize() && select(selected), 150);
}).observe($('rate-chart'));
