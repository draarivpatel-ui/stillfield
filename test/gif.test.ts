// GIF decoding (disposal, looping, delays) and the browser delay assumption checked in Chromium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omggif from 'omggif';
import { decodeGif, loopGifFrames, FlashAnalyzer } from '../src/core/index.ts';
import { hasTool } from '../src/node/ffmpeg.ts';
import { OUT, runCli } from './helpers.ts';

/** Writes a GIF of solid frames from a 4 colour palette. */
export function makeGif(w: number, h: number, frames: { color: number; delay: number; disposal?: number; rect?: [number, number, number, number]; transparent?: boolean }[], loop: number | null = 0): Uint8Array {
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], w, h, loop === null ? {} : { loop });
  const palette = [0x000000, 0xffffff, 0xff0000, 0x808080];
  for (const f of frames) {
    const [x, y, fw, fh] = f.rect ?? [0, 0, w, h];
    const px = new Array(fw * fh).fill(f.color);
    g.addFrame(x, y, fw, fh, px, { palette, delay: f.delay, disposal: f.disposal ?? 0, transparent: f.transparent ? f.color : undefined });
  }
  return buf.slice(0, g.end());
}

test('decodes frames, delays and loop count', () => {
  const gif = decodeGif(makeGif(8, 8, [{ color: 0, delay: 5 }, { color: 1, delay: 7 }], 0));
  assert.equal(gif.frames.length, 2);
  assert.deepEqual(gif.delays, [0.05, 0.07]);
  assert.equal(gif.loopCount, 0);
  assert.equal(gif.frames[1][0], 255);
});

test('delays of 0 and 1 hundredth are raised to 0.1 s; 2 hundredths are kept', () => {
  const gif = decodeGif(makeGif(4, 4, [{ color: 0, delay: 0 }, { color: 1, delay: 1 }, { color: 0, delay: 2 }]));
  assert.deepEqual(gif.delays, [0.1, 0.1, 0.02]);
  assert.equal(gif.delayClamped, true);
});

test('disposal 2 restores to background (transparent, shown over the background colour)', () => {
  const gif = decodeGif(
    makeGif(4, 4, [
      { color: 1, delay: 10 },
      { color: 2, delay: 10, rect: [0, 0, 2, 2], disposal: 2 },
      { color: 3, delay: 10, rect: [2, 2, 2, 2] },
    ]),
    { background: [0, 0, 255] },
  );
  // frame 1: red square over white; frame 2: the red area was cleared to transparent, shown blue
  assert.deepEqual([...gif.frames[1].slice(0, 3)], [255, 0, 0]);
  assert.deepEqual([...gif.frames[2].slice(0, 3)], [0, 0, 255]);
  assert.equal(gif.transparent, true);
});

test('looping covers at least two loops and 6 s, including the wrap', () => {
  const gif = decodeGif(makeGif(4, 4, [{ color: 0, delay: 12 }, { color: 1, delay: 12 }], 0));
  const seq = loopGifFrames(gif);
  assert.ok(seq[seq.length - 1].t >= 5.9);
  // a 0.24 s two frame GIF looping is about 4 flashes a second; one pass alone is under a second and cannot fail
  const a = new FlashAnalyzer({ width: 4, height: 4, displayWidth: 1024, displayHeight: 768 });
  for (const s of seq) a.push(gif.frames[s.frame], s.t);
  assert.equal(a.finish().wcag231, 'fail');
  const once = decodeGif(makeGif(4, 4, [{ color: 0, delay: 25 }, { color: 1, delay: 25 }], null));
  assert.equal(loopGifFrames(once).length, 3);
});

/** Screens a decoded GIF the way the command line does, 200 x 200 CSS px. */
function screenGif(bytes: Uint8Array) {
  const gif = decodeGif(bytes);
  const a = new FlashAnalyzer({ width: gif.width, height: gif.height, displayWidth: 200, displayHeight: 200, sampled: false });
  for (const s of loopGifFrames(gif)) a.push(gif.frames[s.frame], s.t);
  return a.finish();
}

/** Black and white in turn, every 0.1 s: 5 flashes a second while looping. */
const flashing = (n = 4, delay = 10) => makeGif(8, 8, Array.from({ length: n }, (_, i) => ({ color: i % 2, delay })));

test('every loop marker browsers follow is followed', () => {
  const netscape = flashing();
  const at = Buffer.from(netscape).indexOf('NETSCAPE2.0');
  const animexts = netscape.slice();
  animexts.set(Buffer.from('ANIMEXTS1.0'), at);
  // a second sub-block (the buffer size) before or after the loop count
  const buffer = [5, 2, 0, 0, 0, 0];
  const after = Buffer.concat([netscape.slice(0, at + 15), Buffer.from(buffer), netscape.slice(at + 15)]);
  const before = Buffer.concat([netscape.slice(0, at + 11), Buffer.from(buffer), netscape.slice(at + 11)]);
  for (const [name, bytes] of Object.entries({ netscape, animexts, after, before })) {
    assert.equal(decodeGif(new Uint8Array(bytes)).loopCount, 0, name);
    assert.equal(screenGif(new Uint8Array(bytes)).wcag231, 'fail', name);
  }
  assert.equal(decodeGif(makeGif(4, 4, [{ color: 0, delay: 5 }], 3)).loopCount, 3);
  assert.equal(decodeGif(makeGif(4, 4, [{ color: 0, delay: 5 }], null)).loopCount, null);
});

test('timing, transparency and disposal hold for one image only', () => {
  // Only the first image has a graphic control block: 2 s, colour 0 transparent, cleared afterwards. Browsers give
  // the images after it no delay (played at 0.1 s), no transparency and no disposal.
  const all = makeGif(8, 8, Array.from({ length: 12 }, (_, i) => ({ color: 1 - (i % 2), delay: 200, disposal: 2 })));
  const bytes: number[] = [];
  for (let i = 0, seen = 0; i < all.length; i++) {
    if (all[i] === 0x21 && all[i + 1] === 0xf9 && seen++) i += 7;
    else bytes.push(all[i]);
  }
  bytes[bytes.indexOf(0xf9) + 2] |= 1; // transparent colour index 0
  const gif = decodeGif(new Uint8Array(bytes));
  assert.deepEqual(gif.delays, [2, ...new Array(11).fill(0.1)]);
  assert.deepEqual([...gif.frames[1].slice(0, 3)], [0, 0, 0]);
  assert.equal(screenGif(new Uint8Array(bytes)).wcag231, 'fail');
});

/** Cuts the picture data of image `n` (from 0) to its first `keep` bytes; the blocks around it stay whole. */
function cutImage(b: Uint8Array, n: number, keep: number): Uint8Array {
  const info = new omggif.GifReader(b as unknown as ConstructorParameters<typeof omggif.GifReader>[0]).frameInfo(n);
  const data = info.data_offset;
  return new Uint8Array(Buffer.concat([b.slice(0, data + 1), Buffer.from([keep]), b.slice(data + 2, data + 2 + keep), Buffer.from([0]), b.slice(data + info.data_length)]));
}

test('a frame whose picture data stops early is counted, and leaves the rest of the picture as it was', () => {
  const whole = makeGif(32, 32, [{ color: 1, delay: 10 }, { color: 2, delay: 10 }]);
  assert.equal(decodeGif(whole).damagedFrames, 0);
  const lines: unknown[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a);
  try {
    const gif = decodeGif(cutImage(whole, 1, 4));
    assert.equal(gif.damagedFrames, 1);
    assert.equal(gif.truncated, false);
    assert.deepEqual([...gif.frames[1].slice(0, 3)], [255, 0, 0]);
    assert.deepEqual([...gif.frames[1].slice(-4, -1)], [255, 255, 255]);
  } finally {
    console.log = log;
  }
  assert.deepEqual(lines, [], 'nothing is printed: standard output carries the report');
});

test('a GIF with a damaged frame is not a pass: exit 2, valid JSON, not complete', () => {
  const file = join(OUT, 'damaged-frame.gif');
  writeFileSync(file, cutImage(makeGif(32, 32, [{ color: 1, delay: 10 }, { color: 1, delay: 10 }]), 1, 4));
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.match(rep.reasons.find((x: { code: string }) => x.code === 'incomplete').message, /1 of 2 frames/);
});

test('a GIF cut inside a later frame keeps the complete frames and reports the missing part', () => {
  const whole = makeGif(32, 32, [{ color: 1, delay: 10 }, { color: 2, delay: 20 }], null);
  const second = new omggif.GifReader(whole as unknown as ConstructorParameters<typeof omggif.GifReader>[0]).frameInfo(1);
  const cut = whole.slice(0, second.data_offset + 2);
  const gif = decodeGif(cut);
  assert.equal(gif.truncated, true);
  assert.equal(gif.frames.length, 1);
  assert.deepEqual(gif.delays, [0.1]);
  assert.deepEqual([...gif.frames[0].slice(0, 3)], [255, 255, 255]);

  const file = join(OUT, 'cut-inside-frame.gif');
  writeFileSync(file, cut);
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'));
});

test('the part of a frame outside the picture is not drawn', () => {
  const bytes = makeGif(8, 8, [{ color: 1, delay: 10 }, { color: 0, delay: 10, rect: [4, 0, 4, 8] }]);
  const second = new omggif.GifReader(bytes as unknown as ConstructorParameters<typeof omggif.GifReader>[0]).frameInfo(1);
  bytes[second.data_offset - 9 - (second.has_local_palette ? 3 * second.palette_size! : 0)] = 6; // x from 4 to 6
  const { frames } = decodeGif(bytes);
  for (let i = 0; i < 64; i++) assert.equal(frames[1][i * 4], i % 8 >= 6 ? 0 : 255, `pixel ${i}`);
});

test('disposal 4 restores the picture before the frame, as browsers do', () => {
  const bytes = makeGif(4, 4, [{ color: 1, delay: 10 }, { color: 0, delay: 10, disposal: 3 }, { color: 1, delay: 10, rect: [0, 0, 1, 1] }]);
  const control = [...bytes.keys()].filter((i) => bytes[i] === 0x21 && bytes[i + 1] === 0xf9)[1];
  bytes[control + 3] = 4 << 2;
  assert.equal(decodeGif(bytes).frames[2][4], 255);
});

test('Chromium plays 0 and 1 hundredth delays at about 100 ms, and 2 hundredths unchanged', async () => {
  // Headless Chromium advances GIFs only when it renders, so the page is sampled with screenshots. A two colour
  // toggle cannot be measured that way on a slow host: when a screenshot round trip takes longer than the frame
  // period the samples alias and the count collapses. The playback rate is encoded in the GIF itself instead,
  // as a cycle of 40 distinct grey levels; the frame advance between two samples divided by the elapsed time is
  // the rate directly, at any sample rate, as long as one gap spans less than half the cycle. Gaps too long to
  // be unambiguous are skipped, and jumps beyond the fastest possible real advance are dropped as noise.
  const { chromium } = await import('playwright-core');
  const { PNG } = await import('pngjs');

  const LEVELS = 40;
  const levelOf = (i: number) => 20 + i * 6;
  const indexOf = (v: number) => Math.min(LEVELS - 1, Math.max(0, Math.round((v - 20) / 6)));

  const makeClockGif = (delay: number): Uint8Array => {
    const buf = new Uint8Array(1 << 20);
    const g = new omggif.GifWriter(buf as unknown as number[], 16, 16, { loop: 0 });
    const palette: number[] = [];
    for (let i = 0; i < 64; i++) {
      const v = levelOf(i % LEVELS);
      palette.push((v << 16) | (v << 8) | v);
    }
    for (let i = 0; i < LEVELS; i++) {
      g.addFrame(0, 0, 16, 16, new Array(16 * 16).fill(i), { palette, delay, disposal: 0 });
    }
    return buf.slice(0, g.end());
  };

  const b = await chromium.launch({ headless: true });
  try {
    const p = await b.newPage();
    const rate = async (delay: number) => {
      const src = 'data:image/gif;base64,' + Buffer.from(makeClockGif(delay)).toString('base64');
      await p.setContent(`<style>body{margin:0}</style><img src="${src}" width="16" height="16">`);
      await p.waitForTimeout(300);
      let prevIndex = -1;
      let prevTime = 0;
      let advance = 0;
      let measuredMs = 0;
      const t0 = Date.now();
      while (Date.now() - t0 < 2500) {
        const png = PNG.sync.read(await p.screenshot({ clip: { x: 0, y: 0, width: 16, height: 16 } }));
        const index = indexOf(png.data[(8 * 16 + 8) * 4]);
        const now = Date.now();
        if (prevIndex >= 0) {
          const gap = now - prevTime;
          if (gap < 350) {
            const forward = (index - prevIndex + LEVELS) % LEVELS;
            if (forward <= LEVELS / 2) {
              advance += forward;
              measuredMs += gap;
            }
          }
        }
        prevIndex = index;
        prevTime = now;
      }
      return advance / (measuredMs / 1000);
    };
    const r0 = await rate(0);
    const r1 = await rate(1);
    const r2 = await rate(2);
    const r10 = await rate(10);
    for (const [d, r] of [[0, r0], [1, r1], [10, r10]]) assert.ok(r > 7 && r < 13, `${d} hundredths: ${r.toFixed(1)} frames a second`);
    assert.ok(r2 > 25, `2 hundredths: ${r2.toFixed(1)} frames a second`);
  } finally {
    await b.close();
  }
});

/** A GIF whose frames are one colour index each. No writer makes these, so the bytes are put together here. */
function rawGif(w: number, h: number, table: number[] | null, frames: { w: number; h: number; x?: number; y?: number; index: number; transparent?: number }[]): Uint8Array {
  const u16 = (v: number) => [v & 255, v >> 8];
  const out = [...Buffer.from('GIF89a'), ...u16(w), ...u16(h), table ? 0x80 : 0, 0, 0, ...(table ?? [])];
  out.push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0);
  for (const f of frames) {
    out.push(0x21, 0xf9, 4, 4 | (f.transparent === undefined ? 0 : 1), 10, 0, f.transparent ?? 0, 0);
    out.push(0x2c, ...u16(f.x ?? 0), ...u16(f.y ?? 0), ...u16(f.w), ...u16(f.h), 0, 2);
    // A clear code in front of every second pixel keeps all codes 3 bits long.
    const codes = Array.from({ length: f.w * f.h }, (_, i) => (i % 2 ? [f.index] : [4, f.index])).flat().concat(5);
    const data: number[] = [];
    let bits = 0;
    let n = 0;
    for (const code of codes) {
      bits |= code << n;
      for (n += 3; n >= 8; n -= 8, bits >>= 8) data.push(bits & 255);
    }
    if (n) data.push(bits);
    for (let i = 0; i < data.length; i += 255) out.push(Math.min(255, data.length - i), ...data.slice(i, i + 255));
    out.push(0);
  }
  return Uint8Array.from([...out, 0x3b]);
}

const WHITE_RED = [255, 255, 255, 255, 0, 0];

// What Chromium shows for each of these was read from a canvas.
test('a colour index that is not in the table is black, as in browsers, and never see through', () => {
  for (const table of [WHITE_RED, null]) {
    const gif = decodeGif(rawGif(8, 8, table, [{ w: 8, h: 8, index: 2 }]));
    assert.deepEqual([...gif.frames[0].slice(0, 4)], [0, 0, 0, 255]);
    assert.equal(gif.transparent, false);
  }
  const gif = decodeGif(rawGif(8, 8, WHITE_RED, [{ w: 8, h: 8, index: 3, transparent: 3 }]));
  assert.deepEqual([...gif.frames[0].slice(0, 4)], [255, 255, 255, 255]);
  assert.equal(gif.transparent, true);
});

test('a GIF is as large as its first frame needs, as in browsers', () => {
  const size = (gif: Uint8Array) => {
    const { width, height } = decodeGif(gif);
    return [width, height];
  };
  assert.deepEqual(size(rawGif(2, 2, WHITE_RED, [{ w: 8, h: 6, index: 1 }])), [8, 6]);
  assert.deepEqual(size(rawGif(4, 4, WHITE_RED, [{ x: 2, y: 3, w: 6, h: 6, index: 1 }])), [8, 9]);
  assert.deepEqual(size(rawGif(4, 4, WHITE_RED, [{ w: 4, h: 4, index: 1 }, { w: 8, h: 8, index: 1 }])), [4, 4]);
});

test('a tiny GIF whose first frame states 65535 x 65535 is refused at once, as in browsers', () => {
  const gif = rawGif(1, 1, WHITE_RED, [{ w: 1, h: 1, index: 0 }, { w: 1, h: 1, index: 1 }]);
  const at = gif.indexOf(0x2c, 13 + 6 + 19); // the first image
  gif.fill(255, at + 5, at + 9);
  const start = performance.now();
  assert.throws(() => decodeGif(gif), /65535 x 65535/);
  // Many frames of a smaller size need as much memory.
  const many = rawGif(1, 1, WHITE_RED, Array.from({ length: 300 }, () => ({ w: 1, h: 1, index: 0 })));
  many.set([0, 4, 0, 4], at + 5);
  assert.throws(() => decodeGif(many), /1024 x 1024 .* 300 frames/);
  assert.ok(performance.now() - start < 1000);
  const file = join(OUT, 'huge-first-frame.gif');
  writeFileSync(file, gif);
  assert.equal(runCli([file, '--no-color']).code, 2);
});

test('flashing between white and an index that is not in the table fails', () => {
  const file = join(OUT, 'index-out-of-table.gif');
  writeFileSync(file, rawGif(1, 1, WHITE_RED, [{ w: 32, h: 32, index: 2 }, { w: 32, h: 32, index: 0 }]));
  const r = runCli([file, '--display', '1024x768', '--no-color']);
  assert.equal(r.code, 1, r.stdout + r.stderr);
});

test('a plain text extension changes nothing, also behind a graphic control block', () => {
  const raw = rawGif(1, 1, WHITE_RED, [{ w: 1, h: 1, index: 1 }]);
  const at = 13 + WHITE_RED.length + 19; // after the colour table and the loop block
  // remove rawGif's own 8 byte control block, or it replaces the one added below
  const plain = new Uint8Array([...raw.subarray(0, at), ...raw.subarray(at + 8)]);
  // control block: disposal 2, delay 0.5 s, index 1 transparent. Then a plain text block with the text "A".
  const control = [0x21, 0xf9, 4, 0x09, 50, 0, 1, 0];
  const text = [0x21, 0x01, 12, 0, 0, 0, 0, 1, 0, 1, 0, 8, 8, 0, 1, 1, 65, 0];
  const withBlocks = (...blocks: number[]) => decodeGif(new Uint8Array([...plain.subarray(0, at), ...blocks, ...plain.subarray(at)]));
  assert.deepEqual(withBlocks(...text), decodeGif(plain));
  // Chrome and Firefox skip the text and use the control block for the image that follows.
  assert.deepEqual(withBlocks(...control, ...text), withBlocks(...control));
  assert.notDeepEqual(withBlocks(...control).frames, decodeGif(plain).frames);
});

test('GIF report counts only displayed frames and their exact delays', () => {
  const file = join(OUT, 'held-last.gif');
  writeFileSync(file, makeGif(4, 4, [{ color: 0, delay: 10 }, { color: 1, delay: 390 }], 0));
  for (const loops of [1, 2]) {
    const r = runCli([file, '--json', '--timeline', ...(loops === 1 ? ['--no-loop'] : [])]);
    assert.equal(r.code, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.media.duration, 4 * loops);
    assert.equal(report.media.frames, 2 * loops);
    assert.equal(report.media.fps, 0.5);
    assert.deepEqual(report.timeline.t, loops === 1 ? [0, 0.1] : [0, 0.1, 4, 4.1]);
  }
});

test('transparent GIF flashing only on dark backgrounds fails with flash-on-dark-background', async () => {
  const file = join(OUT, 'transparent-white-flash.gif');
  writeFileSync(
    file,
    makeGif(16, 16, [
      { color: 1, delay: 10, disposal: 2 },
      { color: 0, delay: 10, transparent: true },
    ]),
  );
  const r = runCli([file, '--display', '200x200', '--json']);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.verdict, 'fail');
  assert.equal(rep.wcag231, 'fail');
  const reason = rep.reasons.find((x: { code: string }) => x.code === 'flash-on-dark-background');
  assert.ok(reason, 'expected flash-on-dark-background reason');
  assert.equal(reason.level, 'fail');
  // The explanation belongs with the failure, before the low frame rate note.
  assert.equal(rep.reasons[0].code, 'general-flash');
  assert.equal(rep.reasons[1].code, 'flash-on-dark-background');
  assert.match(reason.message, /#000000/);
  assert.match(reason.message, /--background ffffff/);
  assert.ok(rep.media.notes.some((n: string) => n.includes('#000000')));

  // Explicit --background ffffff runs once on white and passes.
  const whiteOnly = runCli([file, '--display', '200x200', '--background', 'ffffff', '--json']);
  assert.equal(whiteOnly.code, 0, whiteOnly.stdout + whiteOnly.stderr);
  const whiteRep = JSON.parse(whiteOnly.stdout);
  assert.equal(whiteRep.wcag231, 'pass');
  assert.ok(!whiteRep.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
  assert.ok(!whiteRep.media.notes.some((n: string) => n.includes('#000000')));
});

test('a transparent GIF warning over black beats a pass over white', () => {
  const file = join(OUT, 'transparent-warning.gif');
  writeFileSync(
    file,
    makeGif(100, 100, Array.from({ length: 7 }, (_, i) => (
      i % 2
        ? { color: 0, delay: 10, transparent: true }
        : { color: 1, delay: 10, disposal: 2 }
    ))),
  );
  const run = (args: string[]) => {
    const r = runCli([file, '--strict', '--json', ...args]);
    return { code: r.code, report: JSON.parse(r.stdout), output: r.stdout + r.stderr };
  };
  const white = run(['--background', 'ffffff']);
  const black = run(['--background', '000000']);
  const auto = run([]);
  assert.equal(white.report.verdict, 'pass', white.output);
  assert.equal(black.report.verdict, 'warn', black.output);
  assert.equal(auto.report.verdict, 'warn', auto.output);
  assert.equal(auto.code, 1, auto.output);
  assert.ok(auto.report.media.notes.some((n: string) => n.includes('#000000')), auto.report.media.notes.join(' | '));

  const sarifFile = join(OUT, 'transparent-warning.sarif');
  const sarifRun = runCli([file, '--strict', '--json', '--sarif', sarifFile]);
  assert.equal(sarifRun.code, 1, sarifRun.stdout + sarifRun.stderr);
  const sarif = JSON.parse(readFileSync(sarifFile, 'utf8'));
  const result = sarif.runs[0].results.find((x: { ruleId: string }) => x.ruleId === 'flash-on-dark-background');
  assert.ok(result, JSON.stringify(sarif.runs[0].results));
  assert.equal(result.level, 'warning');
  assert.match(result.message.text, /passes over white but warns over a dark background/);
  const rule = sarif.runs[0].tool.driver.rules[result.ruleIndex];
  assert.equal(rule.shortDescription.text, 'This transparent animated image passes or does not fail over white but warns or fails over a dark background (#000000).');
});

test('still transparent sticker passes without flash-on-dark-background', () => {
  const file = join(OUT, 'transparent-still.gif');
  writeFileSync(file, makeGif(16, 16, [{ color: 0, delay: 10, transparent: true }], null));
  const r = runCli([file, '--display', '200x200', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.wcag231, 'pass');
  assert.ok(!rep.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
});

test('transparent GIF failing on white and opaque flashing GIF do not report flash-on-dark-background', () => {
  const darkOnWhite = join(OUT, 'transparent-black-flash.gif');
  writeFileSync(
    darkOnWhite,
    makeGif(16, 16, [
      { color: 0, delay: 10, disposal: 2 },
      { color: 1, delay: 10, transparent: true },
    ]),
  );
  const r1 = runCli([darkOnWhite, '--display', '200x200', '--json']);
  assert.equal(r1.code, 1, r1.stdout + r1.stderr);
  const rep1 = JSON.parse(r1.stdout);
  assert.ok(!rep1.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));

  const opaque = join(OUT, 'opaque-flash.gif');
  writeFileSync(opaque, flashing(4, 10));
  const r2 = runCli([opaque, '--display', '200x200', '--json']);
  assert.equal(r2.code, 1, r2.stdout + r2.stderr);
  const rep2 = JSON.parse(r2.stdout);
  assert.ok(!rep2.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
});

test('--fix reduces a transparent GIF that only flashes on dark backgrounds', { skip: !(hasTool('ffmpeg') && hasTool('ffprobe')) }, () => {
  const file = join(OUT, 'transparent-white-flash-fix.gif');
  const out = join(OUT, 'transparent-white-flash-fixed.gif');
  writeFileSync(
    file,
    makeGif(16, 16, [
      { color: 1, delay: 10, disposal: 2 },
      { color: 0, delay: 10, transparent: true },
    ]),
  );
  const r = runCli([file, '--display', '200x200', '--fix', '--fix-out', out, '--json']);
  assert.equal(r.code, 1, 'the code is about the input'); // the written file is checked below
  const res = JSON.parse(r.stdout);
  assert.equal(res.before.wcag231, 'fail');
  assert.ok(res.before.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
  assert.equal(res.after.wcag231, 'pass');
});

test('transparent GIF passing both screens mentions both white and #000000 in media notes', () => {
  const file = join(OUT, 'transparent-both-pass.gif');
  writeFileSync(
    file,
    makeGif(16, 16, [
      { color: 3, delay: 20, disposal: 2 },
      { color: 3, delay: 20, transparent: true },
    ]),
  );
  const r = runCli([file, '--display', '200x200', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.wcag231, 'pass');
  assert.ok(
    rep.media.notes.includes(
      'The GIF has transparent pixels; they were screened over white and over #000000. On the command line, use --background to set the colour behind them.',
    ),
    rep.media.notes.join(' | '),
  );

  // Explicit --background skips the second screen and must not mention #000000.
  const rBg = runCli([file, '--display', '200x200', '--background', 'ffffff', '--json']);
  assert.equal(rBg.code, 0, rBg.stdout + rBg.stderr);
  const repBg = JSON.parse(rBg.stdout);
  assert.ok(
    !repBg.media.notes.some((n: string) => n.includes('#000000')),
    repBg.media.notes.join(' | '),
  );
});
