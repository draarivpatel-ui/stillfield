// The cached and replayed APNG playback paths produce the same pictures and decode state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ApngDecoder, ApngPlayback } from '../src/core/apng.ts';
import type { ApngPlaybackMode } from '../src/core/apng.ts';
import { makeApngRgba, solid } from './apng-media.ts';

async function fingerprint(bytes: Uint8Array, mode: ApngPlaybackMode): Promise<string> {
  const playback = await ApngPlayback.create(new ApngDecoder(bytes), mode);
  const state = { transparent: false, damagedFrames: 0 };
  const hash = createHash('sha256');
  for (let pass = 0; pass < 3; pass++) {
    for await (const frame of playback.frames(state, { reuse: true })) hash.update(frame);
  }
  hash.update(JSON.stringify(state));
  return hash.digest('hex');
}

test('cache and replay produce identical passes on one APNG', async () => {
  const cases = [
    makeApngRgba(8, 8, [
      { width: 8, height: 8, data: solid(8, 8, [0, 0, 0, 255]) },
      { width: 8, height: 8, data: solid(8, 8, [255, 255, 255, 255]) },
    ]),
    makeApngRgba(8, 8, [
      { width: 8, height: 8, data: solid(8, 8, [0, 0, 255, 255]) },
      { width: 4, height: 4, x: 2, y: 2, data: solid(4, 4, [255, 0, 0, 255]), disposeOp: 1 },
      { width: 2, height: 2, x: 6, y: 6, data: solid(2, 2, [0, 255, 0, 128]), blendOp: 1 },
    ]),
    makeApngRgba(8, 8, [
      { width: 8, height: 8, data: solid(8, 8, [255, 255, 255, 255]) },
      { width: 4, height: 4, x: 2, y: 2, data: solid(4, 4, [255, 0, 0, 255]), disposeOp: 2 },
      { width: 2, height: 2, x: 0, y: 0, data: solid(2, 2, [0, 0, 0, 0]), blendOp: 0 },
    ], { separateDefault: true }),
  ];
  for (const [i, bytes] of cases.entries()) {
    assert.equal(await fingerprint(bytes, 'cache'), await fingerprint(bytes, 'replay'), `case ${i}`);
  }
});

test('overlapping replay passes use independent buffers', async () => {
  const bytes = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, [255, 255, 255, 255]) },
    { width: 4, height: 4, x: 2, y: 2, data: solid(4, 4, [255, 0, 0, 255]), disposeOp: 2 },
    { width: 8, height: 8, data: solid(8, 8, [0, 0, 0, 255]) },
  ]);
  const playback = await ApngPlayback.create(new ApngDecoder(bytes), 'replay');
  const a = playback.frames({ transparent: false, damagedFrames: 0 }, { reuse: true })[Symbol.asyncIterator]();
  const b = playback.frames({ transparent: false, damagedFrames: 0 }, { reuse: true })[Symbol.asyncIterator]();
  const firstA = (await a.next()).value as Uint8Array;
  const firstB = (await b.next()).value as Uint8Array;
  assert.notStrictEqual(firstA, firstB);
  const hashA = createHash('sha256').update(firstA);
  const hashB = createHash('sha256').update(firstB);
  while (true) {
    const nextA = await a.next();
    const nextB = await b.next();
    if (nextA.done || nextB.done) {
      assert.equal(nextA.done, nextB.done);
      break;
    }
    hashA.update(nextA.value);
    hashB.update(nextB.value);
  }
  assert.equal(hashA.digest('hex'), hashB.digest('hex'));
});

test('sequential replay passes share one workspace', async () => {
  const bytes = makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, [255, 255, 255, 255]) },
    { width: 4, height: 4, x: 2, y: 2, data: solid(4, 4, [255, 0, 0, 255]), disposeOp: 2 },
  ]);
  const playback = await ApngPlayback.create(new ApngDecoder(bytes), 'replay');
  const firstPass = playback.frames({ transparent: false, damagedFrames: 0 }, { reuse: true })[Symbol.asyncIterator]();
  const first = (await firstPass.next()).value as Uint8Array;
  while (!(await firstPass.next()).done) {
    // Finish the pass; only sequential passes may share the workspace.
  }
  const secondPass = playback.frames({ transparent: false, damagedFrames: 0 }, { reuse: true })[Symbol.asyncIterator]();
  assert.strictEqual((await secondPass.next()).value, first);
});

test('the fixed byte budget chooses cache or replay once', async () => {
  const small = await ApngPlayback.create(new ApngDecoder(makeApngRgba(4, 4, [{ width: 4, height: 4, data: solid(4, 4, [0, 0, 0, 255]) }])));
  assert.equal(small.usesCache, true);
  const onePixel = solid(1, 1, [255, 0, 0, 255]);
  const large = makeApngRgba(1024, 1024, Array.from({ length: 65 }, (_, i) => ({
    width: 1,
    height: 1,
    x: i,
    y: 0,
    data: onePixel,
  })), { separateDefault: true });
  const replay = await ApngPlayback.create(new ApngDecoder(large));
  assert.equal(replay.usesCache, false);
});
