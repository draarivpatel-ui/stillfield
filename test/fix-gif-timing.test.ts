import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omggif from 'omggif';
import { decodeGif } from '../src/core/gif.ts';
import { fix } from '../src/node/screen.ts';
import { OUT, runCli, writeLoopingFlashingGif } from './helpers.ts';

test('the fix API refuses GIF bytes under another image name before writing', async () => {
  const input = join(OUT, 'misnamed-fix.webp');
  const output = join(OUT, 'misnamed-fix.reduced.mp4');
  writeLoopingFlashingGif(input);
  await assert.rejects(fix(input, output), /GIF with another name/);
  assert.equal(existsSync(output), false);
});

for (const delays of [[10, 15, 10, 25], [300, 350], [2, 3, 4, 1, 0, 15]]) {
  test(`--fix keeps each GIF frame and its playback delay (${delays.join(', ')} cs)`, () => {
    const input = join(OUT, `timing-${delays[0]}.gif`);
    const out = join(OUT, `timing-${delays[0]}.reduced.gif`);
    const bytes = new Uint8Array(4096);
    const gif = new omggif.GifWriter(bytes as unknown as number[], 16, 16, { loop: 2 });
    for (const [i, delay] of delays.entries()) {
      gif.addFrame(0, 0, 16, 16, new Array(256).fill(i % 2), { palette: [0, 0xffffff], delay });
    }
    writeFileSync(input, bytes.slice(0, gif.end()));
    const r = runCli([input, '--fix', '--fix-out', out, '--json']);
    assert.equal(r.code, 0, r.stderr);
    const result = decodeGif(new Uint8Array(readFileSync(out)));
    assert.equal(result.loopCount, 2);
    assert.deepEqual(result.delays, delays.map((cs) => cs < 2 ? 0.1 : cs / 100));
  });
}

test('--no-loop screens both the original and the written GIF once', () => {
  const input = join(OUT, 'single-play-screen.gif');
  const out = join(OUT, 'single-play-screen.reduced.gif');
  const bytes = new Uint8Array(4096);
  const gif = new omggif.GifWriter(bytes as unknown as number[], 16, 16, { loop: 2, palette: [0, 0xffffff] });
  for (const i of [0, 1]) gif.addFrame(0, 0, 16, 16, new Array(256).fill(i), { delay: 10 });
  writeFileSync(input, bytes.slice(0, gif.end()));
  const r = runCli([input, '--fix', '--fix-out', out, '--no-loop', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const { before, after } = JSON.parse(r.stdout);
  assert.equal(before.media.frames, 2);
  assert.equal(after.media.frames, 2);
  assert.equal(after.media.duration, 0.2);
  assert.match(after.media.notes.join(' '), /Looping GIF screened once/);
  assert.equal(decodeGif(new Uint8Array(readFileSync(out))).loopCount, 2);
});

test('--fix filters dark red flashes detected with --red-floor 0', () => {
  const input = join(OUT, 'dark-red.gif');
  const bytes = new Uint8Array(4096);
  const gif = new omggif.GifWriter(bytes as unknown as number[], 16, 16, { loop: 0, palette: [0, 0x100000] });
  for (const i of [0, 1]) gif.addFrame(0, 0, 16, 16, new Array(256).fill(i), { delay: 10 });
  writeFileSync(input, bytes.slice(0, gif.end()));
  const r = runCli([input, '--fix', '--area', 'frame', '--red-floor', '0', '--json']);
  assert.equal(r.code, 1, r.stderr);
  const { before, after } = JSON.parse(r.stdout);
  assert.equal(before.red.maxFlashesPerSecond, 5);
  assert.equal(after.red.maxFlashesPerSecond, 0);
  assert.equal(after.wcag231, 'pass');
});

test('quiet --fix qualifies a single play of a looping GIF', () => {
  const input = join(OUT, 'quiet-loop.gif');
  const bytes = new Uint8Array(4096);
  const gif = new omggif.GifWriter(bytes as unknown as number[], 16, 16, { loop: 0, palette: [0, 0xffffff] });
  for (const i of [0, 1]) gif.addFrame(0, 0, 16, 16, new Array(256).fill(i), { delay: 10 });
  writeFileSync(input, bytes.slice(0, gif.end()));
  assert.equal(runCli([input, '--area', 'frame', '-q']).code, 1);
  const r = runCli([input, '--area', 'frame', '--fix', '--no-loop', '-q']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.match(/^PASS .*screened once/gm)?.length, 2, r.stdout);
});
