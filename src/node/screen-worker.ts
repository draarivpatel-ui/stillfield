// One thread of screen-many.ts: screens the files it is handed, one after the other.
import { parentPort } from 'node:worker_threads';
import { getMarkerContext } from '../core/markers.ts';
import { screen } from './screen.ts';
import type { ScreenOptions } from './screen.ts';

parentPort?.on('message', async ({ input, opts }: { input: string; opts: ScreenOptions }) => {
  try {
    const report = await screen(input, opts);
    parentPort?.postMessage({ report, markerContext: getMarkerContext(report) });
  } catch (e) {
    parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
});
