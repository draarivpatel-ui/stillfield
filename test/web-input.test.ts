// Drive the page's file input and the real worker handler in Node, stopping before canvas rendering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omggif from 'omggif';
import { OUT, runCli } from './helpers.ts';
import { screen } from '../src/node/screen.ts';
import type { FromWorker, ToWorker } from '../web/src/protocol.ts';

const file = Object.assign(new EventTarget(), { files: [] as File[] });
const cancel = new EventTarget();
const figures = { innerHTML: '' };
let worker: Worker;
const errorText = { textContent: '' };
const element = Object.assign(new EventTarget(), {
  querySelectorAll: () => [], setAttribute() {}, style: {},
  parentElement: { querySelector: () => ({ setAttribute() {} }) },
});
const scope = {
  onmessage: null as null | ((event: { data: ToWorker }) => void),
  postMessage(message: FromWorker) {
    if (message.type === 'done') result.resolve(message);
    if (message.type === 'error') result.reject(new Error(message.message));
  },
};
let result = Promise.withResolvers<Extract<FromWorker, { type: 'done' }>>();
Object.assign(globalThis, {
  self: scope, location: { hash: '' },
  window: { addEventListener() {}, matchMedia: () => ({ matches: false }) },
  getComputedStyle: () => ({ fontSize: '16px' }),
  ResizeObserver: class { observe() {} },
  document: Object.assign(new EventTarget(), {
    hidden: false,
    body: element,
    querySelectorAll: () => [],
    getElementById: (id: string) => {
      if (id === 'file') return file;
      if (id === 'figures') return figures;
      if (id === 'cancel') return cancel;
      if (id === 'error-text') return errorText;
      if (id === 'area') return { value: 'wcag' };
      if (id === 'fps') return { value: 'auto' };
      if (id === 'display') return { value: 'native' };
      return element;
    },
  }),
  Worker: class {
    constructor() { worker = this as unknown as Worker; }
    postMessage(data: ToWorker) { scope.onmessage!({ data }); }
    terminate() {}
  },
});
await import('../web/src/worker.ts');
await import('../web/src/main.ts');

test('a short final video picture still counts toward the flash limit', async () => {
  const path = join(OUT, 'short-last-picture.mp4');
  // Seven 100 ms holds, then one 10 ms hold. The last change makes the screen fail.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
    'color=black:s=160x160:r=100,geq=lum=if(mod(N\\,2)\\,235\\,16):cb=128:cr=128,setpts=10*N',
    '-frames:v', '8', '-fps_mode', 'passthrough', '-c:v', 'libx264', '-bf', '0', path]);
  const direct = await screen(path, { display: 'native' });
  assert.equal(direct.verdict, 'fail');
  assert.equal(direct.media.duration, 0.71);
  // Emulate seeking on the known picture boundaries. The page reads the real MP4 timing.
  class Video extends EventTarget {
    videoWidth = 160;
    videoHeight = 160;
    duration = direct.media.duration;
    picture = 0;
    set currentTime(t: number) {
      this.picture = Math.floor(t * 10);
      queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
    }
    removeAttribute() {}
    load() {}
  }
  const video = new Video();
  Object.assign(document, { createElement: () => {
    queueMicrotask(() => video.dispatchEvent(new Event('loadeddata')));
    return video;
  } });
  Object.assign(globalThis, { OffscreenCanvas: class {
    getContext() { return this; }
    clearRect() {}
    fillRect() {}
    drawImage() {}
    getImageData() {
      const data = new Uint8ClampedArray(160 * 160 * 4).fill(video.picture % 2 ? 255 : 0);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      return { data };
    }
  } });
  file.files = [new File([readFileSync(path)], 'short.mp4')];
  result = Promise.withResolvers();
  file.dispatchEvent(new Event('change'));
  const { before } = await result.promise;
  assert.equal(before.verdict, direct.verdict);
  assert.equal(before.media.frames, 8);
  assert.equal(before.media.duration, direct.media.duration);
});

test('replacing a video still waiting for its first picture releases its URL', async () => {
  const videos: { src: string }[] = [];
  Object.assign(document, {
    createElement() {
      const video = Object.assign(new EventTarget(), { src: '', removeAttribute() {}, load() {} });
      videos.push(video);
      return video;
    },
  });
  for (let i = 0; i < 2; i++) {
    file.files = [new File(['video'], `${i}.mp4`)];
    file.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(videos.length, 2);
  await assert.rejects(fetch(videos[0].src));
  assert.equal(await (await fetch(videos[1].src)).text(), 'video');
  cancel.dispatchEvent(new Event('click'));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(fetch(videos[1].src));
});

test('a video that never loads its first picture times out and releases its URL', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), { src: '', removeAttribute() {}, load() {} });
  Object.assign(document, { createElement: () => video });
  file.files = [new File(['video'], 'stalled.mp4')];
  file.dispatchEvent(new Event('change'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(video.src.startsWith('blob:'));
  t.mock.timers.tick(30000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(errorText.textContent, /timed out/i);
  await assert.rejects(fetch(video.src));
});

test('the limit for the first picture does not run while the tab is hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), { src: '', removeAttribute() {}, load() {} });
  Object.assign(document, { hidden: true, createElement: () => video });
  errorText.textContent = '';
  file.files = [new File(['video'], 'waiting.mp4')];
  file.dispatchEvent(new Event('change'));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(120000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errorText.textContent, '');
  Object.assign(document, { hidden: false });
  document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(29999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errorText.textContent, '');
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(errorText.textContent, /timed out/i);
});

test('the page counts GIF pictures and their final hold once, before and after filtering', async () => {
  for (const loops of [1, 2]) {
    const bytes = new Uint8Array(1024);
    const writer = new omggif.GifWriter(bytes, 2, 2, loops === 1 ? {} : { loop: 0 });
    const palette = [0, 0xffffff];
    writer.addFrame(0, 0, 2, 2, [0, 0, 0, 0], { palette, delay: 10 });
    writer.addFrame(0, 0, 2, 2, [1, 1, 1, 1], { palette, delay: 390 });
    file.files = [new File([bytes.slice(0, writer.end())], 'held.gif')];
    result = Promise.withResolvers();
    file.dispatchEvent(new Event('change'));
    const { before, after } = await result.promise;
    for (const report of [before, after]) {
      assert.equal(report.media.duration, 4 * loops);
      assert.equal(report.media.frames, 2 * loops);
      assert.equal(report.media.fps, 0.5);
      assert.deepEqual(report.timeline?.t, loops === 1 ? [0, 0.1] : [0, 0.1, 4, 4.1]);
    }
  }
});

test('Time over the rule includes both bursts in the GIF and agrees with the file report', async () => {
  const bytes = new Uint8Array(16384);
  const gif = new omggif.GifWriter(bytes, 160, 160, { palette: [0, 0xffffff, 0x7f7f7f, 0xff0000] });
  for (const base of [0, 2]) {
    for (let i = 0; i < 8; i++) {
      gif.addFrame(0, 0, 160, 160, new Uint8Array(160 * 160).fill(base + i % 2), { delay: i === 7 ? 130 : 10 });
    }
  }
  const data = bytes.slice(0, gif.end());
  const path = join(OUT, 'two-bursts.gif');
  writeFileSync(path, data);
  const cli = runCli([path, '--json', '--timeline']);
  assert.equal(cli.code, 1, cli.stderr);
  const report = JSON.parse(cli.stdout);
  file.files = [new File([data], 'two-bursts.gif')];
  result = Promise.withResolvers();
  file.dispatchEvent(new Event('change'));
  const done = await result.promise;
  assert.deepEqual(done.before.timeline, report.timeline);
  assert.equal(done.before.general.failSeconds, 0.4);
  assert.equal(done.before.red.failSeconds, 0.4);
  // Exercise the page's report text without drawing the canvases.
  Object.assign(element, {
    tBodies: [element], clientWidth: 640,
    getContext: () => new Proxy({}, { get: () => () => {} }),
  });
  worker.onmessage!({ data: { ...done, stills: [], snaps: [] } } as MessageEvent);
  assert.match(figures.innerHTML, /Time over the rule<\/dt><dd>0\.8<small>s/);
  assert.equal(report.failSeconds, 0.8);
  assert.equal(done.before.failSeconds, report.failSeconds);
});
