// The GitHub Action entry point, run locally with the environment GitHub would give it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, writeClip, writePngFolder, writeSmallFlashingGif, writeLoopingFlashingGif, writeSoundOnlyContainer, writeSpatialClip, writeWhiteFlashGif } from './helpers.ts';
import { makeApngRgba, solid } from './apng-media.ts';
import { animatedAvifBytes } from './avif-sequence-media.ts';
import { heicSequenceBytes, stillAvifBytes, stillHeicBytes, tiledHeicBytes } from './still-image-media.ts';
import { PNG } from 'pngjs';
import omggif from 'omggif';
import { deflateSync } from 'node:zlib';

const ACTION = join(import.meta.dirname, '..', 'src', 'action.ts');

test('action.yml and the changed-file default extension list are the same', () => {
  const yml = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../src/action.ts', import.meta.url), 'utf8');
  const ymlDefault = /extensions:\s*\n\s+description:[^\n]*\n\s+required:[^\n]*\n\s+default: '([^']+)'/.exec(yml)?.[1];
  assert.equal(ymlDefault, /const DEFAULT_EXTENSIONS = '([^']+)'/.exec(source)?.[1]);
});

function runAction(cwd: string, env: Record<string, string>) {
  const summary = join(cwd, 'summary.md');
  const output = join(cwd, 'output.txt');
  writeFileSync(summary, '');
  writeFileSync(output, '');
  const r = spawnSync(process.execPath, [ACTION], {
    cwd,
    encoding: 'utf8',
    // Not the event of the job that runs these tests.
    env: { ...process.env, GITHUB_EVENT_PATH: '', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, summary: readFileSync(summary, 'utf8'), output: readFileSync(output, 'utf8') };
}

test('explicit paths: fails the job on a failing clip and writes SARIF, summary and outputs', async () => {
  const fail = await writeClip('fail-full-4hz', '.mp4');
  const pass = await writeClip('pass-full-2hz', '.mp4');
  const dir = join(OUT, 'action-explicit');
  mkdirSync(dir, { recursive: true });
  const r = runAction(dir, { INPUT_PATHS: `${fail}\n${pass}`, INPUT_SARIF: join(dir, 'out.sarif') });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error file=.*fail-full-4hz\.mp4,title=stillfield general-flash::/);
  assert.match(r.stdout, /This does not change the result\./);
  assert.match(r.summary, /\| FAIL \|/);
  assert.match(r.summary, /\| PASS \|/);
  assert.match(r.summary, /not a certification/);
  assert.match(r.output, /verdict=fail/);
  const sarif = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
  assert.equal(sarif.runs[0].results[0].ruleId, 'general-flash');
});

test('a looping GIF named .webp is screened as a GIF in explicit paths', () => {
  const dir = join(OUT, 'action-webp-gif-explicit');
  mkdirSync(dir, { recursive: true });
  writeLoopingFlashingGif(join(dir, 'flash-as.webp'));
  const r = runAction(dir, { INPUT_PATHS: 'flash-as.webp' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash-as\.webp/);
  assert.match(r.summary, /\| FAIL \| 5 \|/);
});

test('a small flashing GIF named .webp fails in explicit paths at the reference size', () => {
  const dir = join(OUT, 'action-webp-small-gif-explicit');
  mkdirSync(dir, { recursive: true });
  writeSmallFlashingGif(join(dir, 'small-flash-as.webp'));
  const r = runAction(dir, { INPUT_PATHS: 'small-flash-as.webp' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL small-flash-as\.webp/);
});

test('a sound-only picture name keeps its no-video message in explicit paths', () => {
  const dir = join(OUT, 'action-sound-only-explicit');
  mkdirSync(dir, { recursive: true });
  writeSoundOnlyContainer('mp4', join(dir, 'sound-as.png'));
  const r = runAction(dir, { INPUT_PATHS: 'sound-as.png' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /sound-as\.png has no video stream/);
});

test('explicit paths report missing files and unmatched patterns', async () => {
  const dir = join(OUT, 'action-missing');
  mkdirSync(dir, { recursive: true });
  const missing = runAction(dir, { INPUT_PATHS: 'flsh.gif' });
  assert.equal(missing.code, 2, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /flsh\.gif/);

  copyFileSync(await writeClip('pass-slow-fade', '.gif'), join(dir, 'flash.gif'));
  const partial = runAction(dir, { INPUT_PATHS: 'flash.gif\nmissing-*.gif' });
  assert.equal(partial.code, 2, partial.stdout + partial.stderr);
  assert.match(partial.stdout, /missing-\*\.gif/);
});

test('explicit paths prefer literal files with glob characters in their names', async () => {
  const dir = join(OUT, 'action-literal');
  mkdirSync(dir, { recursive: true });
  copyFileSync(await writeClip('pass-slow-fade', '.gif'), join(dir, 'flash [1].gif'));
  const r = runAction(dir, { INPUT_PATHS: 'flash [1].gif' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS flash \[1\]\.gif/);
  assert.match(r.output, /verdict=pass/);
});

test('changed files mode: screens only media added by the last commit of a pull request', async () => {
  const dir = join(OUT, 'action-repo');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'test');
  copyFileSync(await writeClip('fail-red-4hz', '.mp4'), join(dir, 'old.mp4'));
  g('add', '.');
  g('commit', '-qm', 'base');
  copyFileSync(await writeClip('pass-small-4hz', '.mp4'), join(dir, 'new.mp4'));
  writeFileSync(join(dir, 'anim.png'), makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, [255, 0, 0, 255]), delayNum: 500 },
    { width: 8, height: 8, data: solid(8, 8, [127, 127, 127, 255]), delayNum: 500 },
  ]));
  const still = new PNG({ width: 8, height: 8 });
  writeFileSync(join(dir, 'still.png'), PNG.sync.write(still));
  writeFileSync(join(dir, 'notes.txt'), 'not media');
  g('add', '.');
  g('commit', '-qm', 'pr');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS new\.mp4/);
  assert.match(r.stdout, /PASS anim\.png/);
  assert.doesNotMatch(r.stdout, /old\.mp4/);
  assert.doesNotMatch(r.stdout, /still\.png/);
  assert.match(r.output, /verdict=pass/);
});

test('fail-on warn fails the job on a warning', async () => {
  const warn = await writeClip('borderline-area-under', '.mp4');
  const dir = join(OUT, 'action-warn');
  mkdirSync(dir, { recursive: true });
  assert.equal(runAction(dir, { INPUT_PATHS: warn }).code, 0);
  assert.equal(runAction(dir, { INPUT_PATHS: warn, INPUT_FAIL_ON: 'warn' }).code, 1);
});

test('the summary marks a capped flash rate as a lower bound', () => {
  const dir = join(OUT, 'action-fast');
  mkdirSync(dir, { recursive: true });
  const clip = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
    'color=black:s=160x160:r=24,geq=lum=if(mod(N\\,2)\\,235\\,16):cb=128:cr=128',
    '-t', '2', '-c:v', 'libx264', join(dir, 'fast.mp4')], { encoding: 'utf8' });
  assert.equal(clip.status, 0, clip.stderr);
  const r = runAction(dir, { INPUT_PATHS: 'fast.mp4', INPUT_DISPLAY: 'native' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.summary, /\| FAIL \| 8\+ \| 0 \|/);
});

test('fail-on warn catches flashes that change place as a warning', async () => {
  const warn = await writeSpatialClip('.mp4');
  const dir = join(OUT, 'action-spatial-warn');
  mkdirSync(dir, { recursive: true });
  const r = runAction(dir, { INPUT_PATHS: warn, INPUT_FAIL_ON: 'warn' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning file=.*title=stillfield general-spatial-flash::/);
  const sarif = JSON.parse(readFileSync(join(dir, 'stillfield.sarif'), 'utf8'));
  assert.ok(sarif.runs[0].results.some((x: { ruleId: string; level: string }) => x.ruleId === 'general-spatial-flash' && x.level === 'warning'));
});

test('the Action identifies --background as a command line option', () => {
  const dir = join(OUT, 'action-transparent');
  mkdirSync(dir, { recursive: true });
  writeWhiteFlashGif(join(dir, 'flash.gif'));
  const r = runAction(dir, { INPUT_PATHS: 'flash.gif', INPUT_DISPLAY: '200x200' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /flash-on-dark-background.*command line.*--background ffffff/i);
});

test('a bad fail-on input stops the job with exit 2', () => {
  const dir = join(OUT, 'action-bad-fail-on');
  mkdirSync(dir, { recursive: true });
  for (const bad of ['warning', 'Warn']) {
    const r = runAction(dir, { INPUT_PATHS: 'none.mp4', INPUT_FAIL_ON: bad });
    assert.equal(r.code, 2);
    assert.match(r.stdout, /fail-on must be/);
  }
});

test('changed files mode finds media with non ASCII names (git path quoting is off)', async () => {
  const dir = join(OUT, 'action-unicode');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'test');
  writeFileSync(join(dir, 'readme.txt'), 'base');
  g('add', '.');
  g('commit', '-qm', 'base');
  copyFileSync(await writeClip('fail-full-4hz', '.mp4'), join(dir, 'vidéo, 1.mp4'));
  g('add', '.');
  g('commit', '-qm', 'pr');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL vidéo, 1\.mp4/);
  // the comma in the name is escaped in the workflow command property
  assert.match(r.stdout, /::error file=vidéo%2C 1\.mp4,title=stillfield general-flash::/);
  assert.match(r.summary, /\| `vidéo, 1\.mp4` \| FAIL \|/);
});

test('workflow command and table escaping', async () => {
  const { escapeProperty, escapeData, escapeCell } = await import('../src/node/workflow.ts');
  assert.equal(escapeProperty('a,b:c%d\ne'), 'a%2Cb%3Ac%25d%0Ae');
  assert.equal(escapeData('50%\nnext'), '50%25%0Anext');
  assert.equal(escapeCell('a|b'), 'a\\|b');
});

test('a bad area input stops the job with exit 2', () => {
  const dir = join(OUT, 'action-bad-area');
  mkdirSync(dir, { recursive: true });
  const r = runAction(dir, { INPUT_PATHS: 'none.mp4', INPUT_AREA: 'wcga' });
  assert.equal(r.code, 2);
  assert.match(r.stdout, /area must be/);
});

test('a bad display input stops the job with exit 2', () => {
  const dir = join(OUT, 'action-bad-display');
  mkdirSync(dir, { recursive: true });

  const r = runAction(dir, {
    INPUT_PATHS: 'none.mp4',
    INPUT_DISPLAY: '1280*720',
  });

  assert.equal(r.code, 2);
  assert.match(r.stdout, /(?<!--)display must be WIDTHxHEIGHT/);
});

test('a push of several commits screens all of them from a checkout with fetch-depth 2', async () => {
  const dir = join(OUT, 'action-push');
  rmSync(dir, { recursive: true, force: true });
  const origin = join(dir, 'origin');
  const checkout = join(dir, 'checkout');
  mkdirSync(origin, { recursive: true });
  const g = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', a, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g(origin, 'init', '-q');
  g(origin, 'config', 'user.email', 'test@example.invalid');
  g(origin, 'config', 'user.name', 'test');
  // GitHub also hands out a commit asked for by its id
  g(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const commit = async (file: string, clip: string | null) => {
    if (clip) copyFileSync(await writeClip(clip, '.gif'), join(origin, file));
    else writeFileSync(join(origin, file), file);
    g(origin, 'add', '.');
    g(origin, 'commit', '-qm', file);
    return g(origin, 'rev-parse', 'HEAD');
  };
  const before = await commit('base.txt', null);
  await commit('first.gif', 'fail-red-4hz');
  await commit('second.txt', null);
  const after = await commit('third.gif', 'pass-full-2hz');
  g(dir, 'clone', '-q', '--depth', '2', `file://${origin}`, checkout);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', before], { cwd: checkout }).status, 0, 'the checkout must not hold the commit before the push');
  const event = join(dir, 'event.json');
  writeFileSync(event, JSON.stringify({ before, after }));
  const r = runAction(checkout, { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.match(r.stdout, /FAIL first\.gif/, r.stdout + r.stderr);
  assert.match(r.stdout, /third\.gif/);
  assert.equal(r.code, 1);
});

test('a new branch screens media from every commit in a checkout with fetch-depth 2', async () => {
  const dir = join(OUT, 'action-new-branch');
  rmSync(dir, { recursive: true, force: true });
  const origin = join(dir, 'origin');
  mkdirSync(origin, { recursive: true });
  const g = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', a, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g(origin, 'init', '-q', '-b', 'main');
  g(origin, 'config', 'user.email', 'test@example.invalid');
  g(origin, 'config', 'user.name', 'test');
  g(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const commit = async (file: string, clip: string | null, message = file) => {
    if (clip) copyFileSync(await writeClip(clip, '.gif'), join(origin, file));
    else writeFileSync(join(origin, file), file);
    g(origin, 'add', '.');
    g(origin, 'commit', '-qm', message);
    return g(origin, 'rev-parse', 'HEAD');
  };
  const old = await commit('old.gif', 'fail-red-4hz', 'first\n\nparent main');
  const ids = [await commit('first.gif', 'fail-red-4hz'), await commit('second.txt', null), await commit('third.txt', null)];
  // The event in a workflow names the commits, but not their files.
  const push = (name: string, commits: string[]) => {
    const checkout = join(dir, name);
    g(dir, 'clone', '-q', '--depth', '2', `file://${origin}`, checkout);
    const event = join(dir, `${name}.json`);
    writeFileSync(event, JSON.stringify({ before: '0'.repeat(40), after: ids[2], commits: commits.map((id) => ({ id })) }));
    return runAction(checkout, { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  };
  const branch = push('branch', ids);
  assert.equal(branch.code, 1, branch.stdout + branch.stderr);
  assert.match(branch.stdout, /FAIL first\.gif/);
  assert.doesNotMatch(branch.stdout, /old\.gif/);
  const whole = push('whole', [old, ...ids]);
  assert.match(whole.stdout, /FAIL old\.gif/, whole.stdout + whole.stderr);
  // A new tag lists no commits, so only its last commit is screened, and that one has no media.
  const tag = push('tag', []);
  assert.equal(tag.code, 0, tag.stdout + tag.stderr);
  assert.doesNotMatch(tag.stdout, /first\.gif/);
});

test('unreadable files appear in the summary without counting as screened', () => {
  const dir = join(OUT, 'action-broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'broken.gif'), 'not a GIF');
  const r = runAction(dir, { INPUT_PATHS: 'broken.gif' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.summary, /Screened 0 files/);
  assert.match(r.summary, /broken\.gif.*NOT SCREENED/);
  const sarif = JSON.parse(readFileSync(join(dir, 'stillfield.sarif'), 'utf8'));
  assert.ok(sarif.runs[0].results.some((x: { ruleId: string; level: string }) => x.ruleId === 'not-screened' && x.level === 'error'));
});

test('a slow log reader receives every Action annotation', async () => {
  const dir = join(OUT, 'action-pipe');
  mkdirSync(dir, { recursive: true });
  const count = 3000;
  for (let i = 0; i < count; i++) writeFileSync(join(dir, `broken-${i}.gif`), 'broken');
  const child = spawn(process.execPath, [ACTION], {
    cwd: dir,
    env: { ...process.env, INPUT_PATHS: '*.gif', GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), GITHUB_OUTPUT: '' },
  });
  const closed = once(child, 'close');
  await once(child.stdout, 'readable');
  // Keep the pipe full while the Action finishes the rest of the batch.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  let log = '';
  for await (const chunk of child.stdout) log += chunk;
  assert.equal((await closed)[0], 2);
  assert.equal(readFileSync(join(dir, 'summary.md'), 'utf8').match(/NOT SCREENED/g)?.length, count);
  assert.equal(log.match(/::error file=/g)?.length, count);
});

test('a changed clip missing from the checkout counts as not screened', () => {
  const dir = join(OUT, 'action-missing-change');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'base');
  writeFileSync(join(dir, 'added.mp4'), 'media');
  git('add', 'added.mp4');
  git('commit', '-qm', 'add media');
  rmSync(join(dir, 'added.mp4'));
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', INPUT_PATHS: '' });
  assert.equal(r.code, 2, r.summary);
  assert.match(r.summary, /added\.mp4.*NOT SCREENED/);
});

test('a flashing GIF replacing a symlink is changed media', async () => {
  const dir = join(OUT, 'action-type-change');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  const path = join(dir, 'banner.gif');
  symlinkSync('old.gif', path);
  git('add', '.');
  git('commit', '-qm', 'link');
  rmSync(path);
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), path);
  git('add', '.');
  git('commit', '-qm', 'replace link with clip');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.summary);
  assert.match(r.stdout, /FAIL banner\.gif/);
});

test('a SARIF destination cannot replace screened media', async () => {
  const dir = join(OUT, 'action-report-collision');
  mkdirSync(dir, { recursive: true });
  const bytes = readFileSync(await writeClip('pass-full-2hz', '.gif'));
  const file = join(dir, 'banner.gif');
  writeFileSync(file, bytes);
  const r = runAction(dir, { INPUT_PATHS: 'banner.gif', INPUT_SARIF: file });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /overwrite/);
  assert.deepEqual(readFileSync(file), bytes);
});

test('a SARIF destination cannot replace a frame in a PNG folder', () => {
  const dir = join(OUT, 'action-frame-collision');
  mkdirSync(dir, { recursive: true });
  const frames = writePngFolder('pass-full-2hz');
  const frame = join(frames, 'frame0.png');
  const bytes = readFileSync(frame);
  const r = runAction(dir, { INPUT_PATHS: frames, INPUT_SARIF: frame });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /overwrite/);
  assert.deepEqual(readFileSync(frame), bytes);
});

test('a SARIF write error keeps the Action summary and verdict', () => {
  const dir = join(OUT, 'action-write-error');
  mkdirSync(dir, { recursive: true });
  writeWhiteFlashGif(join(dir, 'flash.gif'));
  const r = runAction(dir, { INPUT_PATHS: 'flash.gif', INPUT_DISPLAY: '200x200', INPUT_SARIF: '.' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /::error title=stillfield::/);
  assert.match(r.summary, /flash\.gif.*FAIL/);
  assert.match(r.output, /verdict=fail/);
  assert.doesNotMatch(r.output, /sarif=/);
});

test('SARIF identifies a literal backslash in a Unix filename', { skip: process.platform === 'win32' }, () => {
  const dir = join(OUT, 'action-backslash');
  mkdirSync(dir, { recursive: true });
  const file = 'flash\\one.gif';
  writeWhiteFlashGif(join(dir, file));
  const r = runAction(dir, { INPUT_PATHS: file, INPUT_DISPLAY: '200x200' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const sarif = JSON.parse(readFileSync(join(dir, 'stillfield.sarif'), 'utf8'));
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'flash%5Cone.gif');
});

test('a pull request head checkout screens media from earlier commits in the pull request', async () => {
  const root = join(OUT, 'action-pr-head-event');
  const repo = join(root, 'repo');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(join(repo, 'base.txt'), 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(repo, 'flash.gif'));
  git('add', '.');
  git('commit', '-qm', 'add flashing media');
  writeFileSync(join(repo, 'later.txt'), 'later');
  git('add', '.');
  git('commit', '-qm', 'later text');
  const head = git('rev-parse', 'HEAD');
  const event = join(root, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
  const r = runAction(repo, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'result.sarif') });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash\.gif/);
});

test('a pull request target base checkout screens the pull request head', async () => {
  const root = join(OUT, 'action-pr-target-event');
  const repo = join(root, 'repo');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(join(repo, 'base.txt'), 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, 'base-later.txt'), 'base later');
  git('add', '.');
  git('commit', '-qm', 'base later');
  const base = git('rev-parse', 'HEAD');
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(repo, 'flash.gif'));
  git('add', '.');
  git('commit', '-qm', 'pull request media');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  const event = join(root, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
  const r = runAction(repo, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'result.sarif') });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash\.gif/);
});

test('a pull request target checkout fetches a fork head from the event repository', async () => {
  const root = join(OUT, 'action-pr-target-fork-event');
  const baseRepo = join(root, 'base');
  const headRepo = join(root, 'head');
  const checkout = join(root, 'checkout');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(baseRepo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(baseRepo, 'init', '-q');
  git(baseRepo, 'config', 'user.email', 'test@example.invalid');
  git(baseRepo, 'config', 'user.name', 'test');
  writeFileSync(join(baseRepo, 'base.txt'), 'base');
  git(baseRepo, 'add', '.');
  git(baseRepo, 'commit', '-qm', 'base');
  const base = git(baseRepo, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', baseRepo, headRepo);
  git(headRepo, 'config', 'user.email', 'test@example.invalid');
  git(headRepo, 'config', 'user.name', 'test');
  git(headRepo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(headRepo, 'flash.gif'));
  git(headRepo, 'add', '.');
  git(headRepo, 'commit', '-qm', 'fork media');
  const head = git(headRepo, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', baseRepo, checkout);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', head], { cwd: checkout }).status, 0);
  const event = join(root, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: {
    base: { sha: base, repo: { clone_url: baseRepo } },
    head: { sha: head, repo: { clone_url: headRepo } },
  } }));
  const r = runAction(checkout, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'result.sarif') });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash\.gif/);
});

test('a summary write error still leaves the SARIF report available', () => {
  const dir = join(OUT, 'action-summary-error');
  mkdirSync(dir, { recursive: true });
  writeWhiteFlashGif(join(dir, 'flash.gif'));
  const r = runAction(dir, { INPUT_PATHS: 'flash.gif', INPUT_DISPLAY: '200x200', GITHUB_STEP_SUMMARY: '.' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.output, /verdict=fail/);
  assert.match(r.output, /sarif=stillfield.sarif/);
  const sarif = JSON.parse(readFileSync(join(dir, 'stillfield.sarif'), 'utf8'));
  assert.ok(sarif.runs[0].results.some((x: { level: string }) => x.level === 'error'));
});

function gitAt(cwd: string) {
  return (...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
}

/** A real fork, a moving base and a merge commit, with only text changed by the PR unless prMedia is true. */
async function makePrFixture(root: string, baseChange: 'edit' | 'delete' | 'none', prMedia: boolean) {
  const origin = join(root, 'origin');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(origin, { recursive: true });
  const git = gitAt(origin);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(origin, 'base.txt'), 'fork');
  copyFileSync(await writeClip('pass-full-2hz', '.gif'), join(origin, 'intro.gif'));
  copyFileSync(await writeClip('pass-full-2hz', '.gif'), join(origin, 'old.gif'));
  git('add', '.');
  git('commit', '-qm', 'fork');
  const fork = git('rev-parse', 'HEAD');

  // Not "head": where file names ignore case, git takes it for HEAD, and the merge below does nothing.
  git('checkout', '-q', '-b', 'topic');
  writeFileSync(join(origin, 'pr.txt'), 'pull request');
  if (prMedia) copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(origin, 'pr.gif'));
  git('add', '.');
  git('commit', '-qm', 'pull request');
  const head = git('rev-parse', 'HEAD');

  git('checkout', '-q', 'main');
  writeFileSync(join(origin, 'base-later.txt'), 'base moved');
  if (baseChange === 'edit') copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(origin, 'intro.gif'));
  if (baseChange === 'delete') rmSync(join(origin, 'old.gif'));
  git('add', '-A');
  git('commit', '-qm', 'base moved');
  const base = git('rev-parse', 'HEAD');
  git('merge', '--no-ff', 'topic', '-m', 'merge pull request');
  const merge = git('rev-parse', 'HEAD');
  return { origin, fork, base, head, merge };
}

function writePrEvent(root: string, base: string, head: string, repository?: string, name = 'event.json'): string {
  const event = join(root, name);
  const point = (sha: string) => repository ? { sha, repo: { clone_url: repository } } : { sha };
  writeFileSync(event, JSON.stringify({ pull_request: { base: point(base), head: point(head) } }));
  return event;
}

for (const change of ['edit', 'delete'] as const) {
  test(`pull request merge checkout ignores a base media ${change} after the fork`, async () => {
    const root = join(OUT, `action-pr-base-${change}`);
    const f = await makePrFixture(root, change, false);
    const event = writePrEvent(root, f.base, f.head);
    const r = runAction(f.origin, {
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'result.sarif'),
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /\.gif/);
  });
}

test('a merge checkout works without a fetch when the event base is not its first parent', async () => {
  const root = join(OUT, 'action-pr-stale-base');
  const f = await makePrFixture(root, 'none', true);
  const checkout = join(root, 'checkout');
  gitAt(root)('clone', '-q', '--depth', '2', `file://${f.origin}`, checkout);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', f.fork], { cwd: checkout }).status, 0, 'the stale base must be missing');
  gitAt(checkout)('remote', 'remove', 'origin');
  const event = writePrEvent(root, f.fork, f.head);
  const r = runAction(checkout, {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'result.sarif'),
  });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL pr\.gif/);
  assert.doesNotMatch(r.stdout, /could not be fetched|fetch-depth/);
});

test('a shallow head checkout uses the merge base or names fetch-depth 0', async () => {
  const root = join(OUT, 'action-pr-shallow-head');
  const f = await makePrFixture(root, 'edit', true);
  const clone = (name: string) => {
    const checkout = join(root, name);
    gitAt(root)('clone', '-q', '--depth', '1', '--branch', 'topic', `file://${f.origin}`, checkout);
    return checkout;
  };
  const checkout = clone('with-origin');
  assert.notEqual(spawnSync('git', ['cat-file', '-e', f.base], { cwd: checkout }).status, 0, 'the base tip must start missing');
  const event = writePrEvent(root, f.base, f.head, f.origin, 'with-origin.json');
  const r = runAction(checkout, {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(root, 'with-origin.sarif'),
  });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL pr\.gif/);
  assert.doesNotMatch(r.stdout, /intro\.gif/);

  const cut = clone('without-origin');
  gitAt(cut)('remote', 'remove', 'origin');
  const missingEvent = writePrEvent(root, f.base, f.head, undefined, 'without-origin.json');
  const missing = runAction(cut, {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: missingEvent, INPUT_PATHS: '', INPUT_SARIF: join(root, 'without-origin.sarif'),
  });
  assert.equal(missing.code, 2, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /fetch-depth: 0/);
});

test('the SARIF file can go into a folder that does not exist yet', async () => {
  const dir = join(OUT, 'action-sarif-folder');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(await writeClip('pass-slow-fade', '.gif'), join(dir, 'slow.gif'));
  const r = runAction(dir, { INPUT_PATHS: 'slow.gif', INPUT_SARIF: 'reports/flashing/out.sarif' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.output, /sarif=reports\/flashing\/out\.sarif/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'reports', 'flashing', 'out.sarif'), 'utf8')).version, '2.1.0');
});

test('media that Git LFS did not download is named as such and not screened', () => {
  const dir = join(OUT, 'action-lfs');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'frames'), { recursive: true });
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 12345\n`;
  writeFileSync(join(dir, 'frames', '1.png'), pointer);
  const names = ['clip.mp4', 'a.gif', 'b.gif', 'page.html', 'single.png']; // two GIFs are screened in threads
  for (const name of names) writeFileSync(join(dir, name), pointer);
  const paths = [...names, 'frames'];
  const r = runAction(dir, { INPUT_PATHS: paths.join('\n') });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  for (const path of paths) {
    assert.match(r.stdout, new RegExp(`::error file=${path.replace('.', '\\.')},[^\\n]*Git LFS pointer[^\\n]*lfs: true`));
    assert.match(r.summary, new RegExp(`${path.replace('.', '\\.')}.*NOT SCREENED`));
  }
});

test('media in Git LFS is explained when the checkout does not have the commit of the pull request', () => {
  const dir = join(OUT, 'action-lfs-commit');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'clip.mp4'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 12345\n`);
  git('add', 'clip.mp4');
  git('commit', '-qm', 'clip');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  const event = join(dir, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /::error file=clip\.mp4,[^\n]*is in Git LFS[^\n]*fetch-depth: 2[^\n]*pull_request_target/);
});


test('changed files mode screens real LFS media and names a pointer-only file', async () => {
  const dir = join(OUT, 'action-lfs');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g('init', '-q');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'test');
  g('commit', '-q', '--allow-empty', '-m', 'base');
  const baseSha = g('rev-parse', 'HEAD');
  const real = Buffer.from(makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, [255, 0, 0, 255]), delayNum: 500 },
    { width: 8, height: 8, data: solid(8, 8, [127, 127, 127, 255]), delayNum: 500 },
  ]));
  const pointer = Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(real).digest('hex')}\nsize ${real.length}\n`);
  writeFileSync(join(dir, 'flash.png'), pointer);
  g('add', 'flash.png');
  g('commit', '-qm', 'media');
  const headSha = g('rev-parse', 'HEAD');
  const event = join(dir, 'payload.json');
  writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: baseSha }, head: { sha: headSha } } }));

  // Git holds the pointer but LFS smudge has put the real file in the checkout. It must be screened.
  writeFileSync(join(dir, 'flash.png'), real);
  const realRun = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(realRun.code, 0, realRun.stdout + realRun.stderr);
  assert.match(realRun.stdout, /PASS flash\.png/);

  // Without the real bytes the file is not skipped silently: screening names the missing LFS download.
  writeFileSync(join(dir, 'flash.png'), pointer);
  const pointerRun = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(pointerRun.code, 0, pointerRun.stdout + pointerRun.stderr);
  assert.match(pointerRun.stdout, /::warning file=flash\.png,title=stillfield could not screen::only a Git LFS pointer, so it is not known whether it is animated/);
  assert.doesNotMatch(pointerRun.stdout, /::error file=flash\.png/);
  assert.match(pointerRun.summary, /flash\.png.*NOT SCREENED, only a Git LFS pointer, so it is not known whether it is animated/);
  assert.match(pointerRun.summary, /lfs: true/);
  assert.match(pointerRun.summary, /fetch-depth: 2/);
  assert.match(pointerRun.output, /verdict=none/);
});


function writeLfsPointer(real: Uint8Array): Buffer {
  return Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(real).digest('hex')}\nsize ${real.length}\n`);
}

function initOneCommitRepo(dir: string): (...args: string[]) => string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const git = gitAt(dir);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  return git;
}

function commitPointerPng(dir: string, git: (...args: string[]) => string, real: Uint8Array, name = 'icon.png'): { base: string; head: string } {
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, name), writeLfsPointer(real));
  git('add', name);
  git('commit', '-qm', 'picture');
  return { base, head: git('rev-parse', 'HEAD') };
}

function staticPngBytes(): Buffer {
  const png = new PNG({ width: 8, height: 8 });
  return Buffer.from(PNG.sync.write(png));
}

test('a changed pointer-only PNG in a push is warned about, not an error', () => {
  const dir = join(OUT, 'action-lfs-png-push');
  const git = initOneCommitRepo(dir);
  commitPointerPng(dir, git, staticPngBytes());
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '', INPUT_SARIF: join(dir, 'out.sarif') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning file=icon\.png,title=stillfield could not screen::only a Git LFS pointer, so it is not known whether it is animated/);
  assert.doesNotMatch(r.stdout, /::error file=icon\.png/);
  assert.match(r.summary, /icon\.png.*NOT SCREENED, only a Git LFS pointer, so it is not known whether it is animated/);
  assert.match(r.summary, /lfs: true/);
  assert.match(r.summary, /fetch-depth: 2/);
  assert.match(r.output, /verdict=none/);
  const sarif = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
  assert.ok(sarif.runs[0].results.some((x: { ruleId: string; level: string }) => x.ruleId === 'not-screened' && x.level === 'warning'));
});

test('a changed pointer-only PNG is warned about when the checkout lacks the pull request head', () => {
  const dir = join(OUT, 'action-lfs-png-head');
  const git = initOneCommitRepo(dir);
  const { base, head } = commitPointerPng(dir, git, staticPngBytes());
  git('checkout', '-q', base);
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(dir, 'out.sarif') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning file=icon\.png,title=stillfield could not screen::only a Git LFS pointer, so it is not known whether it is animated/);
  assert.doesNotMatch(r.stdout, /::error file=icon\.png/);
  assert.match(r.summary, /icon\.png.*NOT SCREENED, only a Git LFS pointer, so it is not known whether it is animated/);
  assert.match(r.summary, /lfs: true/);
  assert.match(r.summary, /fetch-depth: 2/);
  assert.match(r.output, /verdict=none/);
  const sarif = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
  assert.ok(sarif.runs[0].results.some((x: { ruleId: string; level: string }) => x.ruleId === 'not-screened' && x.level === 'warning'));
});

test('a changed pointer-only GIF remains an error', () => {
  const dir = join(OUT, 'action-lfs-gif-push');
  const git = initOneCommitRepo(dir);
  writeFileSync(join(dir, 'clip.gif'), writeLfsPointer(Buffer.from('not the real gif')));
  git('add', 'clip.gif');
  git('commit', '-qm', 'gif');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /::error file=clip\.gif,[^\n]*Git LFS pointer/);
  assert.doesNotMatch(r.stdout, /::warning file=clip\.gif/);
});

test('real flashing APNG bytes checked out through Git LFS still fail the job', () => {
  const dir = join(OUT, 'action-lfs-real-flashing-apng');
  const git = initOneCommitRepo(dir);
  const real = Buffer.from(makeApngRgba(200, 200, Array.from({ length: 8 }, (_, i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]),
    delayNum: 100,
  }))));
  const { base, head } = commitPointerPng(dir, git, real, 'flash.png');
  writeFileSync(join(dir, 'flash.png'), real);
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash\.png/);
  assert.doesNotMatch(r.stdout, /NOT SCREENED|could not screen/);
  assert.match(r.output, /verdict=fail/);
});

test('a changed dangling PNG symlink is left out as before', () => {
  const dir = join(OUT, 'action-dangling-png-link');
  const git = initOneCommitRepo(dir);
  symlinkSync('missing-target.png', join(dir, 'link.png'));
  git('add', 'link.png');
  git('commit', '-qm', 'link');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.summary, /link\.png/);
  assert.match(r.output, /verdict=none/);
});


test('a changed PNG symlink is followed inside a missing pull request head', () => {
  const dir = join(OUT, 'action-commit-png-link');
  const git = initOneCommitRepo(dir);
  mkdirSync(join(dir, 'stored'), { recursive: true });
  writeFileSync(join(dir, 'stored', 'loop.png'), flashingApngBytes());
  git('add', 'stored/loop.png');
  git('commit', '-qm', 'target');
  const base = git('rev-parse', 'HEAD');
  symlinkSync('stored/loop.png', join(dir, 'poster.png'));
  git('add', 'poster.png');
  git('commit', '-qm', 'link');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL poster\.png/);
  assert.doesNotMatch(r.stdout, /NOT SCREENED|No changed media files/);
  assert.match(r.output, /verdict=fail/);
});

test('a PNG link through a linked folder resolves path parts in order', () => {
  const dir = join(OUT, 'action-commit-linked-folder-png');
  const git = initOneCommitRepo(dir);
  mkdirSync(join(dir, 'releases', 'v2'), { recursive: true });
  writeFileSync(join(dir, 'releases', 'v2', 'keep.txt'), 'keep');
  writeFileSync(join(dir, 'trailer.png'), staticPngBytes());
  writeFileSync(join(dir, 'releases', 'trailer.png'), flashingApngBytes());
  symlinkSync('releases/v2', join(dir, 'current'));
  git('add', '.');
  git('commit', '-qm', 'release layout');
  const base = git('rev-parse', 'HEAD');
  symlinkSync('current/../trailer.png', join(dir, 'poster.png'));
  symlinkSync('releases/v2/..', join(dir, 'folder.png'));
  git('add', 'poster.png', 'folder.png');
  git('commit', '-qm', 'poster link');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  const event = writePrEvent(dir, base, head);

  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL poster\.png/);
  assert.match(r.stdout, /::warning file=folder\.png,title=stillfield could not screen::[^\n]*symbolic link/);
  assert.doesNotMatch(r.stdout, /PASS poster\.png|No changed media files/);
  assert.match(r.output, /verdict=fail/);

  const reversed = 'png mp4 mov m4v webm mkv avi gif apng';
  const strict = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_EXTENSIONS: reversed });
  // With a list set by hand a file that could not be screened is an error, which outranks the failure.
  assert.equal(strict.code, 2, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /FAIL poster\.png/);
  assert.match(strict.stdout, /::error file=folder\.png,[^\n]*symbolic link/);
  assert.doesNotMatch(strict.stdout, /PASS poster\.png/);
});

test('a changed PNG symlink missing from the Git objects is named as not screened', () => {
  const dir = join(OUT, 'action-commit-dangling-png-link');
  const c = changedFileCase(dir, 'poster.png', (path) => symlinkSync('missing-target.png', path));
  c.git('checkout', '-q', c.base);
  const event = writePrEvent(dir, c.base, c.head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning file=poster\.png,title=stillfield could not screen::[^\n]*symbolic link/);
  assert.match(r.summary, /poster\.png.*NOT SCREENED,[^\n]*symbolic link/);
  assert.match(r.output, /verdict=none/);

  const strict = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_EXTENSIONS: 'gif png' });
  assert.equal(strict.code, 2, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /::error file=poster\.png,[^\n]*symbolic link/);
});


function calmApngBytes(): Buffer {
  return Buffer.from(makeApngRgba(8, 8, [
    { width: 8, height: 8, data: solid(8, 8, [100, 100, 100, 255]), delayNum: 500 },
    { width: 8, height: 8, data: solid(8, 8, [105, 105, 105, 255]), delayNum: 500 },
  ]));
}

function flashingApngBytes(): Buffer {
  return Buffer.from(makeApngRgba(200, 200, Array.from({ length: 8 }, (_, i) => ({
    width: 200,
    height: 200,
    data: solid(200, 200, i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]),
    delayNum: 100,
  }))));
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

/** A valid static PNG just over the old 64 MiB sniffing limit, kept small in git because it is all zero bytes. */
function largeStaticPngBytes(): Buffer {
  const width = 4097;
  const height = 4096;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  const compressed = deflateSync(raw, { level: 0 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function changedFileCase(dir: string, name: string, write: (path: string) => void): { git: (...args: string[]) => string; base: string; head: string } {
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  write(join(dir, name));
  git('add', name);
  git('commit', '-qm', 'change');
  return { git, base, head: git('rev-parse', 'HEAD') };
}

const changedEventNames = ['push', 'pull_request', 'pull_request_target'] as const;

function runChangedEvent(
  dir: string,
  git: (...args: string[]) => string,
  base: string,
  head: string,
  eventName: (typeof changedEventNames)[number],
  extraEnv: Record<string, string> = {},
) {
  if (eventName === 'pull_request_target') git('checkout', '-q', base);
  const eventPath = eventName.startsWith('pull_request') ? writePrEvent(dir, base, head) : '';
  return runAction(dir, { GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, INPUT_PATHS: '', ...extraEnv });
}

for (const eventName of changedEventNames) {
  test(`a changed pointer-only APNG file is a warning, not an error (${eventName})`, () => {
    const dir = join(OUT, `action-lfs-apng-${eventName}`);
    const c = changedFileCase(dir, 'calm.apng', (path) => writeFileSync(path, writeLfsPointer(calmApngBytes())));
    const r = runChangedEvent(dir, c.git, c.base, c.head, eventName, { INPUT_SARIF: join(dir, 'out.sarif') });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::warning file=calm\.apng,title=stillfield could not screen::only a Git LFS pointer, so it is not known whether it is animated/);
    assert.doesNotMatch(r.stdout, /::error file=calm\.apng/);
    assert.match(r.summary, /calm\.apng.*NOT SCREENED, only a Git LFS pointer, so it is not known whether it is animated/);
    assert.match(r.output, /verdict=none/);
    const sarif = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
    assert.ok(sarif.runs[0].results.some((x: { ruleId: string; level: string }) => x.ruleId === 'not-screened' && x.level === 'warning'));
  });

  test(`a changed dangling APNG symlink is never silent (${eventName})`, () => {
    const dir = join(OUT, `action-dangling-apng-${eventName}`);
    const c = changedFileCase(dir, 'link.apng', (path) => symlinkSync('missing-target.apng', path));
    const r = runChangedEvent(dir, c.git, c.base, c.head, eventName);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    if (eventName === 'pull_request_target') {
      assert.match(r.stdout, /::warning file=link\.apng,title=stillfield could not screen::[^\n]*symbolic link/);
      assert.match(r.summary, /link\.apng.*NOT SCREENED,[^\n]*symbolic link/);
    } else {
      assert.doesNotMatch(r.stdout + r.summary, /link\.apng/);
    }
    assert.match(r.output, /verdict=none/);
  });
}

function assertManualPngRow(caseName: string, r: ReturnType<typeof runAction>): void {
  if (caseName === 'static') {
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PASS static\.png/);
    assert.match(r.output, /verdict=pass/);
  } else if (caseName === 'flashing') {
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /FAIL flashing\.png/);
    assert.match(r.output, /verdict=fail/);
  } else {
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /::error file=/);
  }
}

const manualPngCases: Array<[string, string, (path: string) => void]> = [
  ['pointer', 'pointer.png', (path) => writeFileSync(path, writeLfsPointer(flashingApngBytes()))],
  ['cut', 'cut.png', (path) => writeFileSync(path, staticPngBytes().subarray(0, 60))],
  ['dangling', 'dangling.png', (path) => symlinkSync('missing-target.png', path)],
  ['static', 'static.png', (path) => writeFileSync(path, staticPngBytes())],
  ['flashing', 'flashing.png', (path) => writeFileSync(path, flashingApngBytes())],
];

for (const eventName of changedEventNames) {
  for (const [caseName, fileName, write] of manualPngCases) {
    test(`a hand-set extension list with png stays strict: ${caseName} (${eventName})`, () => {
      const dir = join(OUT, `action-manual-${caseName}-${eventName}`);
      const c = changedFileCase(dir, fileName, write);
      const r = runChangedEvent(dir, c.git, c.base, c.head, eventName, { INPUT_EXTENSIONS: 'gif png' });
      assertManualPngRow(caseName, r);
    });
  }
}

function writeCalmGif(path: string): void {
  const bytes = new Uint8Array(1024);
  const writer = new omggif.GifWriter(bytes, 1, 1, { loop: 0, palette: [0, 0] });
  writer.addFrame(0, 0, 1, 1, [0], { delay: 50 });
  writer.addFrame(0, 0, 1, 1, [0], { delay: 50 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

function writeFlashingGif(path: string): void {
  const bytes = new Uint8Array(1 << 20);
  const writer = new omggif.GifWriter(bytes, 200, 200, { loop: 0, palette: [0, 0xffffff] });
  writer.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(0), { delay: 10 });
  writer.addFrame(0, 0, 200, 200, new Array(200 * 200).fill(1), { delay: 10 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

function encodeMovingContainer(kind: 'webm' | 'avi', out: string): void {
  const codec = kind === 'webm'
    ? ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '80k']
    : ['-c:v', 'mpeg4', '-q:v', '5'];
  const real = `${out}.${kind}`;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=5:d=1', '-frames:v', '5', ...codec, real], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  copyFileSync(real, out);
  rmSync(real);
}

function writeStaticWebp(path: string): void {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=8x8', '-frames:v', '1', '-c:v', 'libwebp', path], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

function writeSingleFrameGif(path: string): void {
  const bytes = new Uint8Array(1 << 16);
  const writer = new omggif.GifWriter(bytes, 32, 32, { palette: [0, 0xffffff] });
  writer.addFrame(0, 0, 32, 32, new Array(32 * 32).fill(0), { delay: 20 });
  writeFileSync(path, bytes.slice(0, writer.end()));
}

function writeLoopingGifNames(dir: string): void {
  const first = join(dir, 'pulse.gif');
  writeFlashingGif(first);
  const bytes = readFileSync(first);
  for (const ext of ['png', 'apng', 'webp']) writeFileSync(join(dir, `pulse.${ext}`), bytes);
}

function assertLoopingGifNamesFail(r: ReturnType<typeof runAction>): void {
  assert.equal(r.code, 1, r.stdout + r.stderr);
  for (const ext of ['gif', 'png', 'apng', 'webp']) assert.match(r.stdout, new RegExp(`FAIL pulse\\.${ext}`));
}

test('a colon in a root file name stays a local file in checked-out and Git scans', async () => {
  const dir = join(OUT, 'action-colon-root');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  const clip = await writeClip('pass-small-4hz', '.mp4');
  copyFileSync(clip, join(dir, 'v1:a.mp4'));
  copyFileSync(clip, join(dir, 'v1:a.png'));
  git('add', '.');
  git('commit', '-qm', 'media');
  const head = git('rev-parse', 'HEAD');
  for (const eventName of ['pull_request', 'pull_request_target'] as const) {
    const r = runChangedEvent(dir, git, base, head, eventName);
    assert.equal(r.code, 0, `${eventName}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /PASS v1:a\.mp4/, eventName);
    assert.match(r.stdout, /PASS v1:a\.png/, eventName);
  }
});

test('a looping GIF has the same answer under picture and WebP names in a checked-out Action scan', () => {
  const dir = join(OUT, 'action-webp-gif-checked-out');
  const git = initOneCommitRepo(dir);
  writeLoopingGifNames(dir);
  git('add', '.');
  git('commit', '-qm', 'pictures');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assertLoopingGifNamesFail(r);
});

test('a looping GIF has the same answer under picture and WebP names from a missing pull request head', () => {
  const dir = join(OUT, 'action-webp-gif-missing-head');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  writeLoopingGifNames(dir);
  git('add', '.');
  git('commit', '-qm', 'pictures');
  const head = git('rev-parse', 'HEAD');
  const r = runChangedEvent(dir, git, base, head, 'pull_request_target');
  assertLoopingGifNamesFail(r);
});

test('changed GIF and video bytes under image names are screened by content', async () => {
  const dir = join(OUT, 'action-moving-bytes-image-names');
  const git = initOneCommitRepo(dir);
  writeFlashingGif(join(dir, 'gif-as.png'));
  copyFileSync(await writeClip('pass-small-4hz', '.mp4'), join(dir, 'mp4-as.png'));
  encodeMovingContainer('webm', join(dir, 'webm-as.apng'));
  encodeMovingContainer('avi', join(dir, 'avi-as.png'));
  writeFileSync(join(dir, 'avif-as.webp'), animatedAvifBytes());
  writeFileSync(join(dir, 'heic-sequence-as.png'), heicSequenceBytes());
  writeFileSync(join(dir, 'still.png'), staticPngBytes());
  git('add', '.');
  git('commit', '-qm', 'media');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL gif-as\.png/);
  assert.match(r.stdout, /PASS mp4-as\.png/);
  assert.match(r.stdout, /PASS webm-as\.apng/);
  assert.match(r.stdout, /PASS avi-as\.png/);
  assert.match(r.stdout, /PASS avif-as\.webp/);
  assert.match(r.stdout, /PASS heic-sequence-as\.png/);
  assert.doesNotMatch(r.stdout, /still\.png/);
  assert.doesNotMatch(r.summary, /No changed media files/);
});

test('a video named as a picture is screened from a missing pull request head', async () => {
  const dir = join(OUT, 'action-moving-bytes-head');
  const source = await writeClip('pass-small-4hz', '.mp4');
  const c = changedFileCase(dir, 'video-as.png', (path) => copyFileSync(source, path));
  const r = runChangedEvent(dir, c.git, c.base, c.head, 'pull_request_target');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS video-as\.png/);
  assert.doesNotMatch(r.summary, /No changed media files/);
});


test('a sound-only video container named as a picture is silent from a missing pull request head', () => {
  const dir = join(OUT, 'action-sound-only-head');
  const c = changedFileCase(dir, 'sound-as.png', (path) => writeSoundOnlyContainer('mp4', path));
  const r = runChangedEvent(dir, c.git, c.base, c.head, 'pull_request_target');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.summary, /sound-as\.png/);
  assert.match(r.summary, /No changed media files/);
  assert.match(r.output, /verdict=none/);
});

test('still pictures and sound-only containers under image names stay silent in the default scan', () => {
  const dir = join(OUT, 'action-still-container-image-names');
  const git = initOneCommitRepo(dir);
  writeFileSync(join(dir, 'still-avif-as.png'), stillAvifBytes());
  writeFileSync(join(dir, 'still-heic-as.webp'), stillHeicBytes());
  writeFileSync(join(dir, 'tiled-heic-as.png'), tiledHeicBytes());
  writeSingleFrameGif(join(dir, 'one-picture-as.png'));
  copyFileSync(join(dir, 'one-picture-as.png'), join(dir, 'one-picture-as.webp'));
  writeSoundOnlyContainer('webm', join(dir, 'sound-webm-as.png'));
  writeSoundOnlyContainer('mka', join(dir, 'sound-mka-as.png'));
  writeSoundOnlyContainer('m4a', join(dir, 'sound-m4a-as.webp'));
  writeSoundOnlyContainer('mp4', join(dir, 'sound-mp4-as.png'));
  writeSoundOnlyContainer('mov', join(dir, 'sound-mov-as.webp'));
  writeSoundOnlyContainer('avi', join(dir, 'sound-avi-as.png'));
  const missingEnd = readFileSync(join(dir, 'one-picture-as.png')).subarray(0, -1);
  writeFileSync(join(dir, 'one-picture-no-end-as.png'), missingEnd);
  git('add', '.');
  git('commit', '-qm', 'still containers');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.summary, /still-avif-as|still-heic-as|tiled-heic-as|one-picture-as|one-picture-no-end-as|sound-webm-as|sound-mka-as|sound-m4a-as|sound-mp4-as|sound-mov-as|sound-avi-as/);
  assert.match(r.summary, /No changed media files/);
  assert.match(r.output, /verdict=none/);
});

test('ordinary still pictures stay silent in the default scan', () => {
  const dir = join(OUT, 'action-ordinary-still-pictures');
  const git = initOneCommitRepo(dir);
  const png = staticPngBytes();
  const webp = join(OUT, 'ordinary-still.webp');
  writeStaticWebp(webp);
  writeFileSync(join(dir, 'ordinary.png'), png);
  copyFileSync(webp, join(dir, 'ordinary.webp'));
  git('add', '.');
  git('commit', '-qm', 'pictures');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /ordinary\.png|ordinary\.webp/);
  assert.match(r.summary, /No changed media files/);
  assert.match(r.output, /verdict=none/);
});

test('two hundred missing-head pictures share one git object reader', () => {
  const dir = join(OUT, 'action-missing-head-git-count');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(dir, 'media', 'pics'), { recursive: true });
  const png = staticPngBytes();
  for (let i = 0; i < 200; i++) writeFileSync(join(dir, 'media', 'pics', `p${i}.png`), png);
  git('add', 'media');
  git('commit', '-qm', 'pictures');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  const event = writePrEvent(dir, base, head);
  const trace = join(dir, 'git.trace');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', GIT_TRACE: trace });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const starts = (readFileSync(trace, 'utf8').match(/trace: built-in: git /g) ?? []).length;
  assert.ok(starts > 0, 'GIT_TRACE did not count the git starts');
  assert.ok(starts <= 30, `${starts} git processes started for 200 pictures`);
});

/** A valid static PNG over 100 MiB, padded in an ancillary chunk and compressible in git. */
function hugeStaticPngBytes(): Buffer {
  const small = staticPngBytes();
  const filler = pngChunk('zzZZ', Buffer.alloc(100 * 1024 * 1024));
  return Buffer.concat([small.subarray(0, small.length - 12), filler, small.subarray(small.length - 12)]);
}

test('missing head git objects keep their special entry behavior', () => {
  const dir = join(OUT, 'action-commit-object-table');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(dir, 'target'), { recursive: true });
  writeFileSync(join(dir, 'target', 'real.png'), flashingApngBytes());
  symlinkSync('target/real.png', join(dir, 'linked.png'));
  symlinkSync('missing-target.png', join(dir, 'dangling.png'));
  writeFileSync(join(dir, 'pointer.png'), writeLfsPointer(staticPngBytes()));
  writeFileSync(join(dir, 'space name.png'), staticPngBytes());
  if (process.platform !== 'win32') writeFileSync(join(dir, 'quote"name.png'), staticPngBytes());
  writeFileSync(join(dir, 'bild-åäö.png'), staticPngBytes());
  writeFileSync(join(dir, 'huge.png'), hugeStaticPngBytes());
  writeFileSync(join(dir, 'missing.png'), Buffer.from('unique missing blob bytes'));
  const names = ['target/real.png', 'linked.png', 'dangling.png', 'pointer.png', 'space name.png', 'bild-åäö.png', 'huge.png', 'missing.png'];
  if (process.platform !== 'win32') names.push('quote"name.png');
  if (process.platform !== 'win32') {
    writeFileSync(join(dir, 'line\nbreak.png'), staticPngBytes());
    names.push('line\nbreak.png');
  }
  git('add', ...names);
  git('update-index', '--add', '--cacheinfo', `160000,${base},submodule.png`);
  git('commit', '-qm', 'special entries');
  const head = git('rev-parse', 'HEAD');
  const missingObject = git('rev-parse', `${head}:missing.png`);
  rmSync(join(dir, '.git', 'objects', missingObject.slice(0, 2), missingObject.slice(2)), { force: true });
  git('checkout', '-q', base);
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '', INPUT_SARIF: join(dir, 'out.sarif') });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL linked\.png/);
  assert.match(r.stdout, /::warning file=dangling\.png,title=stillfield could not screen::[^\n]*symbolic link/);
  assert.match(r.stdout, /::warning file=pointer\.png,title=stillfield could not screen::only a Git LFS pointer/);
  assert.match(r.stdout, /missing\.png.*could not read missing\.png from/);
  assert.match(r.stdout, /submodule\.png.*could not read submodule\.png from/);
  const silentNames = ['space name.png', 'bild-åäö.png', 'huge.png', ...(process.platform === 'win32' ? [] : ['quote"name.png', 'line\nbreak.png'])];
  for (const name of silentNames) assert.ok(!r.stdout.includes(name) && !r.summary.includes(name), `${name} was not silent`);

  const wrongEvent = writePrEvent(dir, base, '0'.repeat(40), undefined, 'wrong-event.json');
  const wrong = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: wrongEvent, INPUT_PATHS: '' });
  assert.equal(wrong.code, 2, wrong.stdout + wrong.stderr);
  assert.match(wrong.stdout, /not in the checkout and could not be fetched/);
});


function gitInput(cwd: string, args: string[], input: Buffer): string {
  const r = spawnSync('git', args, { cwd, input });
  assert.equal(r.status, 0, r.stderr.toString());
  return r.stdout.toString().trim();
}

function hashBlob(cwd: string, bytes: Buffer): string {
  return gitInput(cwd, ['hash-object', '-w', '--stdin'], bytes);
}

function writeBlobTree(cwd: string, entries: Array<{ oid: string; name: Buffer }>): string {
  const input = Buffer.concat(entries.map((entry) => Buffer.concat([
    Buffer.from(`100644 blob ${entry.oid}\t`, 'utf8'),
    entry.name,
    Buffer.from([0]),
  ])));
  return gitInput(cwd, ['mktree', '-z'], input);
}

function commitBlobTree(git: (...args: string[]) => string, base: string, entries: Array<{ oid: string; name: Buffer }>, message: string): string {
  const cwd = git('rev-parse', '--show-toplevel');
  const tree = writeBlobTree(cwd, entries);
  return git('commit-tree', tree, '-p', base, '-m', message);
}

test('missing head names that are not valid UTF-8 cannot share another file\'s bytes', () => {
  const dir = join(OUT, 'action-commit-invalid-utf8-names');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  const flashing = hashBlob(dir, flashingApngBytes());
  const still = hashBlob(dir, staticPngBytes());
  const head = commitBlobTree(git, base, [
    { oid: flashing, name: Buffer.concat([Buffer.from('a'), Buffer.from([0xe8]), Buffer.from('.png')]) },
    { oid: still, name: Buffer.concat([Buffer.from('a'), Buffer.from([0xe9]), Buffer.from('.png')]) },
  ], 'names outside UTF-8');
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const missing = r.stdout.split('could not read a�.png').length - 1;
  assert.equal(missing, 2, r.stdout);
  assert.doesNotMatch(r.stdout, /PASS a/);
});

test('a duplicate missing-head tree entry keeps the first entry', () => {
  const dir = join(OUT, 'action-commit-duplicate-entry');
  const git = initOneCommitRepo(dir);
  const base = git('rev-parse', 'HEAD');
  const flashing = hashBlob(dir, flashingApngBytes());
  const still = hashBlob(dir, staticPngBytes());
  const head = commitBlobTree(git, base, [
    { oid: flashing, name: Buffer.from('dup.png') },
    { oid: still, name: Buffer.from('dup.png') },
  ], 'duplicate entry');
  const event = writePrEvent(dir, base, head);
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL dup\.png/);
});

test('a missing-head blob reader starts again after a partial clone fetch fails', () => {
  const root = join(OUT, 'action-commit-partial-clone-restart');
  rmSync(root, { recursive: true, force: true });
  const origin = join(root, 'origin');
  const gitOrigin = initOneCommitRepo(origin);
  const base = gitOrigin('rev-parse', 'HEAD');
  gitOrigin('config', 'uploadpack.allowFilter', 'true');
  const missingOne = staticPngBytes();
  const localFlash = flashingApngBytes();
  const missingTwo = staticPngBytes();
  const localPass = calmApngBytes();
  const files: Array<[string, Buffer]> = [
    ['a-missing.png', missingOne],
    ['b-local-flash.png', localFlash],
    ['c-missing.png', missingTwo],
    ['d-local-pass.png', localPass],
  ];
  for (const [name, bytes] of files) writeFileSync(join(origin, name), bytes);
  gitOrigin('add', ...files.map(([name]) => name));
  gitOrigin('commit', '-qm', 'pictures');
  const head = gitOrigin('rev-parse', 'HEAD');
  const missingOneOid = gitOrigin('rev-parse', `${head}:a-missing.png`);
  const missingTwoOid = gitOrigin('rev-parse', `${head}:c-missing.png`);

  const clone = join(root, 'clone');
  gitAt(root)('clone', '-q', '--filter=blob:none', '--no-checkout', `file://${origin}`, clone);
  const git = gitAt(clone);
  git('checkout', '-q', base);
  const localFlashOid = hashBlob(clone, localFlash);
  const localPassOid = hashBlob(clone, localPass);
  rmSync(origin, { recursive: true, force: true });
  assert.equal(spawnSync('git', ['cat-file', '-e', localFlashOid], { cwd: clone }).status, 0);
  assert.equal(spawnSync('git', ['cat-file', '-e', localPassOid], { cwd: clone }).status, 0);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', missingOneOid], { cwd: clone }).status, 0);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', missingTwoOid], { cwd: clone }).status, 0);

  const event = writePrEvent(clone, base, head);
  const r = runAction(clone, { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, INPUT_PATHS: '' });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /could not read a-missing\.png/);
  assert.match(r.stdout, /FAIL b-local-flash\.png/);
  assert.match(r.stdout, /could not read c-missing\.png/);
  assert.match(r.stdout, /PASS d-local-pass\.png/);
  assert.ok(r.stdout.indexOf('could not read a-missing.png') < r.stdout.indexOf('FAIL b-local-flash.png'), r.stdout);
});

test('an empty extensions input means the default list', () => {
  const dir = join(OUT, 'action-empty-extensions');
  const git = initOneCommitRepo(dir);
  writeFlashingGif(join(dir, 'flash.gif'));
  git('add', 'flash.gif');
  git('commit', '-qm', 'gif');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '', INPUT_EXTENSIONS: '' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL flash\.gif/);
});

test('the default extensions written by hand in another order stay strict', () => {
  const dir = join(OUT, 'action-reordered-extensions');
  const c = changedFileCase(dir, 'static.png', (path) => writeFileSync(path, staticPngBytes()));
  const extensions = 'png mp4 mov m4v webm mkv avi gif apng';
  const r = runChangedEvent(dir, c.git, c.base, c.head, 'push', { INPUT_EXTENSIONS: extensions });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS static\.png/);
  assert.match(r.output, /verdict=pass/);
});

test('a large static PNG on a missing pull request head is read enough to be skipped', () => {
  const dir = join(OUT, 'action-large-static-png-head');
  const c = changedFileCase(dir, 'large.png', (path) => writeFileSync(path, largeStaticPngBytes()));
  const r = runChangedEvent(dir, c.git, c.base, c.head, 'pull_request_target');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.summary, /large\.png/);
  assert.match(r.output, /verdict=none/);
});

test('a changed PNG missing from a sparse checkout is warned about', () => {
  const dir = join(OUT, 'action-sparse-missing-png');
  const c = changedFileCase(dir, 'hole.png', (path) => writeFileSync(path, flashingApngBytes()));
  rmSync(join(dir, 'hole.png'));
  const r = runChangedEvent(dir, c.git, c.base, c.head, 'push');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning file=hole\.png,title=stillfield could not screen::not present in the checkout, so it is not known whether it is animated/);
  assert.match(r.summary, /hole\.png.*NOT SCREENED, not present in the checkout, so it is not known whether it is animated/);
  assert.match(r.output, /verdict=none/);
});

test('the summary counts files that were not screened beside a pass', () => {
  const dir = join(OUT, 'action-not-screened-count');
  const git = initOneCommitRepo(dir);
  writeCalmGif(join(dir, 'ok.gif'));
  writeFileSync(join(dir, 'icon.png'), writeLfsPointer(staticPngBytes()));
  git('add', 'ok.gif', 'icon.png');
  git('commit', '-qm', 'media');
  const r = runAction(dir, { GITHUB_EVENT_NAME: 'push', INPUT_PATHS: '' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.output, /verdict=pass/);
  assert.match(r.summary, /Screened 1 file against WCAG 2\.2 SC 2\.3\.1 \(area rule `wcag`\)\. 1 file was not screened\./);
});
