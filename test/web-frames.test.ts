// Which pictures the page really reads. Every picture carries its own number, and the test reads the numbers and times
// that reach the worker. Nothing is shown on a screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base, browser, dropFile } from './web-page.ts';
import { writeNumberedClip, writeResizedClip, writeTurnedClip } from './vfr-media.ts';
import { writeClip } from './helpers.ts';

async function read(file: string, init = ''): Promise<{ numbers: number[]; times: number[]; reasons: string; notes: string; verdict: string; tried: boolean; title: string }> {
  const page = await browser.newPage();
  await page.addInitScript(`(() => {
    window.__read = [];
    const post = Worker.prototype.postMessage;
    let width = 0;
    Worker.prototype.postMessage = function (m, transfer) {
      if (m.type === 'start') { width = m.width; window.__read = []; }
      if (m.type === 'frame') {
        const pixels = new Uint8Array(m.data);
        const height = pixels.length / 4 / width;
        let number = 0;
        for (let bit = 0; bit < 16; bit++) {
          // A 90 degree turn puts the leftmost column at the bottom.
          const fraction = (bit + 0.5) / 16;
          const pixel = height > width ? Math.floor((1 - fraction) * height) * width + Math.floor(width / 2)
            : Math.floor(height / 2) * width + Math.floor(fraction * width);
          number = number * 2 + (pixels[pixel * 4] > 120 ? 1 : 0);
        }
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
  const verdict = (await page.textContent('#verdict')) ?? '';
  const title = (await page.textContent('#busy-title')) ?? '';
  const tried = await page.evaluate(() => !!(window as unknown as { tried?: boolean }).tried);
  await page.close();
  return { numbers: all.map((x) => x[0]), times: all.map((x) => x[1]), reasons, notes, verdict, tried, title };
}

const holds = [50, 80, 50, 20, 40, 150, 30, 90];
const startOf = (i: number) => Math.floor(i / 8) * 510 + holds.slice(0, i % 8).reduce((a, b) => a + b, 0);
const varied = `floor(N/8)*510+${holds.map((_, i) => `${startOf(i)}*eq(mod(N,8),${i})`).join('+')}`;
const h264 = (clock: number) => ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-video_track_timescale', String(clock)];
const vp9 = ['-c:v', 'libvpx-vp9', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', '-g', '60', '-pix_fmt', 'yuv420p'];

const plain = (clock: number) => [...h264(clock), '-bf', '0'];

const CLIPS: [string, string, number, string, number, string[], (i: number) => number][] = [
  ['23.976 fps with B frames', 'film.mp4', 72, 'N*1001', 24000, h264(24000), (i) => (i * 1001) / 24000],
  ['60 fps on a clock of 1 ms', 'sixty.mp4', 180, 'round(N*1000/60)', 1000, [...h264(1000), '-bsf:v', 'setts=pts=PTS:dts=DTS:duration=17'], (i) => Math.round((i * 1000) / 60) / 1000],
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
    assert.match(r.notes, /WebCodecs|seeking to each frame at its own time/);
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

test('a burst of one-tick holds cannot give an earlier picture the time of a later one when seeking', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-ticks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pts = 'floor(N/10)*9000+gt(mod(N,10),0)*(2999+mod(N,10))';
  const file = writeNumberedClip(join(root, 'ticks.mp4'), 120, pts, 90000, plain(90000));
  const r = await read(file, 'window.VideoDecoder = undefined;');
  assert.match(r.notes, /seeking/);
  assert.ok(r.numbers.length >= 12);
  r.numbers.forEach((n, i) => {
    const tick = Math.floor(n / 10) * 9000 + (n % 10 ? 2999 + n % 10 : 0);
    assert.equal(Math.round(r.times[i] * 90000), tick, `picture ${n} at ${r.times[i]}`);
    assert.ok(!i || n > r.numbers[i - 1]);
  });
  const missed = 120 - r.numbers.length;
  if (missed) assert.match(r.reasons, new RegExp(`${missed} of the video's 120 frames were not read`));
});

const vp8 = ['-c:v', 'libvpx', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p'];
for (const [label, codec] of [['VP8', vp8], ['VP9', vp9]] as const) {
  test(`every frame is read when the picture size changes in the middle: ${label}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const r = await read(writeResizedClip(root, [...codec]));
    assert.match(r.notes, /seeking/);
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
    window.VideoDecoder = undefined;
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
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
  assert.match(r.notes, /WebCodecs/);
  assert.deepEqual(r.times.map((at) => Math.round(at * 1000)), Array.from({ length: 60 }, (_, i) => i * 40));
  assert.doesNotMatch(r.reasons, /not read|could not be checked|its frame rate/);
});

test('a frame the browser never shows is counted in a warning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Give the last frame its full hold too, so a seek can always reach it.
  const file = writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, [...h264(1000), '-bsf:v', 'setts=pts=PTS:dts=DTS:duration=40']);
  // Every seek into the fifth frame, or just after it, ends in the fourth.
  const r = await read(file, `
    window.VideoDecoder = undefined;
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set(t) { time.set.call(this, t >= 0.16 && t < 0.21 ? 0.14 : t); } });
  `);
  assert.match(r.reasons, /1 of the video's 60 frames were not read/);
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i).filter((i) => i !== 4));
});

test('without presentation callbacks repeated pictures are read again but not doubted', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-still-no-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'white.mp4');
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:r=30', '-t', '1', ...plain(1000), file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value: undefined });
  `);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('confirmed repeated pictures are not coverage doubts', async () => {
  const file = await writeClip('pass-single-cut', '.mp4');
  const f = await dropFile(file, undefined, 'window.VideoDecoder = undefined; window.VideoFrame = undefined;');
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('a presentation time inside the frame confirms repeated pictures', async () => {
  const file = await writeClip('pass-single-cut', '.mp4');
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return frameCallback.call(this, (now, metadata) => callback(now, { ...metadata, mediaTime: this.currentTime }));
    };
  `);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('a presentation clock that never agrees gives a warning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-no-clock-agree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'white.mp4');
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:r=30', '-t', '0.3', ...plain(1000), file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return frameCallback.call(this, (now, metadata) => callback(now, { ...metadata, mediaTime: -1 }));
    };
  `, 15000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Warning', f.reasons);
  assert.match(f.reasons, /could not confirm that \d+ frames came up after seeking/);
});

test('a run of hidden pictures is doubtful in every frame', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-hidden-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'hidden.mp4');
  const lum = 'if(lt(N\\,2)\\,235\\,if(mod(N\\,2)\\,235\\,16))';
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=160x120:r=30,geq=lum=${lum}:cb=128:cr=128`, '-t', '1', ...plain(1000), file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return frameCallback.call(this, (now, metadata) => callback(now, { ...metadata, mediaTime: this.currentTime < 0.06 ? this.currentTime : -1 }));
    };
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    let sticking = false;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time,
      set(t) { if (t >= 0.06) sticking = true; time.set.call(this, t); },
    });
    const readImage = OffscreenCanvasRenderingContext2D.prototype.getImageData;
    let kept = null;
    OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const out = readImage.apply(this, args);
      if (this.canvas.width > 16 && args[0] === 0 && args[1] === 0 && args[2] === this.canvas.width && args[3] === this.canvas.height) {
        if (sticking && kept) out.data.set(kept);
        else kept = new Uint8ClampedArray(out.data);
      }
      return out;
    };
  `, 20000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Warning', f.reasons);
  const count = Number(/could not confirm that (\d+) frames/.exec(f.reasons)?.[1] ?? 0);
  assert.ok(count >= 3, f.reasons);
});

test('the exact-end last repeat uses its real hold in the seeking fallback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-end-repeat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'end.mp4');
  const lum = 'if(eq(N\\,24)\\,20\\,16+mod(N\\,2)*4)';
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=160x120:r=25,geq=lum=${lum}:cb=128:cr=128`, '-t', '1', ...plain(1000), '-crf', '0', file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const bytes = readFileSync(file);
  for (const [box, field] of [['mvhd', 20], ['tkhd', 24], ['elst', 12]] as const) {
    const p = bytes.indexOf(box);
    assert.ok(p > 0 && bytes[p + 4] === 0);
    bytes.writeUInt32BE(960, p + field);
  }
  writeFileSync(file, bytes);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    let callbackNumber = 0;
    const cancelled = new Map();
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      const video = this;
      const handle = ++callbackNumber;
      const tell = () => {
        if (!cancelled.has(handle)) return;
        cancelled.delete(handle);
        callback(performance.now(), { mediaTime: video.currentTime });
      };
      cancelled.set(handle, tell);
      video.addEventListener('seeked', tell, { once: true });
      return handle;
    };
    HTMLVideoElement.prototype.cancelVideoFrameCallback = function (handle) {
      const tell = cancelled.get(handle);
      if (tell) this.removeEventListener('seeked', tell);
      cancelled.delete(handle);
    };
  `, 30000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('a second sample inside one source frame needs no new presentation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-two-samples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'gentle.mp4');
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x120:r=30,geq=lum=16+mod(N\\,2)*4:cb=128:cr=128', '-t', '1', ...plain(1000), '-crf', '0', file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, '60', `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value() { return 1; } });
    Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', { value() {} });
  `, 20000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('a small difference off the old sample grid is still a different picture', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-small-difference-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'small.mp4');
  const lum = '16+mod(N\\,2)*200*eq(X\\,1)*eq(Y\\,0)';
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=160x120:r=30,geq=lum=${lum}:cb=128:cr=128`, '-t', '1', ...plain(1000), '-crf', '0', file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value() { return 1; } });
    Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', { value() {} });
  `, 20000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('a hidden tab pauses the check of repeated pictures', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-hidden-tab-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'white.mp4');
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:r=30', '-t', '1', ...plain(1000), file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  // The tab is hidden before a repeated picture is read, or, without presentation callbacks, while the page waits for one.
  const beforeRead = `
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set(t) { time.set.call(this, t); if (t >= 0.4) hide(); } });
    // A browser presents nothing while the tab is hidden.
    const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return frameCallback.call(this, (now, metadata) => {
        if (hidden) this.requestVideoFrameCallback(callback);
        else callback(now, metadata);
      });
    };
  `;
  const whileWaiting = `
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value: undefined });
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      if (document.querySelector('#busy:not([hidden])')) hide();
      const step = (now) => { if (hidden) ask(step); else callback(now); };
      return ask(step);
    };
  `;
  for (const init of [beforeRead, whileWaiting]) {
    const f = await dropFile(file, undefined, `
      window.VideoDecoder = undefined;
      window.VideoFrame = undefined;
      let hidden = false;
      let hiddenOnce = false;
      Object.defineProperty(Document.prototype, 'hidden', { get: () => hidden });
      const hide = () => {
        if (hiddenOnce) return;
        hidden = hiddenOnce = true;
        setTimeout(() => {
          const title = document.getElementById('busy-title').textContent;
          hidden = false;
          document.dispatchEvent(new Event('visibilitychange'));
          if (title !== 'Waiting until this tab is in front') throw new Error('The page did not say that it waits: ' + title);
        }, 1500);
      };
      ${init}
    `, 30000);
    assert.deepEqual(f.errors, []);
    assert.equal(f.verdict, 'Pass', f.reasons);
    assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
  }
});

test('repeated samples are not doubted when the times of the frames are not known', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-unlisted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'gentle.webm');
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x120:r=30,geq=lum=16+mod(N\\,2)*4:cb=128:cr=128', '-t', '1', ...vp9, file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  // Bytes after the last cluster: the list of frames does not count as complete, but the rate is known.
  writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from([0, 0, 0])]));
  const f = await dropFile(file, '60', `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
  `, 30000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Pass', f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('unchecked frames are reported before doubtful repeats', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-message-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'priority.mp4');
  const lum = 'if(lt(N\\,24)\\,16+mod(N\\,2)*4\\,200)';
  const enc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=160x120:r=30,geq=lum=${lum}:cb=128:cr=128`, '-t', '2', ...plain(1000), '-crf', '0', file], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const f = await dropFile(file, undefined, `
    window.VideoDecoder = undefined;
    const Frame = VideoFrame;
    window.VideoFrame = function (v) {
      if (v.currentTime > 0.8) throw new Error('no frame');
      return new Frame(v);
    };
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value() { return 1; } });
    Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', { value() {} });
  `, 20000);
  assert.deepEqual(f.errors, []);
  assert.match(f.reasons, /could not be checked/, f.reasons);
  assert.doesNotMatch(f.reasons, /could not confirm/, f.reasons);
});

test('finishing a video cancels its presentation callback', async () => {
  const file = await writeClip('pass-single-cut', '.mp4');
  const page = await browser.newPage();
  try {
    // The page asks for callbacks only where the browser does not name its frames.
    await page.addInitScript(`
      window.VideoDecoder = undefined;
      window.VideoFrame = undefined;
      window.__cancelled = 0;
      const ask = HTMLVideoElement.prototype.requestVideoFrameCallback;
      const cancel = HTMLVideoElement.prototype.cancelVideoFrameCallback;
      if (ask) HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) { return ask.call(this, callback); };
      if (cancel) HTMLVideoElement.prototype.cancelVideoFrameCallback = function (handle) { window.__cancelled++; return cancel.call(this, handle); };
    `);
    await page.goto(`${base}/index.html`);
    await page.setInputFiles('#file', file);
    await page.waitForSelector('#report:not([hidden]), #error:not([hidden])');
    assert.equal(await page.locator('#error:not([hidden])').count(), 0, await page.textContent('#error-text'));
    assert.ok((await page.evaluate(() => (window as unknown as { __cancelled: number }).__cancelled)) > 0, 'cancelVideoFrameCallback was not called');
  } finally {
    await page.close();
  }
});

test('without the name of each frame the page goes by the frame rate, as before', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frames-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Exercise the seeking fallback. Firefox gives every frame from the element the time 0.
  const firefox = `window.VideoDecoder = undefined; Object.defineProperty(VideoFrame.prototype, 'timestamp', { get() { return 0; } });`;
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
import { cutShort, detectFrameRate } from '../web/src/framerate.ts';

test('bytes after the last picture of a fragmented MP4 are not called cut short', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frag-tail-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'tail-base.mp4'), 30, 'N*40', 1000,
    [...plain(1000), '-movflags', 'frag_every_frame+empty_moov+default_base_moof']);
  const data = readFileSync(file);
  const wrongFree = Buffer.alloc(8);
  wrongFree.writeUInt32BE(100, 0);
  wrongFree.write('free', 4, 4, 'latin1');
  const tails: [string, Buffer][] = [
    ['id3', Buffer.concat([Buffer.from('TAG', 'latin1'), Buffer.alloc(125)])],
    ['free', wrongFree],
  ];
  for (const [name, tail] of tails) {
    const tailed = join(root, `tail-${name}.mp4`);
    writeFileSync(tailed, Buffer.concat([data, tail]));
    assert.equal(await cutShort(await openAsBlob(tailed)), null, `${name}: the container should make no cut claim`);
    const r = await read(tailed);
    assert.doesNotMatch(r.reasons, /cut short/, `${name}: the page should say nothing about a cut`);
  }
});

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
  const noTimes = settled(0.126) + `window.VideoDecoder = undefined; Object.defineProperty(VideoFrame.prototype, 'timestamp', { get() { return 0; } });`;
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
  const safari = (from: number) => `window.VideoDecoder = undefined; ${settled(0.126)}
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

test('WebCodecs reads both sides of a long pause with B frames', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-pause-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pts = 'N*1000+46000*gte(N,30)';
  const r = await read(writeNumberedClip(join(root, 'pause.mp4'), 74, pts, 60000, h264(60000)));
  assert.doesNotMatch(r.reasons, /not read|could not be checked/);
  assert.deepEqual(r.numbers, Array.from({ length: 74 }, (_, i) => i));
  assert.deepEqual(r.times.map((time) => Math.round(time * 60)), r.numbers.map((i) => i + (i >= 30 ? 46 : 0)));
  assert.match(r.notes, /WebCodecs/);
});

test('WebCodecs decodes the lead in but screens only pictures shown by the edit list', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-edit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = writeNumberedClip(join(root, 'source.mp4'), 60, 'N*40', 1000, plain(1000));
  const file = join(root, 'trim.mp4');
  const cut = spawnSync('ffmpeg', ['-v', 'error', '-ss', '0.4', '-i', source, '-c', 'copy', file], { encoding: 'utf8' });
  assert.equal(cut.status, 0, cut.stderr);
  const rate = await detectFrameRate(await openAsBlob(file));
  assert.ok(rate?.frames?.from, 'the file needs pictures before the cut');
  const r = await read(file);
  assert.match(r.notes, /WebCodecs/);
  assert.deepEqual(r.numbers, Array.from({ length: 50 }, (_, i) => i + 10));
  assert.deepEqual(r.times.map((time) => Math.round(time * 1000)), r.numbers.map((i) => (i - 10) * 40));
});

for (const [name, output] of [
  ['fragmented.mp4', [...h264(1000), '-g', '10', '-movflags', 'frag_keyframe+empty_moov+default_base_moof']],
  ['vp9.webm', vp9],
  ['vp8.webm', vp8],
] as const) {
  test(`WebCodecs reads every picture of ${name} without video element timestamps`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-decode-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = writeNumberedClip(join(root, name), 48, 'N*40', 1000, [...output]);
    const r = await read(file, `window.VideoFrame = class extends VideoFrame {
      constructor(source, ...rest) {
        super(source, ...rest);
        if (source instanceof HTMLVideoElement) Object.defineProperty(this, 'timestamp', { value: 0 });
      }
    };`);
    assert.match(r.notes, /WebCodecs/);
    assert.deepEqual(r.numbers, Array.from({ length: 48 }, (_, i) => i));
    assert.deepEqual(r.times.map((time) => Math.round((time - r.times[0]) * 1000)), r.numbers.map((i) => i * 40));
  });
}

for (const [label, fault] of [
  ['unsupported codec', 'static async isConfigSupported() { window.tried = true; return { supported: false }; }'],
  ['decoder error', 'decode(chunk) { if (window.__read.length >= 8) { window.tried = true; throw new Error("decode failed"); } super.decode(chunk); }'],
  ['wrong first picture', `constructor(init) {
    super({ ...init, output(frame) {
      if (!window.tried) {
        window.tried = true;
        const canvas = new OffscreenCanvas(256, 64);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, 256, 64);
        const other = new VideoFrame(canvas, { timestamp: frame.timestamp });
        frame.close();
        init.output(other);
      } else init.output(frame);
    } });
  }`],
  ['missing last frame', 'decode(chunk) { if (chunk.timestamp === 2360000) window.tried = true; else super.decode(chunk); }'],
]) {
  test(`seeking starts over after a WebCodecs failure: ${label}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'stillfield-fallback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, [...plain(1000), '-bsf:v', 'setts=pts=PTS:dts=DTS:duration=40']);
    const r = await read(file, `window.VideoDecoder = class extends VideoDecoder { ${fault} };`);
    assert.ok(r.tried);
    const restarted = label === 'decoder error' || label === 'missing last frame';
    assert.equal(r.title, restarted ? 'Screening again from the start' : 'Screening');
    assert.equal(r.notes.includes('started over with the video player'), restarted);
    assert.match(r.notes, /seeking/);
    assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
    assert.match(r.notes, /60 frames/);
    assert.doesNotMatch(r.reasons, /not read|could not be checked/);
  });
}

test('the first picture is read before the page asks for frame callbacks', async (t) => {
  // WebKit in a hidden tab ended the first seek with the last picture still up, but only while a callback was pending.
  // Nothing comes before the first picture, so the check of repeated pictures cannot find that.
  const root = mkdtempSync(join(tmpdir(), 'stillfield-first-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = await read(writeNumberedClip(join(root, 'first.mp4'), 40, 'N*40', 1000, plain(1000)), `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    let pending = false;
    const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      pending = true;
      return frameCallback.call(this, callback);
    };
    const draw = OffscreenCanvasRenderingContext2D.prototype.drawImage;
    OffscreenCanvasRenderingContext2D.prototype.drawImage = function (source, ...rest) {
      if (source instanceof HTMLVideoElement && this.canvas.width > 16 && !window.__read.length && pending) {
        const old = new OffscreenCanvas(this.canvas.width, this.canvas.height);
        old.getContext('2d').fillStyle = '#fff';
        old.getContext('2d').fillRect(0, 0, old.width, old.height);
        return draw.call(this, old, 0, 0);
      }
      return draw.call(this, source, ...rest);
    };
  `);
  assert.match(r.notes, /seeking to each frame at its own time/);
  assert.deepEqual(r.numbers.slice(0, 5), [0, 1, 2, 3, 4]);
});

test('WebCodecs stops before the frame at 300 seconds and reports the limit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'long.mp4'), 65, 'N*5000', 1000, h264(1000));
  const r = await read(file);
  assert.match(r.notes, /WebCodecs/);
  assert.match(r.reasons, /Only the first 300 s/);
  assert.doesNotMatch(r.reasons, /every frame was screened/);
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
  assert.deepEqual(r.times, r.numbers.map((i) => i * 5));
});

test('nearby MP4 samples share bounded reads while the decoder still gets each picture', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-reads-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'steady.mp4'), 90, 'N*40', 1000, [...h264(1000), '-bsf:v', 'setts=pts=PTS:dts=DTS:duration=40']);
  const r = await read(file, `
    const read = Blob.prototype.arrayBuffer;
    let count = 0;
    window.VideoDecoder = class extends VideoDecoder {
      configure(config) {
        Blob.prototype.arrayBuffer = function () {
          if (this.size > 1 << 20) throw new Error('oversize read');
          count++;
          return read.call(this);
        };
        super.configure(config);
      }
      flush() {
        window.tried = count > 1 && count < 10;
        return super.flush();
      }
    };
  `);
  assert.match(r.notes, /WebCodecs/);
  assert.deepEqual(r.numbers, Array.from({ length: 90 }, (_, i) => i));
  assert.ok(r.tried, 'should read several samples at once');
});

test('fragmented MP4 with sound first can locate video relative to the end of the sound', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-interleaved-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = writeNumberedClip(join(root, 'source.mp4'), 60, 'N*40', 1000, [...h264(1000), '-g', '15']);
  const file = join(root, 'audio-first.mp4');
  const mux = spawnSync('ffmpeg', [
    '-v', 'error', '-i', source, '-f', 'lavfi', '-i', 'anullsrc=d=2.5', '-map', '1:a', '-map', '0:v',
    '-c:a', 'aac', '-c:v', 'copy', '-movflags', 'frag_keyframe+empty_moov+omit_tfhd_offset', file,
  ], { encoding: 'utf8' });
  assert.equal(mux.status, 0, mux.stderr);
  const r = await read(file);
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
  assert.match(r.notes, /WebCodecs/);
  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,size', '-of', 'json', file,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const rate = await detectFrameRate(await openAsBlob(file), true);
  assert.deepEqual(rate?.samples?.list.map((s) => [s.offset, s.size]),
    JSON.parse(probe.stdout).packets.map((p: { pos: string; size: string }) => [+p.pos, +p.size]));
});

test('a picture starting exactly at the end of the movie edit is read without a warning', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-end-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'end.mp4'), 48, 'N*500', 1000, h264(1000));
  // Some versions of ffmpeg leave the final packet at 23.5 s with the edit ending there too.
  // Keep that exact edit even on versions that give the last picture a hold.
  const bytes = readFileSync(file);
  for (const [box, field] of [['mvhd', 20], ['tkhd', 24], ['elst', 12]] as const) {
    const p = bytes.indexOf(box);
    assert.ok(p > 0 && bytes[p + 4] === 0);
    bytes.writeUInt32BE(23500, p + field);
  }
  writeFileSync(file, bytes);
  const r = await read(file);
  assert.deepEqual(r.numbers, Array.from({ length: 48 }, (_, i) => i));
  assert.match(r.notes, /48 frames/);
  assert.equal(r.verdict, 'Pass');
  assert.doesNotMatch(r.reasons, /not read|could not be checked/);
  assert.match(r.notes, /WebCodecs/);
});

/** One colour for each picture, 30 a second, as the encoder gets it: 8 or 10 bit Y, U and V. */
function writeColours(file: string, pictures: number[][], output: string[], ten = false): string {
  const width = 320, height = 180, area = width * height;
  const raw = pictures.map(([y, u, v]) => {
    const planes = new (ten ? Uint16Array : Uint8Array)(area * 1.5);
    planes.fill(y, 0, area).fill(u, area, area * 1.25).fill(v, area * 1.25);
    return Buffer.from(planes.buffer);
  });
  const pix = ten ? 'yuv420p10le' : 'yuv420p';
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', pix, '-s', `${width}x${height}`, '-r', '30', '-i', '-',
    ...output, '-pix_fmt', pix, file], { input: Buffer.concat(raw) });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}
const pictures = (n: number, at: (i: number) => number[]) => Array.from({ length: n }, (_, i) => at(i));
const x264 = (params: string) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '4', '-bf', '0', '-x264-params', params];

test('a black start does not hide that the decoder reads the colours in another way', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-colours-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The file does not name its colours. As BT.709, which the decoder takes, these two are nearly as bright as each other.
  const flash = [[164, 60, 60], [164, 158, 172]];
  const file = writeColours(join(root, 'black.webm'), pictures(120, (i) => (i < 30 ? [16, 128, 128] : flash[Math.floor((i * 8) / 30) % 2])),
    ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '4', '-deadline', 'realtime', '-cpu-used', '8']);
  const r = await dropFile(file);
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Fail', r.reasons);
});

test('an MP4 with over a million samples warns that it was sampled', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-many-samples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'many.mp4'), 30, 'N*40', 1000, h264(1000));
  const bytes = readFileSync(file);
  const stts = bytes.indexOf(Buffer.from('stts'));
  assert.ok(stts > 0, 'no stts box');
  assert.ok(bytes.includes(Buffer.from('ctts')), 'no ctts box');
  const entries = bytes.readUInt32BE(stts + 8);
  let samples = 0;
  for (let i = 0; i < entries; i++) samples += bytes.readUInt32BE(stts + 12 + i * 8);
  assert.equal(samples, 30);
  bytes.writeUInt32BE(1_000_001, stts + 12);
  writeFileSync(file, bytes);
  const rate = await detectFrameRate(await openAsBlob(file));
  assert.equal(rate?.frames, null);
  assert.equal(rate?.tooManySamples, true);
  const r = await read(file);
  assert.match(r.reasons, /1,000,000 video samples/);
  assert.match(r.reasons, /sampled at .* fps by seeking/);
});

test('a video whose colours change in the middle, or are HDR, is left to the video element', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-joined-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grey = (y: number, u = 128) => pictures(30, () => [y, u, u]);
  const bt709 = 'colorprim=bt709:transfer=bt709:colormatrix=bt709';
  writeColours(join(root, 'full.mp4'), grey(120), x264(`fullrange=on:${bt709}`));
  writeColours(join(root, 'limited.mp4'), grey(120), x264(`fullrange=off:${bt709}`));
  writeFileSync(join(root, 'list.txt'), "file 'full.mp4'\nfile 'limited.mp4'\n");
  const joined = join(root, 'joined.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'concat', '-i', join(root, 'list.txt'), '-c', 'copy', joined], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const hdr = writeColours(join(root, 'hdr.mp4'), grey(400, 512), x264('colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc'), true);
  assert.match((await read(join(root, 'full.mp4'))).notes, /WebCodecs/);
  for (const file of [joined, hdr]) {
    const { notes, reasons } = await read(file);
    assert.match(notes, /seeking/, file);
    assert.doesNotMatch(reasons, /not read|could not be checked/);
  }
});

test('a video longer than the limit and than its header says is compared from its first picture', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-header-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'long.webm'), 65, 'N*5000', 1000, vp9);
  const bytes = readFileSync(file);
  const p = bytes.indexOf(Buffer.from([0x44, 0x89, 0x88])); // Duration, 8 bytes
  assert.ok(p > 0 && bytes.readDoubleBE(p + 3) > 300_000);
  bytes.writeDoubleBE(290_000, p + 3);
  writeFileSync(file, bytes);
  const r = await read(file);
  assert.match(r.notes, /WebCodecs/);
  assert.match(r.reasons, /Only the first 300 s/);
  assert.deepEqual(r.numbers, Array.from({ length: 60 }, (_, i) => i));
});

test('the message of a broken analysis stays, and nothing starts over', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-broken-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeNumberedClip(join(root, 'steady.mp4'), 60, 'N*40', 1000, plain(1000));
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.addInitScript(`{
    window.starts = 0;
    let frames = 0;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, transfer) {
      if (m.type === 'start') window.starts++;
      if (m.type === 'frame' && ++frames === 10) this.dispatchEvent(new MessageEvent('message', { data: { type: 'error', message: 'the analysis broke' } }));
      return post.call(this, m, transfer);
    };
  }`);
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#error:not([hidden])');
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('#error:not([hidden])').count(), 1);
  assert.equal(await page.textContent('#error-text'), 'the analysis broke');
  assert.equal(await page.evaluate(() => (window as unknown as { starts: number }).starts), 1);
});
