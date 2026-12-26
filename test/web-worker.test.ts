// The analysis worker without a browser: its message handler and postMessage are driven directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FromWorker, ToWorker } from '../web/src/protocol.ts';

test('stills cover the whole video after the worker reaches its storage cap', async () => {
  const messages: FromWorker[] = [];
  const scope = {
    onmessage: null as null | ((event: { data: ToWorker }) => void),
    postMessage: (message: FromWorker) => messages.push(message),
  };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'self');
  Object.defineProperty(globalThis, 'self', { configurable: true, value: scope });
  try {
    await import('../web/src/worker.ts');
    assert.ok(scope.onmessage);
    const send = (data: ToWorker) => scope.onmessage!({ data });
    send({
      type: 'start', width: 2, height: 2, format: 'rgb', displayWidth: 2, displayHeight: 2,
      fps: 8, areaRule: 'wcag', media: { source: 'long.mp4', kind: 'video' }, sampled: false,
    });
    for (let i = 0; i < 160 * 8; i++) {
      const data = new Uint8Array(2 * 2 * 3);
      send({ type: 'frame', data: data.buffer, t: i / 8 });
    }
    send({ type: 'end' });
    const done = messages.find((m) => m.type === 'done');
    assert.ok(done && done.type === 'done');
    assert.ok(done.stills.length <= 1200, `stored ${done.stills.length} stills`);
    assert.ok(done.stills[0].t <= 0.125, `first still is at ${done.stills[0].t}`);
    assert.ok(done.stills[done.stills.length - 1].t >= 159.5, `last still is at ${done.stills[done.stills.length - 1].t}`);

    messages.length = 0;
    send({
      type: 'start', width: 320, height: 569, format: 'rgba', displayWidth: 320, displayHeight: 569,
      fps: 8, areaRule: 'wcag', media: { source: 'portrait.mp4', kind: 'video' }, sampled: false,
    });
    const frame = new Uint8Array(320 * 569 * 4);
    for (let i = 0; i < 300; i++) send({ type: 'frame', data: frame.buffer, t: i / 8 });
    send({ type: 'end' });
    const result = messages.find((m) => m.type === 'done');
    assert.ok(result && result.type === 'done');
    const bytes = result.stills.reduce((n, s) => n + s.before.byteLength + s.after.byteLength, 0);
    assert.ok(bytes <= 128 * 1024 * 1024, `stored ${bytes} bytes of portrait stills`);
    assert.equal(result.stills[0].t, 0);
    assert.ok(result.stills.at(-1)!.t >= 37);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'self', descriptor);
    else delete (globalThis as { self?: unknown }).self;
  }
});
