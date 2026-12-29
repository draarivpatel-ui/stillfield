// Which pictures the page really reads. Every picture carries its own number, and the test reads the numbers and times
// that reach the worker. Nothing is shown on a screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base, browser, dropFile } from './web-page.ts';
import { writeNumberedClip, writeResizedClip, writeTurnedClip } from './vfr-media.ts';

async function read(file: string, init = ''): Promise<{ numbers: number[]; times: number[]; reasons: string; notes: string }> {
  const page = await browser.newPage();
  await page.addInitScript(`(() => {
    window.__read = [];
    const post = Worker.prototype.postMessage;
    let width = 0;
    Worker.prototype.postMessage = function (m, transfer) {
      if (m.type === 'start') width = m.width;
      if (m.type === 'frame') {
        const pixels = new Uint8Array(m.data);
        const row = Math.floor(pixels.length / 8 / width) * width;
        let number = 0;
        for (let bit = 0; bit < 16; bit++) number = number * 2 + (pixels[(row + Math.floor((bit + 0.5) * width / 16)) * 4] > 120 ? 1 : 0);
        window.__read.push([number, m.t]);
      }
      return post.call(this, m, transfer);
    };
    ${init}
  })();`);
  await page.goto(`${base}/index.html`);
  await page.selectOption('#display', 'native');
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden]), #error:not([hidden])', { timeout: 90000 });
  assert.equal(await page.locator('#error:not([hidden])').count(), 0, (await page.textContent('#error-text')) ?? '');
  const all = await page.evaluate(() => (window as unknown as { __read: [number, number][] }).__read);
  const reasons = (await page.textContent('#reasons')) ?? '';
  const notes = (await page.textContent('#media-line')) ?? '';
  await page.close();
  return { numbers: all.map((x) => x[0]), times: all.map((x) => x[1]), reasons, notes };
}

const holds = [50, 80, 50, 20, 40, 150, 30, 90];
const startOf = (i: number) => Math.floor(i / 8) * 510 + holds.slice(0, i % 8).reduce((a, b) => a + b, 0);
const varied = `floor(N/8)*510+${holds.map((_, i) => `${startOf(i)}*eq(mod(N,8),${i})`).join('+')}`;
const h264 = (clock: number) => ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-video_track_timescale', String(clock)];
const vp9 = ['-c:v', 'libvpx-vp9', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', '-g', '60', '-pix_fmt', 'yuv420p'];

const plain = (clock: number) => [...h264(clock), '-bf', '0'];

const CLIPS: [string, string, number, string, number, string[], (i: number) => number][] = [
  ['23.976 fps with B frames', 'film.mp4', 72, 'N*1001', 24000, h264(24000), (i) => (i * 1001) / 24000],
  ['60 fps on a clock of 1 ms', 'sixty.mp4', 180, 'round(N*1000/60)', 1000, h264(1000), (i) => Math.round((i * 1000) / 60) / 1000],
  ['a short fast stretch in 60 fps', 'burst.mp4', 367, 'N*10-min(67,max(0,N-150))', 600, h264(600), (i) => (i * 10 - Math.min(67, Math.max(0, i - 150))) / 600],
  ['240 fps', 'fast.mp4', 240, 'N*375', 90000, h264(90000), (i) => i / 240],
  ['holds from 20 to 150 ms in MP4', 'varied.mp4', 48, varied, 1000, plain(1000), (i) => startOf(i) / 1000],
  ['holds from 20 to 150 ms in WebM', 'varied.webm', 49, varied, 1000, vp9, (i) => startOf(i) / 1000],
  ['a freeze of 10 s', 'freeze.mp4', 60, 'N*33+10000*gte(N,30)', 1000, plain(1000), (i) => (i * 33 + (i >= 30 ? 10000 : 0)) / 1000],
  ['a WebM that starts late', 'late.webm', 60, 'N*40+700', 1000, vp9, (i) => (i * 40 + 700) / 1000],
];

for (const [label, name, frames, pts, clock, output, time] of CLIPS) {
  test(`every frame is read once, at its own time: ${label}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const r = await read(writeNumberedClip(join(root, name), frames, pts, clock, output));
    assert.deepEqual(r.numbers, Array.from({ length: frames }, (_, i) => i));
    r.times.forEach((at, i) => assert.ok(Math.abs(at - time(i)) < 5e-6, `frame ${i} at ${at}, not ${time(i)}`));
    assert.doesNotMatch(r.reasons, /not read|its frame rate|frame rate could not/);
    assert.match(r.notes, /seeking to each frame at its own time/);
  });
}

for (const [name, output] of [['cut.webm', vp9], ['cut.mkv', plain(1000)]] as const) {
  test(`every frame that a cut file still has is read, and its length ends there: ${name}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = writeNumberedClip(join(root, name), 75, 'N*40', 1000, [...output]);
    const data = readFileSync(file);
    writeFileSync(file, data.subarray(0, Math.floor(data.length * 0.6)));
    const r = await read(file);
    const n = r.numbers.length;
    assert.ok(n > 10 && n < 75, `${n} frames`);
    assert.deepEqual(r.numbers, Array.from({ length: n }, (_, i) => i));
    assert.match(r.reasons, /cut short/);
    assert.match(r.notes, /seeking to each frame at its own time/);
    assert.match(r.notes, new RegExp(`${(n * 0.04).toFixed(2)} s  ·  ${n} frames`));
  });
}

// How many of these frames can be reached depends on the version of Chromium, and for a last frame that starts right
// at the end also on chance.
const HARD: [string, string, number, string[], (i: number) => number][] = [
  ['B frames with uneven holds', varied, 1000, h264(1000), (i) => startOf(i) / 1000],
  ['holds of one tick of 1/90000 s', 'floor(N/4)*9000+eq(mod(N,4),1)*3000+eq(mod(N,4),2)*3001+eq(mod(N,4),3)*3100', 90000, plain(90000),
    (i) => (Math.floor(i / 4) * 9000 + [0, 3000, 3001, 3100][i % 4]) / 90000],
  ['an MP4 without an edit list', 'N*40', 1000, [...h264(1000), '-use_editlist', '0'], (i) => (i * 40 + 80) / 1000],
  ['an MP4 that starts late and ends after the length in its header', 'N*40', 1000, [...h264(1000), '-output_ts_offset', '0.2'], (i) => (i * 40 + 200) / 1000],
];
for (const [label, pts, clock, output, time] of HARD) {
  test(`every frame is read or counted: ${label}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const r = await read(writeNumberedClip(join(root, 'hard.mp4'), 48, pts, clock, output));
    r.numbers.forEach((n, i) => {
      assert.ok(!i || n > r.numbers[i - 1], `out of order: ${r.numbers}`);
      assert.ok(Math.abs(r.times[i] - time(n)) < 5e-6, `frame ${n} at ${r.times[i]}, not ${time(n)}`);
    });
    assert.ok(r.numbers.length > 24, `only ${r.numbers.length} read`);
    const missed = 48 - r.numbers.length;
    if (missed) assert.match(r.reasons, new RegExp(`${missed} of the video's 48 frames were not read`));
    else assert.doesNotMatch(r.reasons, /not read|its frame rate/);
  });
}

const vp8 = ['-c:v', 'libvpx', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p'];
for (const [label, codec] of [['VP8', vp8], ['VP9', vp9]] as const) {
  test(`every frame is read when the picture size changes in the middle: ${label}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const r = await read(writeResizedClip(root, [...codec]));
    assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
    r.times.forEach((at, i) => assert.ok(Math.abs(at - i * 0.04) < 0.003, `frame ${i} at ${at}`));
    assert.doesNotMatch(r.reasons, /not read|could not be checked|its frame rate/);
  });
}

test('a browser that stops naming its frames in the middle always gets a warning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, plain(1000));
  // From 0.8 s on, no frame can be had from the video.
  const r = await read(file, `
    const Frame = VideoFrame;
    window.VideoFrame = function (v) {
      if (v.currentTime > 0.8) throw new Error('no frame');
      return new Frame(v);
    };
  `);
  assert.match(r.reasons, /4\d of the video's 60 frames could not be checked/);
  assert.ok(r.numbers.length >= 57, `${r.numbers.length} pictures`);
});

test('every frame of a turned video is read', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = await read(writeTurnedClip(join(root, 'turned.mp4'), writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, plain(1000))));
  assert.match(r.notes, /64 x 256/);
  assert.deepEqual(r.times.map((at) => Math.round(at * 1000)), Array.from({ length: 60 }, (_, i) => i * 40));
  assert.doesNotMatch(r.reasons, /not read|could not be checked|its frame rate/);
});

test('a frame the browser never shows is counted in a warning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, h264(1000));
  // Every seek into the fifth frame, or just after it, ends in the fourth.
  const r = await read(file, `
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set(t) { time.set.call(this, t >= 0.16 && t < 0.21 ? 0.14 : t); } });
  `);
  assert.match(r.reasons, /1 of the video's 60 frames were not read/);
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i).filter((i) => i !== 4));
});

test('without the name of each frame the page goes by the frame rate, as before', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Firefox gives every frame the time 0.
  const firefox = `Object.defineProperty(VideoFrame.prototype, 'timestamp', { get() { return 0; } });`;
  const steady = await read(writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, h264(1000)), firefox);
  assert.doesNotMatch(steady.reasons, /not read|its frame rate/);
  // Every frame is asked for once. Which one came up cannot be checked without its name.
  assert.deepEqual(steady.times.map((t) => Math.round(t * 1000)), Array.from({ length: 60 }, (_, i) => i * 40));
  const fast = await read(writeNumberedClip(join(root, 'fast.mp4'), 240, 'N*375', 90000, h264(90000)), firefox);
  assert.match(fast.reasons, /240\.00 frames a second .*could not confirm/);
});

// ---------------------------------------------------------------- fragmented MP4 in Chromium

import { spawnSync } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { detectFrameRate } from '../web/src/framerate.ts';

test('fragmented MP4 with frag_keyframe (no empty_moov) and B-frames: edit list does not cut frames after the first fragment', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frag-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Several fragments (keyframe every 10 frames), B-frames for composition offsets, and initial
  // samples in moov because empty_moov is not used.
  const file = join(root, 'frag-bframes.mp4');
  const r = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30',
    '-t', '3',
    '-c:v', 'libx264', '-bf', '2', '-g', '10', '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe',
    file,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  // How many frames the file really has, from ffprobe.
  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time',
    '-of', 'csv=p=0', file,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const expected = probe.stdout.trim().split('\n').map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
  assert.ok(expected.length > 20, `expected several fragments, got ${expected.length} frames`);

  // What our reader returns.
  const rate = await detectFrameRate(await openAsBlob(file));
  assert.ok(rate, 'no rate from fragmented file with initial samples');
  assert.ok(rate!.frames, 'no frame times');
  const { from, to, at } = rate!.frames!;
  // The edit list must not cut off frames after the first fragment.
  assert.equal(to - from, expected.length, `edit list shows ${to - from} of ${expected.length} frames (from=${from}, to=${to}, total=${at.length})`);

  // In Chromium, every frame is reached by seeking. B-frames can make some frames hard to reach,
  // as the existing HARD tests also find; what matters is that the edit list does not cut whole
  // fragments off and that any missed frame is counted in a warning.
  const result = await read(file);
  assert.ok(result.numbers.length > expected.length / 2, `only ${result.numbers.length} of ${expected.length} frames read in Chromium`);
  const missed = expected.length - result.numbers.length;
  if (missed > 2) assert.match(result.reasons, new RegExp(`${missed} of the video's \\d+ frames`));
  assert.doesNotMatch(result.reasons, /frame rate could not be read/);
});

// Chromium can call a seek done before its picture is up. The page sees that by the frame's own time, so a test that takes
// the time away waits for the picture first. `starts` are the times that the browser may give the first frame.
const settled = (hold: number, starts = [0]) => `{
  const stamp = Object.getOwnPropertyDescriptor(VideoFrame.prototype, 'timestamp').get;
  const at = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime').get;
  const Frame = window.VideoFrame;
  const add = HTMLVideoElement.prototype.addEventListener;
  const up = (v) => {
    const frame = new Frame(v);
    const age = at.call(v) - stamp.call(frame) / 1e6;
    frame.close();
    return ${JSON.stringify(starts)}.some((start) => age - start > -0.001 && age - start < ${hold});
  };
  HTMLVideoElement.prototype.addEventListener = function (type, ready, ...rest) {
    if (type !== 'seeked') return add.call(this, type, ready, ...rest);
    add.call(this, type, async () => {
      for (let i = 0; i < 40 && !up(this); i++) await new Promise((r) => setTimeout(r, 10));
      ready();
    }, { once: true });
  };
}`;

test('a video that paints nothing after seeking is read from its frames even without reliable times', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-paint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'flash.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=black:s=160x120:r=8,geq=lum=if(mod(N\\,2)\\,235\\,16):cb=128:cr=128', '-t', '2', ...plain(1000), file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  // The first `good` pictures are drawn, and from then on nothing is.
  const broken = (good: number) => `
    const ctx = Object.getPrototypeOf(new OffscreenCanvas(1, 1).getContext('2d'));
    const draw = ctx.drawImage;
    ctx.drawImage = function (source, ...args) {
      if (!(source instanceof HTMLVideoElement) || source.currentTime < ${good} / 8) draw.call(this, source, ...args);
    };
  `;
  const noTimes = settled(0.126) + `Object.defineProperty(VideoFrame.prototype, 'timestamp', { get() { return 0; } });`;
  for (const good of [0, 1, 5]) {
    const recovered = await dropFile(file, undefined, noTimes + broken(good));
    assert.deepEqual(recovered.errors, []);
    assert.equal(recovered.verdict, 'Fail', `${good} good pictures`);
    assert.equal(recovered.played, false);

    // Without a second source the white background must not pass for a picture.
    const blank = await dropFile(file, undefined, broken(good) + 'window.VideoFrame = undefined;');
    assert.match(blank.errors.join(' '), /did not show.*another browser.*command line/);
    assert.notEqual(blank.verdict, 'Pass');
  }

  const slide = join(root, 'slide.mp4');
  const still = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:r=8', '-t', '2', ...plain(1000), slide], { encoding: 'utf8' });
  assert.equal(still.status, 0, still.stderr);
  const white = await dropFile(slide, undefined, noTimes);
  assert.deepEqual(white.errors, []);
  assert.equal(white.verdict, 'Pass');

  // A see-through picture draws nothing either, and that is no fault of the browser.
  const clear = join(root, 'clear.webm');
  const none = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black@0:s=160x120:r=8:d=2,format=rgba',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', clear], { encoding: 'utf8' });
  assert.equal(none.status, 0, none.stderr);
  const through = await dropFile(clear, undefined, noTimes);
  assert.deepEqual(through.errors, []);
  assert.equal(through.verdict, 'Pass');
});

test('nothing on screen before the first picture is no fault of the browser', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-gap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const late = (name: string, blink: string, extra: string[]) => {
    const file = join(root, name);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=160x120:r=8,geq=lum=${blink}:cb=128:cr=128`, '-t', '2', ...extra, file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return file;
  };
  // It flashes only at the start, so that pictures lost there change the answer.
  const flash = 'if(lt(N\\,10)*mod(N\\,2)\\,235\\,16)';
  const start = ['-output_ts_offset', '1'];
  // What Safari does, made in Chromium: no picture and no frame until the first one starts. Chromium moves a seek
  // before that to the first picture, so the time that was asked for is kept beside it.
  const safari = (from: number) => `${settled(0.126, [0, 0.1, 1])}
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    const asked = new WeakMap();
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      configurable: true,
      get() { return asked.get(this) ?? time.get.call(this); },
      set(t) { asked.set(this, t); time.set.call(this, t); },
    });
    const ctx = Object.getPrototypeOf(new OffscreenCanvas(1, 1).getContext('2d'));
    const draw = ctx.drawImage;
    ctx.drawImage = function (source, ...args) {
      if (!(source instanceof HTMLVideoElement) || source.currentTime >= ${from}) draw.call(this, source, ...args);
    };
    const Frame = window.VideoFrame;
    window.VideoFrame = function (source, ...args) {
      if (source instanceof HTMLVideoElement && source.currentTime < ${from}) throw new DOMException('no frame', 'InvalidStateError');
      const frame = new Frame(source, ...args);
      Object.defineProperty(frame, 'timestamp', { value: 0 });
      return frame;
    };
  `;
  const fails = late('late-flash.mp4', flash, [...plain(1000), ...start]);
  const calm = late('late-calm.mp4', '100', [...plain(1000), ...start]);
  const seen = await dropFile(fails, undefined, safari(1));
  assert.deepEqual(seen.errors, []);
  assert.equal(seen.verdict, 'Fail', seen.reasons);
  const still = await dropFile(calm, undefined, safari(1));
  assert.deepEqual(still.errors, []);
  assert.doesNotMatch(still.reasons, /no picture before/);
  // Pictures that come before the first one of the file say that its clock is not the one of the browser.
  const early = await dropFile(calm, undefined, safari(0.5));
  assert.deepEqual(early.errors, []);
  assert.equal(early.verdict, 'Warning');
  assert.match(early.reasons, /no picture before 0\.5\d s/);
  // So does a length without the time before the first picture, also when that time is shorter than one frame.
  const soon = late('soon-calm.mp4', '100', [...plain(1000), '-output_ts_offset', '0.1']);
  for (const [file, from] of [[calm, 1], [soon, 0.1]] as const) {
    const length = (seconds: number) => `Object.defineProperty(HTMLMediaElement.prototype, 'duration', { get() { return ${seconds}; } });`;
    const shifted = await dropFile(file, undefined, length(2) + safari(from));
    assert.deepEqual(shifted.errors, []);
    assert.equal(shifted.verdict, 'Warning', `from ${from} s`);
    assert.match(shifted.reasons, /no picture before \d\.\d+ s/);
    const same = await dropFile(file, undefined, length(2 + from) + safari(from));
    assert.deepEqual(same.errors, []);
    assert.doesNotMatch(same.reasons, /no picture before/);
  }
  // Safari can miss the first picture at the first seek to it, and shows it at the next one.
  const missed = await dropFile(fails, undefined, safari(1) + `{
    const Frame = window.VideoFrame;
    const draw = OffscreenCanvasRenderingContext2D.prototype.drawImage;
    let first = null;
    const up = (v) => !(v instanceof HTMLVideoElement) || v.currentTime < 1 || v.currentTime !== (first ??= v.currentTime);
    OffscreenCanvasRenderingContext2D.prototype.drawImage = function (source, ...args) { if (up(source)) draw.call(this, source, ...args); };
    window.VideoFrame = function (source, ...args) { if (!up(source)) throw new DOMException('no frame', 'InvalidStateError'); return new Frame(source, ...args); };
  }`);
  assert.deepEqual(missed.errors, []);
  assert.equal(missed.verdict, 'Fail', missed.reasons);
  // A gap that goes on after the first picture should be there, or that never ends, is a fault.
  for (const from of [1.6, 9]) assert.match((await dropFile(fails, undefined, safari(from))).errors.join(' '), /did not show/, `until ${from} s`);
});
