// The web page in Chromium: real files through the drop input, and the page screened by stillfield itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import omggif from 'omggif';
import { PNG } from 'pngjs';
import type { Page } from 'playwright-core';
import { OUT, lastMdat, writeClip } from './helpers.ts';
import { makeApngRgba, pngChunk, solid } from './apng-media.ts';
import { ANIMATED_WEBP, STILL_WEBP } from './webp-media.ts';
import { base, browser, dropFile, root } from './web-page.ts';
import { screen } from '../src/node/screen.ts';

test('the Before and After canvases have an accessible name', async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const tag = (id: string) => html.match(new RegExp(`<canvas[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '';
  const label = (t: string) => /\baria-label="([^"]+)"/.exec(t)?.[1] ?? '';
  const before = tag('still-before');
  const after = tag('still-after');
  assert.match(before, /\brole="img"/, 'the Before canvas needs role="img"');
  assert.match(after, /\brole="img"/, 'the After canvas needs role="img"');
  assert.match(label(before), /before/i, 'the Before canvas needs an aria-label that says what it shows');
  assert.match(label(after), /after/i, 'the After canvas needs an aria-label that says what it shows');
  assert.notEqual(label(before), label(after), 'the two canvases need different labels');
});

test('the file picker accepts PNG files', async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const accept = /<input[^>]*\bid="file"[^>]*\baccept="([^"]+)"/.exec(html)?.[1] ?? '';
  const tokens = accept.split(',').map((x) => x.trim().toLowerCase());
  assert.ok(tokens.includes('.png'), accept);
  assert.ok(tokens.includes('image/png'), accept);
});

test('a still PNG chosen on the page gets the existing video decode message', async () => {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(255);
  const file = join(OUT, 'web-still.png');
  await writeFile(file, PNG.sync.write(png));
  const r = await dropFile(file);
  assert.ok(r.errors.some((e) => e.includes('This browser cannot decode this video')), r.errors.join(' | '));
});

test('animated WebP chosen on the page is not checked, while still WebP keeps the old video error', async () => {
  const animated = join(OUT, 'web-animated.webp');
  const still = join(OUT, 'web-still-control.webp');
  await writeFile(animated, ANIMATED_WEBP);
  await writeFile(still, STILL_WEBP);
  const refused = await dropFile(animated);
  assert.equal(refused.verdict, '');
  assert.equal(refused.rows, 0);
  assert.ok(refused.errors.some((e) => e.includes('Animated WebP is not checked yet, so this file was not checked.')), refused.errors.join(' | '));
  const control = await dropFile(still);
  assert.ok(control.errors.some((e) => e.includes('This browser cannot decode this video')), control.errors.join(' | '));
  assert.ok(!control.errors.some((e) => e.includes('not checked yet')), control.errors.join(' | '));
});

test('a seek that never finishes stops screening with an error', async () => {
  const result = await dropFile(await writeClip('fail-full-4hz', '.mp4'), undefined, `
    window.VideoDecoder = undefined;
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set() {} });
  `, 20000);
  assert.match(result.errors.join(' '), /timed out/i);
  assert.equal(result.rows, 0);
});

test('a video cut short never reports a pass', async () => {
  const source = await writeClip('pass-full-2hz', '.mp4');
  const fast = join(OUT, 'cut-short-faststart.mp4');
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', source, '-c', 'copy', '-movflags', '+faststart', fast], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  const data = await readFile(fast);
  const cut = join(OUT, 'cut-short.mp4');
  await writeFile(cut, data.subarray(0, Math.floor(data.length * 0.95)));
  const result = await dropFile(cut);
  // The part that decodes has no flashing, so only the warning keeps this from a pass.
  assert.equal(result.verdict, 'Warning');
  assert.deepEqual(result.errors, []);
  assert.match(result.reasons, /cut short/);
});

test('a WebM or MKV cut short never reports a pass, and what it still has is read frame by frame', async () => {
  const source = await writeClip('pass-full-2hz', '.mp4');
  for (const [ext, codec] of [['.mkv', ['-c', 'copy']], ['.webm', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '7']]] as const) {
    const whole = join(OUT, `cut-whole${ext}`);
    const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', source, ...codec, whole], { encoding: 'utf8' });
    assert.equal(encoded.status, 0, encoded.stderr);
    assert.equal((await dropFile(whole)).verdict, 'Pass', ext);
    const data = await readFile(whole);
    const cut = join(OUT, `cut-short${ext}`);
    await writeFile(cut, data.subarray(0, Math.floor(data.length * 0.7)));
    const result = await dropFile(cut);
    assert.deepEqual(result.errors, [], ext);
    assert.equal(result.verdict, 'Warning', ext);
    assert.match(result.reasons, /cut short/, ext);
    assert.doesNotMatch(result.reasons, /sampled at/, ext);
  }
});

test('a cut video that still decodes its first part is screened, fails, and is marked incomplete', async () => {
  // Flashing from the first frame, then cut. The box headers are made consistent with the shorter file so the
  // browser loads the readable prefix; only the sample tables still point past the end.
  const source = await writeClip('fail-full-4hz', '.mp4');
  const fast = join(OUT, 'cut-prefix-faststart.mp4');
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', source, '-c', 'copy', '-movflags', '+faststart', fast], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  const data = await readFile(fast);
  const view = Buffer.from(data.subarray(0, Math.floor(data.length * 0.95)));
  let p = 0;
  let patched = false;
  while (p + 8 <= view.length) {
    const size = view.readUInt32BE(p);
    const type = view.toString('ascii', p + 4, p + 8);
    if (size === 1 || size < 8) break; // 64 bit or broken sizes are not expected in this file
    if (type === 'mdat') {
      view.writeUInt32BE(view.length - p, p);
      patched = true;
      break;
    }
    p += size;
  }
  assert.ok(patched, 'no mdat box found to patch');
  const file = join(OUT, 'cut-prefix.mp4');
  await writeFile(file, view);
  const result = await dropFile(file);
  assert.deepEqual(result.errors, []);
  // The failure found in the readable part still stands, and the report says the end was not screened.
  assert.equal(result.verdict, 'Fail');
  assert.match(result.reasons, /cut short/);
});

test('a failing MP4 dropped on the page fails, and nothing is played', async () => {
  const r = await dropFile(await writeClip('fail-full-4hz', '.mp4'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Fail');
  assert.match(r.reasons, /This does not change the result\./);
  assert.ok(r.rows >= 1);
  assert.equal(r.played, false);
});

test('a passing MP4 passes and a looping failing GIF fails', async () => {
  assert.equal((await dropFile(await writeClip('pass-full-2hz', '.mp4'))).verdict, 'Pass');
  assert.equal((await dropFile(await writeClip('fail-red-4hz', '.gif'))).verdict, 'Fail');
});


test('a looping failing APNG dropped on the page fails without being played', async () => {
  const file = join(OUT, 'web-failing.png');
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]),
    delayNum: 100,
  }));
  await writeFile(file, makeApngRgba(200, 200, frames));
  const r = await dropFile(file);
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Fail', r.reasons);
  assert.equal(r.played, false);
  assert.match(r.mediaLine, /looping/i);
});


test('a two-picture looping GIF or APNG missing only its end fails on the page', async () => {
  const frames = [0, 1].map((i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i ? [255, 255, 255, 255] : [0, 0, 0, 255]),
    delayNum: 100,
  }));
  const apng = makeApngRgba(200, 200, frames).slice(0, -12);
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], 200, 200, { loop: 0 });
  const palette = [0x000000, 0xffffff];
  g.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(0), { palette, delay: 10 });
  g.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(1), { palette, delay: 10 });
  const gif = buf.slice(0, g.end() - 1);
  for (const [name, bytes] of [['web-two-cut.png', apng], ['web-two-cut.gif', gif]] as const) {
    const file = join(OUT, name);
    await writeFile(file, bytes);
    const r = await dropFile(file);
    assert.deepEqual(r.errors, [], name);
    assert.equal(r.verdict, 'Fail', `${name}: ${r.reasons}`);
    assert.match(r.reasons, /incomplete|cut short|does not end with its trailer/i, name);
    assert.match(r.mediaLine, /looping/i, `${name}: ${r.mediaLine}`);
  }
});


test('the page names the --fix command only for a file the command line can fix', async () => {
  const colours = [[0, 0, 0, 255], [255, 255, 255, 255]] as [number, number, number, number][];
  const apng = join(OUT, 'web-fix-words.png');
  await writeFile(apng, makeApngRgba(200, 200, colours.map((c) => ({ width: 200, height: 200, data: solid(200, 200, c), delayNum: 100 }))));
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], 200, 200, { loop: 0 });
  for (const i of [0, 1]) g.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(i), { palette: [0x000000, 0xffffff], delay: 10 });
  const gif = join(OUT, 'web-fix-words.gif');
  await writeFile(gif, buf.slice(0, g.end()));
  const page = await browser.newPage();
  await page.goto(`${base}/index.html`);
  // One page for all three, so the words must also come back after an animated PNG.
  for (const [file, fixable] of [[gif, true], [apng, false], [gif, true]] as const) {
    await page.setInputFiles('#file', []);
    await page.setInputFiles('#file', file);
    await page.waitForFunction((name) => !document.querySelector<HTMLElement>('#report')!.hidden &&
      document.querySelector('#media-line')!.textContent!.startsWith(name), basename(file));
    assert.equal(await page.textContent('#verdict'), 'Fail');
    assert.equal(await page.isVisible('#fix-cli'), fixable, file);
    const words = await page.locator('section[aria-labelledby="fix-title"]').innerText();
    if (fixable) assert.match(words, /To write a file and screen the written file, run\s+stillfield "web-fix-words\.gif" --fix/);
    else {
      assert.match(words, /cannot write a reduced flash animated PNG yet/);
      assert.doesNotMatch(words, /--fix/);
    }
  }
  await page.close();
});


test('a memory-limited looping APNG is not joined at the missing seam', async () => {
  // Sixty-four 1024x1024 frames exactly fill the page's 256 MiB decoded-picture budget. This file has 128 frames,
  // so the second half is never materialised. Two white pictures at the start are too far from their honest repeat
  // to flash; joining the readable prefix back on itself moves them about 700 ms closer and would invent a failure.
  const width = 1024;
  const height = 1024;
  const frameCount = 128;
  function rgbaScanlines(colour: [number, number, number, number]): Buffer {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) {
      row[1 + x * 4] = colour[0];
      row[2 + x * 4] = colour[1];
      row[3 + x * 4] = colour[2];
      row[4 + x * 4] = colour[3];
    }
    const out = Buffer.alloc(row.length * height);
    for (let y = 0; y < height; y++) row.copy(out, y * row.length);
    return out;
  }
  function control(seq: number): Buffer {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(seq, 0);
    data.writeUInt32BE(width, 4);
    data.writeUInt32BE(height, 8);
    data.writeUInt16BE(11, 20);
    data.writeUInt16BE(1000, 22);
    return pngChunk('fcTL', data) as Buffer;
  }
  function frameData(seq: number, compressed: Buffer): Buffer {
    const data = Buffer.alloc(4 + compressed.length);
    data.writeUInt32BE(seq, 0);
    compressed.copy(data, 4);
    return pngChunk('fdAT', data) as Buffer;
  }
  const black = deflateSync(rgbaScanlines([0, 0, 0, 255]));
  const white = deflateSync(rgbaScanlines([255, 255, 255, 255]));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frameCount, 0);
  actl.writeUInt32BE(0, 4);
  const parts: Buffer[] = [
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr) as Buffer,
    pngChunk('acTL', actl) as Buffer,
    control(0),
    pngChunk('IDAT', black) as Buffer,
  ];
  let seq = 1;
  for (let frame = 1; frame < frameCount; frame++) {
    parts.push(control(seq++));
    parts.push(frameData(seq++, frame === 1 || frame === 3 ? white : black));
  }
  parts.push(pngChunk('IEND', Buffer.alloc(0)) as Buffer);
  const file = join(OUT, 'web-memory-limited-loop.png');
  await writeFile(file, Buffer.concat(parts));
  const r = await dropFile(file, undefined, undefined, 120000);
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Warning', r.reasons);
  assert.match(r.reasons, /decoded picture memory/i);
});

test('a transparent APNG that flashes only on a dark background fails in the page', async () => {
  const file = join(OUT, 'web-transparent-dark-fail.png');
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i % 2 ? [0, 0, 0, 0] : [255, 255, 255, 255]),
    delayNum: 100,
  }));
  await writeFile(file, makeApngRgba(200, 200, frames));
  const r = await dropFile(file);
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Fail', r.reasons);
  assert.match(r.reasons, /dark background \(#000000\)/i);
  assert.doesNotMatch(r.reasons, /--background/);
});

test('the page passes its own screen while showing a failing result', async () => {
  const r = await screen(`${base}/index.html#sample=fail-full-4hz`, { duration: 6, settle: 0.5, fps: 30, display: { width: 1440, height: 900 }, timeline: false });
  assert.equal(r.wcag231, 'pass', r.reasons.map((x) => x.message).join(' | '));
  assert.equal(r.verdict, 'pass', r.reasons.map((x) => x.message).join(' | '));
});

test('a video that plays but whose frame times cannot be read is never a pass', async () => {
  // An ordinary MP4 whose edit list rate is patched from exactly 1.0 to 1.0000153. The browser plays
  // the file as before (ffmpeg reads any version but 1 as version 0, and a near-1 rate plays at
  // near-normal speed), but readEdit refuses any rate but exactly 0x00010000, so the page cannot read
  // the frame times and must warn with the frame rate text instead of passing.
  const data = await readFile(await writeClip('pass-full-2hz', '.mp4'));
  // Find the moov box, then the elst box inside it.
  let moovStart = -1;
  let moovEnd = -1;
  for (let p = 0; p + 8 <= data.length;) {
    const size = data.readUInt32BE(p);
    const type = data.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > data.length) break;
    if (type === 'moov') {
      moovStart = p;
      moovEnd = p + size;
      break;
    }
    p += size;
  }
  assert.ok(moovStart >= 0, 'no moov box');
  let elst = -1;
  for (let at = data.indexOf('elst', moovStart + 8, 'latin1'); at >= 0 && at < moovEnd; at = data.indexOf('elst', at + 4, 'latin1')) {
    const size = data.readUInt32BE(at - 4);
    if (size >= 20 && at - 4 + size <= moovEnd) {
      elst = at;
      break;
    }
  }
  assert.ok(elst >= 0, 'no elst box in the moov box');
  const version = data[elst + 4];
  const count = data.readUInt32BE(elst + 8);
  assert.ok(count >= 1, 'the edit list has no entries');
  const entry = version === 1 ? 20 : 12;
  // The media rate is the last four bytes of the last entry; 0x00010000 is normal speed.
  data.writeUInt32BE(0x00010001, elst + 12 + (count - 1) * entry + entry - 4);
  const patched = join(OUT, 'pass-elst-rate.mp4');
  await writeFile(patched, data);
  const d = await dropFile(patched);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Warning', d.reasons);
  assert.match(d.reasons, /frame rate could not be read from the file/);
  assert.doesNotMatch(d.reasons, /cut short/);
});

test('a fragmented MP4 cut mid-fragment warns that it may be cut short', async () => {
  // The moov is readable but the last fragment is truncated, so the frame times cannot be read.
  const frag = join(OUT, 'pass-frag.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', await writeClip('pass-full-2hz', '.mp4'), '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', frag], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const data = await readFile(frag);
  const mdat = lastMdat(data);
  assert.ok(mdat, 'the fragmented file should have an mdat box');
  const cutAt = mdat.start + 8 + Math.floor((mdat.end - mdat.start - 8) / 2);
  assert.ok(cutAt > mdat.start + 8 && cutAt < mdat.end, 'the cut should be inside the media data');
  const cut = join(OUT, 'pass-frag-cut.mp4');
  await writeFile(cut, data.subarray(0, cutAt));
  const d = await dropFile(cut);
  assert.equal(d.verdict, 'Warning', d.reasons);
  assert.match(d.reasons, /cut short/);
});

test('a healthy fragmented MP4 without B-frames passes in the page', async () => {
  // A clip that passes (2 flashes a second), written as a fragmented MP4 without B-frames, as a
  // browser or a screen recorder writes it. Before the frame times could be read from the
  // fragments the page sampled at 60 fps and always warned that the frame rate was unknown; now
  // it reads every frame and the healthy clip passes.
  const frag = join(OUT, 'pass-frag-healthy.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', await writeClip('pass-full-2hz', '.mp4'),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-bf', '0', '-g', '24', '-x264-params', 'scenecut=0',
    '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', frag], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const d = await dropFile(frag);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Pass', d.reasons);
  assert.doesNotMatch(d.reasons, /frame rate could not be read|sampled at|were not read|could not be checked/i);
});

test('a fragmented 100 fps clip with a one-frame flash that 60 fps sampling never sees fails', async () => {
  // 2 s at 100 fps: every 25th frame, starting at frame 1, is white and all others are black. That
  // is 4 flashes a second, each one frame long. Sampling at 60 fps aims at the middle of each
  // 1/60 s, which always lands inside a black frame (of every 5 frames at 100 fps, the ones shown
  // at those aims are never number 1 or 3), so sampling sees no flashing at all; reading every
  // frame sees the flashes and fails. (100 fps, not 120: at 120 fps the aims land exactly on frame
  // borders, where which frame shows is chance, not choice.)
  const file = join(OUT, 'fail-frag-100fps.mp4');
  const r = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=256x192:r=100:d=2',
    '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(mod(n\\,25)\\,1)'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-bf', '0', '-g', '50', '-x264-params', 'scenecut=0',
    '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', file,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const d = await dropFile(file);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Fail', d.reasons);
});

test('a low frame rate video sampled at its own rate, every frame once, is not warned about', async () => {
  const f = join(OUT, 'calm-15fps.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=160x120:r=15', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const d = await dropFile(f);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Pass', d.reasons);
});

test('a video whose length reads Infinity until its end is read is screened to its real end', async () => {
  // Older Chromium builds report duration Infinity for MediaRecorder WebM until the end has been read; Chromium
  // 1223 estimates the length itself, so that behaviour is simulated here: duration is Infinity until a seek past
  // the real end.
  const init = `(() => {
    const dur = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'duration');
    const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    const known = new WeakSet();
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      configurable: true,
      get() { return ct.get.call(this); },
      set(v) { if (v > dur.get.call(this)) known.add(this); ct.set.call(this, v); },
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
      configurable: true,
      get() { return known.has(this) ? dur.get.call(this) : Infinity; },
    });
  })();`;
  const f = await writeClip('pass-full-2hz', '.mp4');
  const t0 = Date.now();
  const d = await dropFile(f, undefined, init);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Pass', d.reasons);
  assert.doesNotMatch(d.reasons, /Infinity|300 s/);
  assert.ok(Date.now() - t0 < 45000, `took ${Date.now() - t0} ms`);
});

/** A page that counts the workers it still holds and the object URLs it still holds. */
async function openPage(init = ''): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(`(() => {
    window.__workers = 0;
    window.__urls = 0;
    window.Worker = class extends Worker {
      constructor(...a) { super(...a); window.__workers++; }
      terminate() { window.__workers--; super.terminate(); }
    };
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = (b) => { window.__urls++; return create.call(URL, b); };
    URL.revokeObjectURL = (u) => { window.__urls--; revoke.call(URL, u); };
  })();`);
  if (init) await page.addInitScript(init);
  await page.goto(`${base}/index.html`);
  return page;
}

/** Makes PNG decompression slow enough that a stop can be made while decoding is still underway. */
const slowDecompression = `(() => {
  const Native = window.DecompressionStream;
  window.__inflates = 0;
  window.__inflated = 0;
  window.DecompressionStream = class {
    constructor(format) {
      window.__inflates++;
      const inner = new Native(format);
      this.writable = inner.writable;
      const reader = inner.readable.getReader();
      this.readable = new ReadableStream({
        async pull(controller) {
          const next = await reader.read();
          if (!next.done) await new Promise((resolve) => setTimeout(resolve, 50));
          if (next.done) {
            window.__inflated++;
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        },
        async cancel(reason) { await reader.cancel(reason); },
      });
    }
  };
})();`;

function webApng(file: string, transparent = false): Promise<void> {
  const frames = Array.from({ length: 8 }, (_, i) => ({
    width: 64,
    height: 64,
    data: solid(64, 64, transparent
      ? (i % 2 ? [0, 0, 0, 0] : [255, 255, 255, 255])
      : (i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255])),
    delayNum: 100,
  }));
  return writeFile(file, makeApngRgba(64, 64, frames)).then(() => undefined);
}
const count = (page: Page, name: '__workers' | '__urls') => page.evaluate((n) => (window as unknown as Record<string, number>)[n], name);

test('a file dropped on the drop zone is screened once', async () => {
  const page = await openPage();
  const gif = (await readFile(await writeClip('pass-full-2hz', '.gif'))).toString('base64');
  await page.evaluate((b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'clip.gif', { type: 'image/gif' }));
    document.getElementById('drop')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, gif);
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.equal(await count(page, '__workers'), 1);
  await page.close();
});

test('a URL whose file cannot be decoded says so', async () => {
  const page = await openPage();
  await page.route('**/not-a-video.png', (r) => r.fulfill({ contentType: 'image/png', body: 'not a video' }));
  await page.fill('#url', `${base}/not-a-video.png`);
  await page.press('#url', 'Enter');
  await page.waitForSelector('#error:not([hidden])', { timeout: 10000 });
  assert.match((await page.textContent('#error-text')) ?? '', /cannot decode this video/);
  await page.close();
});

test('Stop during a download ends the job', async () => {
  const page = await openPage();
  const body = await readFile(await writeClip('pass-full-2hz', '.gif'));
  await page.route('**/slow.gif', async (r) => {
    await new Promise((ok) => setTimeout(ok, 1500));
    await r.fulfill({ contentType: 'image/gif', body }).catch(() => {});
  });
  await page.fill('#url', `${base}/slow.gif`);
  await page.press('#url', 'Enter');
  await page.waitForSelector('#busy:not([hidden])');
  await page.click('#cancel');
  await page.waitForTimeout(4000);
  assert.equal(await page.isVisible('#empty'), true);
  assert.equal(await count(page, '__workers'), 0);
  await page.close();
});


test('the page paints Reading GIF before decoding a GIF', async () => {
  const page = await openPage();
  await page.evaluate(() => {
    const w = window as unknown as { __painted: string[] };
    w.__painted = [];
    const record = () => {
      const text = document.getElementById('busy-detail')?.textContent ?? '';
      if (text && w.__painted[w.__painted.length - 1] !== text) w.__painted.push(text);
      requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });
  await page.setInputFiles('#file', await writeClip('pass-full-2hz', '.gif'));
  await page.waitForFunction(() => (window as unknown as { __painted: string[] }).__painted.some((t) => t.includes('Reading GIF')), null, { timeout: 10000 });
  await page.close();
});

test('the page says it is reading an animated PNG before decoding finishes', async () => {
  const page = await openPage(slowDecompression);
  const file = join(OUT, 'web-busy-decode.png');
  await webApng(file);
  await page.setInputFiles('#file', file);
  await page.waitForFunction(`!document.getElementById('busy').hidden &&
    document.getElementById('busy-detail').textContent.includes('Reading animated PNG') &&
    window.__inflated < 8`, null, { timeout: 5000 });
  await page.close();
});

test('stopping while an animated PNG decodes does not open its worker', async () => {
  const page = await openPage(slowDecompression);
  const file = join(OUT, 'web-cancel-decode.png');
  await webApng(file);
  await page.setInputFiles('#file', file);
  await page.waitForFunction('window.__inflates > 0', null, { timeout: 5000 });
  await page.evaluate(() => document.getElementById('cancel')!.click());
  await page.waitForTimeout(1500);
  assert.equal(await page.isVisible('#empty'), true);
  assert.equal(await count(page, '__workers'), 0);
  await page.close();
});

test('stopping while a dark-background animated PNG decodes does not open its worker', async () => {
  const page = await openPage(slowDecompression);
  const file = join(OUT, 'web-cancel-dark-decode.png');
  await webApng(file, true);
  await page.setInputFiles('#file', file);
  await page.waitForFunction('window.__inflates >= 9', null, { timeout: 15000 });
  await page.evaluate(() => document.getElementById('cancel')!.click());
  await page.waitForTimeout(1500);
  assert.equal(await page.isVisible('#empty'), true);
  assert.equal(await count(page, '__workers'), 0);
  await page.close();
});

test('a URL that fails replaces the video being screened', async () => {
  const page = await openPage();
  await page.setInputFiles('#file', await writeClip('pass-full-2hz', '.mp4'));
  await page.waitForFunction(() => /screened/.test(document.getElementById('busy-detail')!.textContent ?? ''), null, { timeout: 30000 });
  await page.fill('#url', `${base}/missing.mp4`);
  await page.press('#url', 'Enter');
  await page.waitForSelector('#error:not([hidden])', { timeout: 10000 });
  await page.waitForTimeout(2000);
  assert.match((await page.textContent('#error:not([hidden]) #error-text', { timeout: 1000 })) ?? '', /404/);
  await page.close();
});

test('canceling the picker for another file keeps the report', async () => {
  const page = await openPage();
  await page.setInputFiles('#file', await writeClip('fail-red-4hz', '.gif'));
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  const verdict = await page.textContent('#verdict');
  // The picker opens and is left without a file.
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#again')]);
  assert.equal(await page.isVisible('#report'), true);
  assert.equal(await page.textContent('#verdict'), verdict);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-json')]);
  assert.match(download.suggestedFilename(), /fail-red-4hz/);
  // A file that is chosen after all replaces it.
  await chooser.setFiles(await writeClip('pass-full-2hz', '.gif'));
  await page.waitForFunction((old) => !document.getElementById('report')!.hidden && document.getElementById('verdict')!.textContent !== old, verdict, { timeout: 60000 });
  await page.close();
});

test('a screened or stopped video is let go', async () => {
  const page = await openPage();
  const file = await writeClip('pass-full-2hz', '.mp4');
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.equal(await count(page, '__urls'), 0, 'after a finished screen');
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#busy:not([hidden])');
  await page.click('#cancel');
  await page.waitForFunction(() => (window as unknown as { __urls: number }).__urls === 0, null, { timeout: 10000 });
  await page.close();
});

test('a URL with a bare % in its name is screened and shown as is', async () => {
  const page = await openPage();
  const body = await readFile(await writeClip('pass-full-2hz', '.gif'));
  await page.route('**/100%.gif', (r) => r.fulfill({ contentType: 'image/gif', body }));
  await page.route('**/my%20clip.gif', (r) => r.fulfill({ contentType: 'image/gif', body }));

  await page.fill('#url', `${base}/100%.gif`);
  await page.press('#url', 'Enter');
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.match((await page.textContent('#media-line')) ?? '', /100%\.gif/);

  await page.fill('#url', `${base}/my%20clip.gif`);
  await page.press('#url', 'Enter');
  await page.waitForFunction(() => /my clip\.gif/.test(document.getElementById('media-line')?.textContent ?? ''), null, { timeout: 60000 });
  await page.close();
});

test('a video that switches between black and transparent is screened over white, not over its last frame', async () => {
  const file = join(OUT, 'web-alpha.webm');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
    "color=black@0:s=320x240:r=24:d=2,format=rgba,drawbox=c=black@1:t=fill:replace=1:enable='lt(mod(n\\,6)\\,3)'",
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const page = await dropFile(file);
  assert.deepEqual(page.errors, []);
  assert.equal(page.verdict, 'Fail');
});

test('dropping several files says only the first was screened, naming it', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const gif = (await readFile(await writeClip('pass-full-2hz', '.gif'))).toString('base64');
  const mp4 = (await readFile(await writeClip('pass-full-2hz', '.mp4'))).toString('base64');
  await page.goto(`${base}/index.html`);
  await page.evaluate(({ gifB64, mp4B64 }) => {
    const data = new DataTransfer();
    const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    data.items.add(new File([bytes(gifB64)], 'first.gif', { type: 'image/gif' }));
    data.items.add(new File([bytes(mp4B64)], 'second.mp4', { type: 'video/mp4' }));
    document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, { gifB64: gif, mp4B64: mp4 });
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  const mediaLine = (await page.textContent('#media-line')) ?? '';
  assert.match(mediaLine, /Only the first of 2 dropped files was opened: first\.gif/);
  await page.close();
});

test('a transparent GIF that flashes only on a dark background fails in the page without mentioning --background', async () => {
  const makeTransparentGif = (flashing: boolean): Uint8Array => {
    const buf = new Uint8Array(1 << 20);
    const g = new omggif.GifWriter(buf as unknown as number[], 200, 200, { loop: 0 });
    const palette = [0x000000, 0xffffff, 0xff0000, 0x808080];
    const px = new Array(200 * 200);
    for (let i = 0; i < (flashing ? 8 : 4); i++) {
      // Flashing: alternates solid white (1) with transparent (1, rendered as white over white and #000000 over dark).
      // Non-flashing sticker: stays solid grey (3) with a tiny transparent corner that never flashes.
      if (flashing) {
        const isTransparent = i % 2 === 1;
        px.fill(1);
        g.addFrame(0, 0, 200, 200, px, { palette, delay: 12, disposal: 2, transparent: isTransparent ? 1 : undefined });
      } else {
        px.fill(3);
        px[0] = 0;
        g.addFrame(0, 0, 200, 200, px, { palette, delay: 20, disposal: 2, transparent: 0 });
      }
    }
    return buf.slice(0, g.end());
  };

  const darkFailFile = join(OUT, 'web-transparent-dark-fail.gif');
  await writeFile(darkFailFile, makeTransparentGif(true));
  const failRes = await dropFile(darkFailFile);
  assert.deepEqual(failRes.errors, []);
  assert.equal(failRes.verdict, 'Fail', failRes.reasons);
  assert.match(failRes.reasons, /dark background \(#000000\)/i);
  assert.doesNotMatch(failRes.reasons, /--background/);

  const stickerFile = join(OUT, 'web-transparent-sticker-pass.gif');
  await writeFile(stickerFile, makeTransparentGif(false));
  const passRes = await dropFile(stickerFile);
  assert.deepEqual(passRes.errors, []);
  assert.equal(passRes.verdict, 'Pass', passRes.reasons);
  assert.match(passRes.mediaLine, /Transparent pixels were screened over white and over #000000\./);
});

test('a transparent GIF warning over black beats a pass over white in the page', async () => {
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], 100, 100, { loop: 0 });
  const palette = [0x000000, 0xffffff];
  const px = new Array(100 * 100).fill(1);
  for (let i = 0; i < 7; i++) {
    g.addFrame(0, 0, 100, 100, px, { palette, delay: 10, disposal: 2, transparent: i % 2 ? 1 : undefined });
  }
  const file = join(OUT, 'web-transparent-warning.gif');
  await writeFile(file, buf.slice(0, g.end()));
  const r = await dropFile(file);
  assert.deepEqual(r.errors, []);
  assert.equal(r.verdict, 'Warning', r.reasons);
  assert.match(r.mediaLine, /#000000/);
});

test('a multi-track MP4 is checked for the track the browser shows and never passes uncertainly', async () => {
  const slow = join(OUT, 'multi-web-slow.mp4');
  let r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=green:s=96x64:r=30:d=1',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', slow], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const fast = join(OUT, 'multi-web-fast.mp4');
  r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=90:d=1',
    '-vf', "negate=enable='eq(mod(n\\,3),1)'", '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', fast], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const pair = join(OUT, 'multi-web-pair.mp4');
  r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', slow, '-i', fast,
    '-map', '0:v', '-map', '1:v', '-disposition:v:0', '0', '-disposition:v:1', 'default', '-c', 'copy', pair], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const d = await dropFile(pair);
  assert.deepEqual(d.errors, []);
  assert.equal(d.verdict, 'Fail', d.reasons);
  assert.match(d.reasons, /2 video tracks/);
});


test('a cut looping APNG dropped on the page keeps looping its readable frames', async () => {
  const black: [number, number, number, number] = [0, 0, 0, 255];
  const white: [number, number, number, number] = [255, 255, 255, 255];
  const colours = [black, white, black, white, black, white, black, black];
  const bytes = makeApngRgba(8, 8, colours.map((data, i) => ({
    width: 8,
    height: 8,
    data: solid(8, 8, data),
    delayNum: i === colours.length - 1 ? 500 : 50,
  })));
  const cut = join(OUT, 'page-cut-loop.png');
  await writeFile(cut, bytes.subarray(0, bytes.length - 12));
  const result = await dropFile(cut);
  assert.equal(result.verdict, 'Warning');
  assert.deepEqual(result.errors, []);
  assert.match(result.reasons, /incomplete|cut short|missing/i);
  assert.match(result.mediaLine, /Screened while looping/);
});
