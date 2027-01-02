// A variable-rate file is screened frame by frame in the browser, as the command line does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { screen } from '../src/node/screen.ts';
import { dropFile } from './web-page.ts';
import { writeLongFreezeClip, writeVariableRateClip } from './vfr-media.ts';

test('a variable-rate flash fails in Chromium', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-vfr-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeVariableRateClip(root);
  const direct = await screen(file, { timeline: false, areaRule: 'frame', display: 'native' });
  assert.equal(direct.verdict, 'fail', JSON.stringify(direct.reasons));
  const page = await dropFile(file);
  assert.deepEqual(page.errors, []);
  assert.equal(page.played, false);
  assert.equal(page.verdict, 'Fail', page.reasons);
  assert.doesNotMatch(page.reasons, /not read|its frame rate/);
});

test('a 30 fps long freeze stays a plain pass in Chromium', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-freeze-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = writeLongFreezeClip(root);
  const direct = await screen(file, { timeline: false, areaRule: 'frame', display: 'native' });
  assert.equal(direct.verdict, 'pass', JSON.stringify(direct.reasons));
  const page = await dropFile(file);
  assert.deepEqual(page.errors, []);
  assert.equal(page.verdict, 'Pass', page.reasons);
  assert.doesNotMatch(page.reasons, /not read|frames a second|frame rate could not/);
});

test('two switched-on video tracks that a browser both marks as selected never pass cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-two-tracks-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const film = (name: string, rate: number, light: string) => {
    const file = join(root, name);
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=gray:s=320x240:r=${rate}:d=2,format=gray,geq=lum='${light}'`,
      '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', file], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    return file;
  };
  // Samples 30 times a second, the timing of the calm film, always meet the same light of the flashing one.
  const both = join(root, 'both.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', film('flash.mp4', 90, 'if(eq(mod(N,3),1),235,16)'), '-i', film('calm.mp4', 30, '128'),
    '-map', '0:v', '-map', '1:v', '-c', 'copy', both], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  // WebKit lists every switched-on track as selected and shows the first one. Chromium has no such list.
  const page = await dropFile(both, undefined, `Object.defineProperty(HTMLMediaElement.prototype, 'videoTracks', {
    configurable: true, get: () => [{ id: '1', selected: true }, { id: '2', selected: true }] });`);
  assert.deepEqual(page.errors, []);
  assert.equal(page.verdict, 'Fail', page.reasons);
  assert.match(page.reasons, /has 2 video tracks/);
});
