// Screens a list of files for the command line and the Action. GIFs are decoded and checked by one thread each, so
// several run at the same time. Videos keep their turn: ffmpeg already uses every core for one of them.
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { GIF_FRAME_CACHE_BYTES, GifDecoder } from '../core/gif.ts';
import { setMarkerContext } from '../core/markers.ts';
import type { MarkerContext } from '../core/markers.ts';
import type { Report } from '../core/types.ts';
import { screen } from './screen.ts';
import type { ScreenOptions } from './screen.ts';
import { isPngFile, isUrl, REFERENCE } from './sources.ts';

const MAX_THREADS = 4;
/** Pixels of all GIFs on the threads together, about 90 bytes each while they are checked. A larger one runs alone. */
const MAX_PIXELS = 2 * 1920 * 1080;

/** What a GIF takes while it is screened. */
interface Need {
  pixels: number;
  /** Bytes of its decoded pictures when they are kept, 0 when every loop decodes them again. */
  kept: number;
}

interface Job {
  input: string;
  need: Need | null;
  resolve(report: Report): void;
  reject(error: Error): void;
}

interface Thread {
  worker: Worker;
  job: Job | null;
}

/** Reads the structure of a GIF, not its pictures. A file that cannot be read says why when it is screened. */
function gifNeed(file: string, display: ScreenOptions['display']): Need {
  try {
    const { width, height, decodedPictureBytes: bytes } = new GifDecoder(readFileSync(file));
    const shown = typeof display === 'object' ? display : display === 'fullscreen' ? REFERENCE : { width: 0, height: 0 };
    return { pixels: Math.max(width * height, shown.width * shown.height), kept: bytes <= GIF_FRAME_CACHE_BYTES ? bytes : 0 };
  } catch {
    return { pixels: 0, kept: 0 };
  }
}

/**
 * Returns a function that gives the report of input `index`, or throws what screen() throws for it. Ask for every
 * input once and in order: the threads work ahead, but anything that is not a GIF starts when it is asked for.
 */
export function screenMany(inputs: string[], opts: ScreenOptions, threads = Math.min(MAX_THREADS, availableParallelism())): (index: number) => Promise<Report> {
  const gifs = inputs.map((input) => !isUrl(input) && extname(input).toLowerCase() === '.gif' && !isPngFile(input));
  const count = Math.min(threads, gifs.filter(Boolean).length);
  if (count < 2) return (index) => screen(inputs[index], opts);

  const queue: Job[] = [];
  const results = inputs.map((input, index) => {
    if (!gifs[index]) return null;
    const result = new Promise<Report>((resolve, reject) => {
      queue.push({ input, need: null, resolve, reject });
    });
    result.catch(() => {}); // it is reported when its turn comes
    return result;
  });

  const idle: Thread[] = [];
  let running = 0;
  let pixels = 0;
  let kept = 0;
  const next = (): void => {
    while (queue.length && running < count) {
      // Each GIF is played as if it were alone. All of them together keep no more pictures than one of them may.
      const need = (queue[0].need ??= gifNeed(queue[0].input, opts.display));
      if (running && (pixels + need.pixels > MAX_PIXELS || kept + need.kept > GIF_FRAME_CACHE_BYTES)) break;
      const thread = idle.pop() ?? start();
      const job = (thread.job = queue.shift()!);
      running++;
      pixels += need.pixels;
      kept += need.kept;
      thread.worker.postMessage({ input: job.input, opts });
    }
    // A thread that waits keeps the program alive.
    if (!queue.length) for (const thread of idle.splice(0)) void thread.worker.terminate();
  };
  const start = (): Thread => {
    const thread: Thread = { worker: new Worker(new URL(import.meta.url.endsWith('.ts') ? './screen-worker.ts' : './screen-worker.js', import.meta.url)), job: null };
    /** Ends the job of this thread. A thread that broke down has none left when its exit is reported as well. */
    const end = (usable: boolean, settle: (job: Job) => void): void => {
      const job = thread.job;
      if (!job) return;
      thread.job = null;
      running--;
      pixels -= job.need!.pixels;
      kept -= job.need!.kept;
      if (usable) idle.push(thread);
      settle(job);
      next();
    };
    thread.worker.on('message', (m: { report: Report; markerContext?: MarkerContext } | { error: string }) =>
      end(true, (job) => {
        if (!('report' in m)) return job.reject(new Error(m.error));
        if (m.markerContext) setMarkerContext(m.report, m.markerContext);
        job.resolve(m.report);
      }));
    thread.worker.on('error', (e) => end(false, (job) => job.reject(e instanceof Error ? e : new Error(String(e)))));
    thread.worker.on('exit', (code) => end(false, (job) => job.reject(new Error(`the thread that screened this GIF stopped (code ${code})`))));
    return thread;
  };
  next();
  return (index) => results[index] ?? screen(inputs[index], opts);
}
