// Animated WebP in the Action's changed-file scan: renamed PNGs are screened, WebP names are warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANIMATED_WEBP_NOT_CHECKED, UNCERTAIN_WEBP_NOT_CHECKED } from '../src/core/index.ts';
import { PNG } from 'pngjs';
import { OUT } from './helpers.ts';
import { makeApngRgba, solid } from './apng-media.ts';
import { ANIMATED_WEBP, STILL_WEBP, WEBP_ANIM_WITHOUT_FLAG } from './webp-media.ts';

const ACTION = join(import.meta.dirname, '..', 'src', 'action.ts');

function runAction(cwd: string) {
  const summary = join(cwd, 'summary.md');
  const output = join(cwd, 'output.txt');
  writeFileSync(summary, '');
  writeFileSync(output, '');
  const r = spawnSync(process.execPath, [ACTION], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: '',
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      INPUT_PATHS: '',
      INPUT_SARIF: join(cwd, 'stillfield.sarif'),
    },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, summary: readFileSync(summary, 'utf8') };
}

function repo(name: string, files: Record<string, Buffer | Uint8Array>, beforeAdd?: (dir: string) => void): string {
  const dir = join(OUT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'test');
  writeFileSync(join(dir, 'notes.txt'), 'base');
  g('add', '.');
  g('commit', '-qm', 'base');
  for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), bytes);
  beforeAdd?.(dir);
  g('add', '.');
  g('commit', '-qm', 'pr');
  return dir;
}

function flashingApngBytes(): Buffer {
  return Buffer.from(makeApngRgba(200, 200, Array.from({ length: 8 }, (_, i) => ({
    width: 200, height: 200, data: solid(200, 200, i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]), delayNum: 100,
  }))));
}

test('a flashing APNG named .webp is screened as its bytes, not skipped', () => {
  const dir = repo('action-webp-named-apng', { 'anim.webp': flashingApngBytes() });
  const r = runAction(dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL anim\.webp/);
  assert.doesNotMatch(r.stdout, /Animated WebP is not checked yet/);
});


function twoFrameFlashingApngBytes(): Buffer {
  return Buffer.from(makeApngRgba(200, 200, [
    { width: 200, height: 200, data: solid(200, 200, [0, 0, 0, 255]), delayNum: 100 },
    { width: 200, height: 200, data: solid(200, 200, [255, 255, 255, 255]), delayNum: 100 },
  ]));
}

test('a two-frame looping APNG named .webp cannot pass in the default Action scan', () => {
  const dir = repo('action-webp-two-frame-apng', { 'anim.webp': twoFrameFlashingApngBytes() });
  const r = runAction(dir);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL anim\.webp/);
});

test('a folder link named .webp reaches the folder reader instead of vanishing', () => {
  const dir = repo('action-webp-folder-link', {}, (checkout) => {
    mkdirSync(join(checkout, 'frames'));
    writeFileSync(join(checkout, 'frames', 'frame0.png'), PNG.sync.write(new PNG({ width: 8, height: 8 })));
    symlinkSync('frames', join(checkout, 'link.webp'));
  });
  const r = runAction(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS link\.webp/);
});

test('the default Action scan does not skip animated WebP renamed as PNG or APNG', () => {
  const dir = repo('action-webp-renamed-pngs', {
    'renamed.png': ANIMATED_WEBP,
    'renamed.apng': ANIMATED_WEBP,
  });
  const r = runAction(dir);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`::error file=renamed\\.png,title=stillfield could not screen::${ANIMATED_WEBP_NOT_CHECKED}`));
  assert.match(r.stdout, new RegExp(`::error file=renamed\\.apng,title=stillfield could not screen::${ANIMATED_WEBP_NOT_CHECKED}`));
});

test('the default Action scan warns about animated or doubtful WebP and silently leaves still WebP out', () => {
  const dir = repo('action-webp-changed-warning', {
    'anim.webp': ANIMATED_WEBP,
    'doubtful.webp': WEBP_ANIM_WITHOUT_FLAG,
    'still.webp': STILL_WEBP,
  });
  const r = runAction(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`::warning file=anim\\.webp,title=stillfield could not screen::${ANIMATED_WEBP_NOT_CHECKED}`));
  assert.match(r.stdout, new RegExp(`::warning file=doubtful\\.webp,title=stillfield could not screen::${UNCERTAIN_WEBP_NOT_CHECKED}`));
  assert.doesNotMatch(r.stdout, /::error file=(anim|doubtful)\.webp/);
  assert.match(r.summary, /anim\.webp.*NOT SCREENED/);
  assert.match(r.summary, /doubtful\.webp.*NOT SCREENED/);
  assert.match(r.summary, /2 files were not screened/);
  assert.doesNotMatch(r.stdout + r.summary, /still\.webp/);
});
