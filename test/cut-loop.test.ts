// A truncated looping animation is screened for the frames that are there, as browsers play them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import omggif from 'omggif';
import { decodeApng, decodeGif, loopApngFrames, loopGifFrames } from '../src/core/index.ts';
import { OUT, runCli } from './helpers.ts';
import { makeApngRgba, solid } from './apng-media.ts';

function seamFrames(width: number, height: number) {
  const black: [number, number, number, number] = [0, 0, 0, 255];
  const white: [number, number, number, number] = [255, 255, 255, 255];
  const colours = [black, white, black, white, black, white, black, black];
  return colours.map((data, i) => ({
    width,
    height,
    data: solid(width, height, data),
    delayNum: i === colours.length - 1 ? 500 : 50,
  }));
}

function makeSeamGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], width, height, { loop: 0 });
  const palette = [0x000000, 0xffffff];
  const colours = [0, 1, 0, 1, 0, 1, 0, 0];
  for (const [i, color] of colours.entries()) {
    g.addFrame(0, 0, width, height, new Array(width * height).fill(color), { palette, delay: i === colours.length - 1 ? 50 : 5 });
  }
  return buf.slice(0, g.end());
}

function twoFrames(width: number, height: number) {
  return [0, 1].map((i) => ({
    width,
    height,
    data: solid(width, height, i ? [255, 255, 255, 255] : [0, 0, 0, 255]),
    delayNum: 100,
  }));
}

function makeTwoFrameGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf as unknown as number[], width, height, { loop: 0 });
  const palette = [0x000000, 0xffffff];
  g.addFrame(0, 0, width, height, new Array(width * height).fill(0), { palette, delay: 10 });
  g.addFrame(0, 0, width, height, new Array(width * height).fill(1), { palette, delay: 10 });
  return buf.slice(0, g.end());
}

test('a two-picture looping GIF or APNG missing only its end is screened while looping', async () => {
  const apngBytes = makeApngRgba(200, 200, twoFrames(200, 200), { plays: 0 });
  const cutApng = apngBytes.slice(0, apngBytes.length - 12); // every frame, no IEND
  const gifBytes = makeTwoFrameGif(200, 200);
  const cutGif = gifBytes.slice(0, gifBytes.length - 1); // every frame, no trailer

  // Chromium, Firefox and WebKit loop the readable frames of these files, so playing them once would miss real flashes.
  for (const [name, bytes] of [['two-cut-loop.png', cutApng], ['two-cut-loop.gif', cutGif]] as const) {
    const file = join(OUT, name);
    writeFileSync(file, bytes);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 1, `${name}: ${r.stdout}${r.stderr}`);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.wcag231, 'fail', name);
    assert.equal(rep.complete, false, name);
    assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'), name);
    assert.ok(rep.media.notes.some((n: string) => n.includes('screened while looping')), `${name}: ${rep.media.notes.join(' | ')}`);
  }

  const apng = await decodeApng(cutApng);
  assert.ok(loopApngFrames(apng).length > apng.frames.length + 1, 'the APNG is expanded past one play');
  const gif = decodeGif(cutGif);
  assert.ok(loopGifFrames(gif).length > gif.frames.length + 1, 'the GIF is expanded past one play');
});

test('a looping GIF or APNG cut at a frame boundary keeps looping its readable frames', async () => {
  const apngBytes = makeApngRgba(200, 200, seamFrames(200, 200), { plays: 0 });
  const cutApng = apngBytes.slice(0, apngBytes.length - 12); // every frame, no IEND
  const apng = await decodeApng(cutApng);
  assert.equal(apng.truncated, true);
  assert.ok(loopApngFrames(apng).length > apng.frames.length + 1, 'expanded past one play because browsers loop the readable frames');

  const gifBytes = makeSeamGif(200, 200);
  const cutGif = gifBytes.slice(0, gifBytes.length - 1); // every frame, no trailer
  const gif = decodeGif(cutGif);
  assert.equal(gif.truncated, true);
  assert.ok(loopGifFrames(gif).length > gif.frames.length + 1, 'expanded past one play because browsers loop the readable frames');

  for (const [name, bytes] of [['cut-loop.png', cutApng], ['cut-loop.gif', cutGif]] as const) {
    const file = join(OUT, name);
    writeFileSync(file, bytes);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 1, `${name}: ${r.stdout}${r.stderr}`);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.wcag231, 'fail', `${name}: browsers loop the readable prefix, so its flashes are real`);
    assert.equal(rep.complete, false);
    assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'incomplete'), name);
    assert.ok(rep.media.notes.some((n: string) => n.includes('screened while looping')), `${name}: ${rep.media.notes.join(' | ')}`);
  }
});
