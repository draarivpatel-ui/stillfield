// The Stillfield page. Media is decoded here frame by frame (seeking, never playing) and screened in a worker.
import { damagedGifMessage, decodeGif, loopGifFrames, CLIPS } from '../../src/core/index.ts';
import type { Report, WorstWindow } from '../../src/core/index.ts';
import { fmtTime as fmt } from '../../src/core/format.ts';
import type { FieldSnapshot, FromWorker, Still, ToWorker } from './protocol.ts';
import { areaChart, fixChart, rateChart, setChartWidth } from './charts.ts';
import { drawField, drawStill } from './field.ts';
import { cutShort, detectFrameRate, type CutShort } from './framerate.ts';
import { ownRateText } from './messages.ts';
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
  return job.signal;
}

function newWorker(): Worker {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  return worker;
}

// ------------------------------------------------------------------ view states

let lastState = 'empty';
function show(state: 'empty' | 'busy' | 'error' | 'report'): void {
  for (const id of ['empty', 'busy', 'error', 'report']) $(id).hidden = id !== state;
  $('result').setAttribute('aria-busy', String(state === 'busy'));
  // on narrow screens the result sits under the intake column: bring it into view when the state changes
  if (state !== lastState && state !== 'empty' && window.matchMedia('(max-width: 860px)').matches) {
    $('result').scrollIntoView({ block: 'start' });
  }
  lastState = state;
}

function busy(name: string, frac: number, detail: string): void {
  show('busy');
  $('busy-title').textContent = 'Screening';
  $('busy-name').textContent = name;
  const p = Math.max(0, Math.min(1, frac));
  $('meter-fill').style.width = `${(p * 100).toFixed(1)}%`;
  $('busy-title').parentElement!.querySelector('.meter')!.setAttribute('aria-valuenow', String(Math.round(p * 100)));
  $('busy-detail').textContent = detail;
}

function fail(message: string, cli?: string): void {
  show('error');
  $('error-text').textContent = message;
  const pre = $('error-cli');
  pre.hidden = !cli;
  pre.textContent = cli ?? '';
}

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const rate = (v: number, min = false) => `${Number.isInteger(v) ? v : v.toFixed(1)}${min ? '+' : ''}`;
const changingPlace = (w: WorstWindow) => w.code === 'general-spatial-flash' || w.code === 'red-spatial-flash';

// ------------------------------------------------------------------ settings

function settings() {
  return {
    display: ($('display') as HTMLSelectElement).value,
    area: ($('area') as HTMLSelectElement).value,
    fps: ($('fps') as HTMLSelectElement).value,
  };
}

function displayFor(spec: string, w: number, h: number, kind: 'video' | 'gif'): { width: number; height: number } {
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

function runJob(signal: AbortSignal, start: (w: Worker) => Promise<void>, name: string, synthetic: boolean, expectSeconds: number): void {
  const w = newWorker();
  const t0 = performance.now();
  busy(name, 0, 'Starting');
  w.onmessage = (e: MessageEvent<FromWorker>) => {
    if (signal.aborted) return;
    const m = e.data;
    if (m.type === 'progress') {
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      busy(name, expectSeconds ? m.t / expectSeconds : 0, `${fmt(m.t)} of ${fmt(expectSeconds)} screened, ${m.frames} frames, ${secs} s`);
    } else if (m.type === 'done') {
      current = { before: m.before, after: m.after, stills: m.stills, snaps: m.snaps, name, synthetic };
      render(current);
    } else if (m.type === 'error') {
      fail(m.message);
    }
  };
  w.onerror = (e) => {
    if (!signal.aborted) fail(`The analysis stopped: ${e.message}`);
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
  const release = () => {
    signal.removeEventListener('abort', release);
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  };
  signal.addEventListener('abort', release, { once: true });
  // Removing the source can leave a pending load or seek without a completion event.
  const waitFor = (event: 'loadeddata' | 'seeked') => new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', startLimit);
      signal.removeEventListener('abort', abort);
      v.removeEventListener(event, ready);
      v.removeEventListener('error', error);
    };
    const ready = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const error = () => {
      cleanup();
      reject(new Error('This browser cannot decode this video. Try an MP4 (H.264) or WebM file, or use the command line, which reads anything ffmpeg reads.'));
    };
    // Browsers can hold back the first picture while the tab is hidden, so that time does not count.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startLimit = () => {
      clearTimeout(timer);
      if (event === 'loadeddata' && document.hidden) return;
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('Reading a video frame timed out. Try screening the file with the command line.'));
      }, event === 'seeked' ? 10000 : 30000);
    };
    startLimit();
    if (event === 'loadeddata') document.addEventListener('visibilitychange', startLimit);
    signal.addEventListener('abort', abort);
    v.addEventListener(event, ready);
    v.addEventListener('error', error);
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
    if (!W || !H) throw new Error('The file has no video picture.');
    // A WebM from MediaRecorder has no length in its header (duration Infinity); seeking far past the end makes the
    // browser read to the end and find it. Then back to the start.
    const seekTo = (t: number) => {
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
    // The page never plays the video, so it reads the time of every frame from the container and seeks to each of them.
    // When it cannot, or another rate is chosen, it samples at an even rate.
    const rate = await detectFrameRate(blob);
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
    const total = lengthKnown ? Math.min(duration, MAX_SECONDS) : MAX_SECONDS;
    const fps = s.fps === 'auto' ? (rate && Number.isFinite(rate.maxFps) ? Math.min(rate.fps, MAX_SAMPLE_FPS) : MAX_SAMPLE_FPS) : Number(s.fps);
    const fpsText = Number.isInteger(fps) ? String(fps) : fps.toFixed(3);
    const cli = 'Screen the file with the command line, which reads every frame with its own timing.';
    let reader = frames
      ? new FrameReader(frames, total, lengthKnown && duration <= MAX_SECONDS, async (t) => {
          await seekTo(t);
          const frame = shownFrame(v);
          frame?.close();
          return frame && frame.timestamp / 1e6;
        })
      : null;
    if (!(await reader?.begin(initialTime))) reader = null;
    const display = displayFor(s.display, W, H, 'video');
    // frames are drawn at the display size, capped at 1280 px wide (the analysis grid follows the display size)
    const k = Math.min(1, 1280 / display.width);
    const fw = Math.max(2, Math.round(display.width * k));
    const fh = Math.max(2, Math.round(display.height * k));
    const start = { type: 'start', width: fw, height: fh, format: 'rgba', displayWidth: display.width, displayHeight: display.height, fps, areaRule: s.area } as const;
    const media = { source: name, kind: 'video', width: W, height: H } as const;
    const lateStart = reader?.lateStart ?? null;
    if (lateStart !== null) {
      release();
      const notes = extraFilesNote ? [extraFilesNote] : [];
      extraFilesNote = '';
      const s3 = (t: number) => +t.toFixed(3);
      const message = `No frame starts before ${s3(total)} s in this browser. The first frame starts at ${s3(lateStart)} s. ${cli}`;
      runJob(signal, async (w) => {
        post(w, { ...start, media: { ...media, fps: 0, notes }, reasons: [{ code: 'incomplete', level: 'warn', message }] });
        post(w, { type: 'end', sampled: false });
      }, name, false, 0);
      return;
    }
    const every = (rate && s.fps === 'auto' && reader?.everyFrame(1 / rate.fps)) || [];
    const shots = every.length ? every : reader?.evenly(fps);
    /** What to say about frames that were or may have been missed. Known only after the last seek. */
    const missedFrames = (): string | null => {
      const { count, missed } = reader?.unread() ?? { count: 0, missed: 0 };
      if (reader?.unchecked) return `This browser did not go on showing or naming the frames it was asked for, so ${reader.unchecked} of the video's ${count} frames could not be checked and flashing in them can be missed. ${cli}`;
      if (rate && missed) {
        const how = every.length ? '' : ` when it was sampled at ${fpsText} fps (its frame rate is ${rate.fps.toFixed(2)})`;
        return `${reader!.named ? '' : 'At least '}${missed} of the video's ${count} frames were not read${how}, so flashing in them can be missed. ${cli}`;
      }
      // Without the browser's word for every frame, go by the frame rate.
      if (reader?.complete || (rate && rate.maxFps <= fps * 1.001)) return null;
      const how = every.length ? 'and this browser could not confirm that it showed every frame' : `so it was sampled at ${fpsText} fps by seeking`;
      if (!rate || !Number.isFinite(rate.maxFps)) return `The video's frame rate could not be read from the file, ${how}; a video with more frames a second can hide flashing between the samples. ${cli}`;
      return `The video has ${ownRateText(rate)} ${every.length ? how : `but was sampled at ${fpsText} fps`}, so flashing between the samples can be missed. ${cli}`;
    };
    const reasons: Reason[] = [];
    if (isCut) reasons.push({ code: 'incomplete', level: 'warn', message: `${cutMessage(cut)} ${cli}` });
    if (!lengthKnown) {
      reasons.push({
        code: 'incomplete',
        level: 'warn',
        message: `The video's length could not be read, so up to ${MAX_SECONDS} s were screened in the browser and anything after that was not. ${cli}`,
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
    const notes = [
      `Decoded by this browser${every.length ? ', seeking to each frame at its own time' : ` and sampled at ${fpsText} fps by seeking, aiming at the middle of each frame`}${rate ? ` (frame rate ${rate.fps.toFixed(3)} fps, read from the ${rate.container === 'mp4' ? 'MP4' : 'WebM'} file)` : ''}.`,
    ];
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
        read: for (let i = 0; i < n; i++) {
          if (signal.aborted) return;
          let t = i / fps;
          let target: number;
          if (shots) ({ t, target } = shots[i]);
          else {
            const end = Number.isFinite(v.duration) ? Math.min(v.duration, total) : total;
            if (t >= end) break;
            target = t + Math.min(end - t, 1 / fps) / 2;
          }
          let found = false;
          let right = false;
          let blank = false;
          let nothing = false;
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
          const img = ctx.getImageData(0, 0, fw, fh);
          post(w, { type: 'frame', data: img.data.buffer, t }, [img.data.buffer]);
          sent++;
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

async function screenGif(blob: Blob, name: string, signal: AbortSignal): Promise<void> {
  const s = settings();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (signal.aborted) return;
  const gif = decodeGif(bytes);
  if (!gif.frames.length) throw new Error('The GIF has no pictures to screen.');
  const seq = loopGifFrames(gif);
  // The worker knows the exact end time, so it does not need the helper's final hold marker.
  if (gif.frames.length > 1) seq.pop();
  const display = displayFor(s.display, gif.width, gif.height, 'gif');
  const total = gif.delays.reduce((sum, delay) => sum + delay, 0) * (seq.length / gif.frames.length);
  const fps = seq.length / total;
  const notes: string[] = [];
  if (gif.loopCount !== null && gif.frames.length > 1) notes.push(`Screened while looping, ${total.toFixed(2)} s.`);
  if (gif.delayClamped) notes.push('Some frame delays were 0 or 0.01 s; screened at 0.1 s as browsers play them.');
  if (gif.transparent) notes.push('Transparent pixels were screened over white.');
  if (extraFilesNote) {
    notes.push(extraFilesNote);
    extraFilesNote = '';
  }
  const reasons: Reason[] = gif.truncated
    ? [{ code: 'incomplete', level: 'warn', message: `The GIF does not end with its trailer, so it was probably cut short; ${gif.frames.length} frames were read and later frames may be missing.` }]
    : [];
  if (gif.damagedFrames) reasons.push({ code: 'incomplete', level: 'warn', message: damagedGifMessage(gif) });
  runJob(signal, async (w) => {
    post(w, { type: 'start', width: gif.width, height: gif.height, format: 'rgba', displayWidth: display.width, displayHeight: display.height, fps, areaRule: s.area, media: { source: name, kind: 'gif', width: gif.width, height: gif.height, notes }, sampled: false, reasons });
    for (let i = 0; i < seq.length; i++) {
      if (signal.aborted) return;
      const copy = gif.frames[seq[i].frame].slice();
      post(w, { type: 'frame', data: copy.buffer, t: seq[i].t }, [copy.buffer]);
      if (i % 30 === 29) await new Promise((r) => setTimeout(r, 0));
    }
    post(w, { type: 'end', endTime: total });
  }, name, false, total);
}

async function screenBlob(blob: Blob, name: string, signal: AbortSignal): Promise<void> {
  const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  if (signal.aborted) return;
  const isGif = head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46;
  if (isGif) return screenGif(blob, name, signal);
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
  const rep = r.before;
  show('report');
  const v = $('verdict');
  v.textContent = VERDICT_WORD[rep.verdict];
  v.className = `verdict ${rep.verdict}`;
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

function select(i: number): void {
  if (!current?.before.media.frames) return;
  const rep = current.before;
  selected = i;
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
  drawField($('fieldmap') as HTMLCanvasElement, snap, region, rep.settings);
  const areaWords = w
    ? changingPlace(w)
      ? `${n0(w.peakArea)} CSS px net changing area, ${Math.round((100 * w.peakArea) / rep.settings.areaLimit)}% of the limit; WCAG does not say whether these count`
      : `${n0(w.peakArea)} CSS px flashing more than 3 times a second, ${Math.round((100 * w.peakArea) / rep.settings.areaLimit)}% of the limit`
    : '';
  $('field-caption').textContent = w
    ? `${w.kind === 'general' ? 'General' : 'Red'} flashes at ${fmt(w.peakTime)}  ·  ${areaWords}  ·  field ${w.region.width} x ${w.region.height} CSS px around the fast flashing area`
    : 'No stretch came near the thresholds, so there is no field to map. The still is from the moment with the most flashing.';
  setChartWidth($('rate-chart').clientWidth);
  $('rate-chart').innerHTML = rateChart(rep, selected);
  $('area-chart').innerHTML = areaChart(rep, selected);
  setChartWidth($('fix-chart').clientWidth);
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
}

function start(blob: Blob, name: string): void {
  run((signal) => screenBlob(blob, name, signal));
}

function setup(): void {
  const file = $('file') as HTMLInputElement;
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    extraFilesNote = '';
    if (f) start(f, f.name);
    file.value = '';
  });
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
    show(current ? 'report' : 'empty');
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
  const list = $('samples');
  list.innerHTML = SAMPLES.map((s) => {
    const spec = CLIPS.find((c) => c.name === s.name)!;
    const ex = spec.expect!.verdict;
    return `<li><button type="button" data-name="${s.name}" aria-pressed="false"><span>${s.label}</span><span class="expect ${ex}" aria-label="expected result ${ex}">${ex}</span></button></li>`;
  }).join('');
  list.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      extraFilesNote = '';
      list.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      const name = b.dataset.name!;
      const spec = CLIPS.find((c) => c.name === name)!;
      runJob(newJob(), async (w) => post(w, { type: 'synthetic', name, areaRule: settings().area }), `${name}`, true, spec.duration);
    }),
  );
  // a synthetic clip can be preselected for screenshots and demos: #sample=<name>
  const m = /sample=([\w.-]+)/.exec(location.hash);
  if (m) (list.querySelector(`button[data-name="${m[1]}"]`) as HTMLButtonElement | null)?.click();
}

setup();
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => current && !$('report').hidden && select(selected), 150);
});
