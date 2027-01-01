// A first tfdt that is not 0, with no edit list that compensates: a saved part of a stream (the init
// segment and later fragments). The measurements behind these tests (browser times against the
// reader's, on this branch and on today's code) are in the report of this change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeNumberedClip } from './vfr-media.ts';
import { writeClip } from './helpers.ts';
import { base as pageBase, browser, dropFile } from './web-page.ts';
import { dropFirstFragments, numberedClip, packetCount, probeVideo, readNumbers, readerTimes, shiftTfdt, zeroFinalFragmentDuration } from './frag-media.ts';

const FLAGS = 'frag_keyframe+empty_moov+default_base_moof';

test('a saved part of a fragmented stream reads as the browser shows it, and a flashing one fails', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-tfdt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 6 s at 30 fps, one fragment a second; the first two fragment pairs are dropped at box borders,
  // so the first tfdt is 2 s and no edit list compensates (empty_moov writes none).
  const base = numberedClip(join(root, 'base.mp4'), 180, 30, { bf: 0, g: 30, movflags: FLAGS });
  const file = join(root, 'saved.mp4');
  writeFileSync(file, dropFirstFragments(readFileSync(base), 2));
  const total = packetCount(file);

  // The reader's first and last frame times must equal what the browser shows, or the page would
  // seek to wrong places and could pass a flash.
  const browserSays = await probeVideo(file);
  const reader = await readerTimes(file);
  assert.ok(reader && reader.frames, 'no frame times from the saved part');
  assert.ok(browserSays.firstTS !== null && browserSays.lastTS !== null, 'the browser did not name its frames');
  assert.ok(Math.abs(reader.frames.first - browserSays.firstTS) < 0.05, `reader first ${reader.frames.first} but browser shows ${browserSays.firstTS}`);
  assert.ok(Math.abs(reader.frames.last - browserSays.lastTS) < 0.05, `reader last ${reader.frames.last} but browser shows ${browserSays.lastTS}`);

  // Every remaining frame is looked at.
  const r = await readNumbers(file);
  assert.equal(r.error, '', 'the page errored on the file');
  assert.equal(new Set(r.numbers).size, total, `only ${new Set(r.numbers).size} of ${total} frames looked at`);

  // The same cut applied to a clip that flashes at 4 Hz: it fails in the page.
  const flashBase = join(root, 'flash-base.mp4');
  const enc = spawnSync(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-i', await writeClip('fail-full-4hz', '.mp4'),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-bf', '0', '-g', '12', '-x264-params', 'scenecut=0',
      '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000', '-movflags', FLAGS, flashBase,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(enc.status, 0, enc.stderr);
  const flashFile = join(root, 'saved-flash.mp4');
  writeFileSync(flashFile, dropFirstFragments(readFileSync(flashBase), 2));
  const f = await dropFile(flashFile, undefined, undefined, 90000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.verdict, 'Fail', f.reasons);
});

test('a fragmented file whose frames all start 1000 s in still reads their times', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-tfdt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = numberedClip(join(root, 'base.mp4'), 180, 30, { bf: 0, g: 30, movflags: FLAGS });
  const before = await readerTimes(base);
  assert.ok(before && before.frames, 'no frame times from the base file');
  const shifted = join(root, 'shifted.mp4');
  writeFileSync(shifted, shiftTfdt(readFileSync(base), 1000));
  const after = await readerTimes(shifted);
  assert.ok(after && after.frames, 'no frame times after shifting every tfdt by 1000 s');
  assert.ok(Math.abs(after.frames.first - (before.frames.first + 1000)) < 0.05, `first ${after.frames.first}, expected ${before.frames.first + 1000}`);
  assert.ok(Math.abs(after.frames.last - (before.frames.last + 1000)) < 0.05, `last ${after.frames.last}, expected ${before.frames.last + 1000}`);
});

const output = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-g', '1', '-x264-params', 'scenecut=0',
  '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000', '-movflags', FLAGS,
];

test('the page notes when the length of the last picture is unknown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-unknown-hold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const full = writeNumberedClip(join(root, 'full.mp4'), 8, 'N*15000', 30000, output);
  const file = join(root, 'unknown-last.mp4');
  writeFileSync(file, zeroFinalFragmentDuration(readFileSync(full)));
  const r = await readNumbers(file);
  assert.equal(r.error, '', 'the page errored on the file');
  assert.equal(new Set(r.numbers).size, packetCount(file), 'every picture should still be read');
  assert.match(r.notes, /last picture length unknown/);
});

test('a saved tail beyond the browser window reports no screening', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-late-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Keep the init segment and the last 18 fragments of a 310 s stream.
  const full = writeNumberedClip(join(root, 'full.mp4'), 620, 'N*15000', 30000, output);
  const file = join(root, 'tail.mp4');
  writeFileSync(file, zeroFinalFragmentDuration(dropFirstFragments(readFileSync(full), 602)));
  assert.equal((await readerTimes(file))?.frames?.first, 301);
  const page = await browser.newPage();
  t.after(() => page.close());
  // Firefox starts this same tail at zero. Check the real clock first, then exercise the file clock there too.
  const fileClock = `
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time, get() { return 301 + time.get.call(this); }, set(t) { time.set.call(this, Math.max(0, t - 301)); },
    });
    Object.defineProperty(VideoFrame.prototype, 'timestamp', { get() { return 301000000; } });
  `;
  const rebased = (await probeVideo(file)).firstTS === 0;
  if (rebased) {
    await page.goto(`${pageBase}/index.html`);
    await page.setInputFiles('#file', file);
    await page.waitForSelector('#report:not([hidden])');
    assert.match(await page.innerText('#media-line'), /18 frames/);
    await page.addInitScript(fileClock + `
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', { get() { return 309.501; } });
    `);
  }
  await page.goto(`${pageBase}/index.html`);
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden]), #error:not([hidden])');
  assert.equal(await page.isVisible('#error'), false, await page.innerText('#error-text'));
  assert.equal(await page.textContent('#verdict'), 'Warning');
  const reasons = await page.innerText('#reasons');
  assert.match(reasons, /No frame starts before 300 s.*301 s/);
  assert.doesNotMatch(reasons, /Only the first|sampled/);
  assert.doesNotMatch(await page.innerText('#media-line'), /sampled|screened at|seeking/);
  for (const id of ['figures', 'windows-empty', 'field-caption', 'fix-verdict']) assert.equal(await page.isVisible('#' + id), false);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-json')]);
  const report = JSON.parse(readFileSync(await download.path(), 'utf8'));
  assert.equal(report.complete, false);
  assert.equal(report.media.frames, 0);
  assert.equal(report.media.duration, 0);
  assert.equal(report.media.fps, 0);
  assert.doesNotMatch(report.media.notes.join(' '), /sampled|decoded|seeking/i);
  assert.deepEqual(report.reasons.map((r: { code: string }) => r.code), ['no-frames', 'incomplete']);
  await page.click('#samples button[data-name="fail-full-4hz"]');
  await page.waitForSelector('#report:not([hidden]) #fix-verdict:visible');
  assert.equal(await page.textContent('#verdict'), 'Fail');

  // A duration that stays short after seeking to the end must not turn into a claim about 300 s.
  const shorter = await dropFile(file, '30', (rebased ? fileClock : '') + `
    Object.defineProperty(HTMLMediaElement.prototype, 'duration', { get() { return 8.501; } });
  `);
  assert.deepEqual(shorter.errors, []);
  assert.match(shorter.reasons, /No frame starts before 8\.501 s/);
  assert.doesNotMatch(shorter.reasons, /300 s|sampled/);
});

test('a player that clamps every seek beyond 300 s needs no repeated samples even without frame times', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-clamped-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = numberedClip(join(root, 'base.mp4'), 60, 30, { bf: 0, g: 60, movflags: FLAGS });
  const file = join(root, 'late.mp4');
  writeFileSync(file, shiftTfdt(readFileSync(base), 1000));
  const result = await dropFile(file, undefined, `
    window.VideoFrame = undefined;
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    let seeks = 0;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set(t) {
      if (++seeks > 10) throw new Error('repeating the first frame');
      time.set.call(this, t);
    } });
  `);
  assert.deepEqual(result.errors, []);
  assert.equal(result.verdict, 'Warning');
  assert.match(result.reasons, /No frame starts before 300 s.*1000 s/);
  assert.doesNotMatch(result.reasons, /Only the first|sampled/);
});

test('one late picture alone cannot establish where the player clock starts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-single-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = numberedClip(join(root, 'base.mp4'), 1, 30, { bf: 0, g: 30, movflags: FLAGS });
  const file = join(root, 'late.mp4');
  writeFileSync(file, zeroFinalFragmentDuration(shiftTfdt(readFileSync(base), 1000)));
  // WebKit moves its clock on a seek but always names the only picture.
  const result = await dropFile(file, undefined, `
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    let position = 1000;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time, get() { return position; }, set(t) { position = t; time.set.call(this, t); },
    });
  `);
  assert.deepEqual(result.errors, []);
  assert.equal(result.verdict, 'Warning');
  assert.match(result.reasons, /1000 s.*could not confirm where/);
  assert.doesNotMatch(result.reasons, /Only the first 300 s|No frame starts/);
});

test('a late flashing file still fails when the browser seeks from the first picture', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-late-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const zero = join(root, 'zero.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=black:s=160x120:r=8,geq=lum=if(mod(N\\,2)\\,235\\,16):cb=128:cr=128', '-t', '2', ...output, zero], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const file = join(root, 'late.mp4');
  const bytes = readFileSync(zero);
  writeFileSync(file, shiftTfdt(bytes, 301));
  assert.equal((await readerTimes(file))?.frames?.first, 301);
  // The page reads the late file. The decoder sees the same pictures with the first timestamp at zero.
  const rebased = `
    const create = URL.createObjectURL;
    URL.createObjectURL = () => create.call(URL, new Blob([Uint8Array.from(atob('${bytes.toString('base64')}'), c => c.charCodeAt(0))], { type: 'video/mp4' }));
  `;
  // Also try a browser that names frames on the file clock but seeks from zero, and one without names.
  const mixed = `
    const Frame = VideoFrame;
    window.VideoFrame = function (video) {
      return new Frame(video, { timestamp: 301000000 + Math.round(video.currentTime * 1e6) });
    };
  `;
  // A browser can report a seek done while the picture before it is still up. Make that happen on every seek:
  // the first large-pixel read after one is the picture that was up before it.
  const stalePicture = `
    window.VideoDecoder = undefined;
    window.VideoFrame = undefined;
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    let stale = false;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time, set(t) { stale = true; time.set.call(this, t); },
    });
    const readImage = OffscreenCanvasRenderingContext2D.prototype.getImageData;
    let kept = null;
    OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const out = readImage.apply(this, args);
      if (this.canvas.width > 16 && args[0] === 0 && args[1] === 0 && args[2] === this.canvas.width && args[3] === this.canvas.height) {
        if (stale && kept) {
          out.data.set(kept);
          stale = false;
          return out;
        }
        kept = new Uint8ClampedArray(out.data);
        stale = false;
      }
      return out;
    };
  `;
  for (const init of ['', mixed, 'window.VideoFrame = undefined;', stalePicture]) {
    const f = await dropFile(file, undefined, rebased + init);
    assert.deepEqual(f.errors, []);
    assert.equal(f.verdict, 'Fail', f.reasons);
  }
});
