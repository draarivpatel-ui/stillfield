// Animated WebP refusal: structure, command line accounting, ffprobe's animated demuxer and the Action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANIMATED_WEBP_NOT_CHECKED, UNCERTAIN_WEBP_NOT_CHECKED, webpAnimationState } from '../src/core/index.ts';
import { probe } from '../src/node/ffmpeg.ts';
import { OUT, runCli } from './helpers.ts';
import {
  ANIMATED_WEBP,
  STILL_WEBP,
  STILL_WEBP_ODD_PADDING,
  WEBP_ANIM_WITHOUT_FLAG,
  WEBP_ANIM_WITHOUT_VP8X,
  WEBP_CUT,
  WEBP_FLAG_WITHOUT_ANIM,
} from './webp-media.ts';

function writeInput(name: string, bytes: Buffer): string {
  const file = join(OUT, name);
  writeFileSync(file, bytes);
  return file;
}

test('the WebP container check is exact about animation and cautious about doubt', () => {
  assert.equal(webpAnimationState(STILL_WEBP), 'still');
  assert.equal(webpAnimationState(ANIMATED_WEBP), 'animated');
  assert.equal(webpAnimationState(WEBP_FLAG_WITHOUT_ANIM), 'uncertain');
  assert.equal(webpAnimationState(WEBP_ANIM_WITHOUT_FLAG), 'uncertain');
  assert.equal(webpAnimationState(WEBP_ANIM_WITHOUT_VP8X), 'uncertain');
  assert.equal(webpAnimationState(WEBP_CUT), 'uncertain');
  assert.equal(webpAnimationState(Buffer.from('not webp')), 'not-webp');
});

test('a RIFF size that omits only a present final padding byte still reads as still, but impossible sizes do not', () => {
  assert.equal(webpAnimationState(STILL_WEBP_ODD_PADDING), 'still');
  const correctSize = STILL_WEBP_ODD_PADDING.readUInt32LE(4);
  const sized = (size: number) => {
    const bytes = Buffer.from(STILL_WEBP_ODD_PADDING);
    bytes.writeUInt32LE(size, 4);
    return bytes;
  };
  assert.equal(webpAnimationState(sized(correctSize - 1)), 'still');
  for (const size of [0, 4, 11, correctSize - 10]) {
    assert.equal(webpAnimationState(sized(size)), 'uncertain', `RIFF size ${size}`);
  }
});

test('animated WebP is not checked by the command line, whatever its file extension is', () => {
  writeInput('animated.webp', ANIMATED_WEBP);
  writeInput('animated-renamed.mp4', ANIMATED_WEBP);
  writeInput('animated-renamed.png', ANIMATED_WEBP);
  writeInput('animated-renamed.bin', ANIMATED_WEBP);
  for (const name of ['animated.webp', 'animated-renamed.mp4', 'animated-renamed.png', 'animated-renamed.bin']) {
    const file = join(OUT, name);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 2, `${name}: ${r.stdout}${r.stderr}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.schema, 'stillfield/not-screened@1', name);
    assert.equal(result.error, ANIMATED_WEBP_NOT_CHECKED, name);
    assert.equal(result.verdict, undefined, name);
    assert.ok(r.stderr.includes(`${name}: ${ANIMATED_WEBP_NOT_CHECKED}`), r.stderr);
  }
});

test('animated WebP renamed as a PNG frame in a folder is named rather than read as a damaged PNG', () => {
  const dir = join(OUT, 'webp-png-folder');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'frame01.png'), ANIMATED_WEBP);
  const r = runCli([dir, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.schema, 'stillfield/not-screened@1');
  assert.equal(result.error, `frame01.png: ${ANIMATED_WEBP_NOT_CHECKED}`);
});

test('a batch counts animated WebP as not screened and still screens the still WebP control', () => {
  const animated = writeInput('animated-batch.webp', ANIMATED_WEBP);
  const still = writeInput('still-control.webp', STILL_WEBP);
  const r = runCli([animated, still, '--json']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const [first, second] = JSON.parse(r.stdout);
  assert.equal(first.schema, 'stillfield/not-screened@1');
  assert.equal(first.error, ANIMATED_WEBP_NOT_CHECKED);
  assert.equal(second.schema, 'stillfield/report@1');
  assert.equal(second.media.source, still);

  const control = runCli([still, '--json']);
  assert.equal(control.code, 0, control.stdout + control.stderr);
  assert.equal(JSON.parse(control.stdout).verdict, 'pass');
});

test('a cut or inconsistent WebP animation header is refused in the cautious direction', () => {
  const cases = [
    ['webp-flag-without-anim.webp', WEBP_FLAG_WITHOUT_ANIM],
    ['webp-anim-without-flag.webp', WEBP_ANIM_WITHOUT_FLAG],
    ['webp-anim-without-vp8x.webp', WEBP_ANIM_WITHOUT_VP8X],
    ['webp-cut.webp', WEBP_CUT],
  ] as const;
  for (const [name, bytes] of cases) {
    const file = writeInput(name, bytes);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 2, `${name}: ${r.stdout}${r.stderr}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.schema, 'stillfield/not-screened@1', name);
    assert.equal(result.error, UNCERTAIN_WEBP_NOT_CHECKED, name);
  }
});

test("ffprobe's webp_anim demuxer is refused even when it is reached", { skip: process.platform === 'win32' && 'needs a POSIX shell' }, () => {
  const dir = join(OUT, 'webp-probe-wrapper');
  mkdirSync(dir, { recursive: true });
  const ffmpeg = join(dir, 'ffmpeg');
  const ffprobe = join(dir, 'ffprobe');
  writeFileSync(ffmpeg, '#!/bin/sh\necho "ffmpeg version 9.1"\n');
  writeFileSync(ffprobe, `#!/bin/sh
if [ "$1" = "-version" ]; then echo "ffprobe version 9.1"; exit 0; fi
printf '%s\\n' '{"streams":[{"codec_type":"video","codec_name":"webp_anim","width":64,"height":64}],"format":{"format_name":"webp_anim"}}'
`);
  chmodSync(ffmpeg, 0o755);
  chmodSync(ffprobe, 0o755);
  const oldFfmpeg = process.env.FFMPEG_PATH;
  const oldFfprobe = process.env.FFPROBE_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FFPROBE_PATH = ffprobe;
  try {
    assert.throws(() => probe(writeInput('probe-still.webp', STILL_WEBP)), new RegExp(ANIMATED_WEBP_NOT_CHECKED));
  } finally {
    if (oldFfmpeg === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = oldFfmpeg;
    if (oldFfprobe === undefined) delete process.env.FFPROBE_PATH;
    else process.env.FFPROBE_PATH = oldFfprobe;
  }
});

test('the Action reports animated WebP as not screened with exit 2, including a renamed file', () => {
  const dir = join(OUT, 'action-webp');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'anim.webp'), ANIMATED_WEBP);
  writeFileSync(join(dir, 'renamed.mp4'), ANIMATED_WEBP);
  const summary = join(dir, 'summary.md');
  const output = join(dir, 'output.txt');
  writeFileSync(summary, '');
  writeFileSync(output, '');
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'action.ts')], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_PATH: '',
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      INPUT_PATHS: 'anim.webp\nrenamed.mp4',
      INPUT_SARIF: join(dir, 'stillfield.sarif'),
    },
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /::error file=anim\.webp,title=stillfield could not screen::Animated WebP is not checked yet/);
  assert.match(r.stdout, /::error file=renamed\.mp4,title=stillfield could not screen::Animated WebP is not checked yet/);
  const text = readFileSync(summary, 'utf8');
  assert.equal(text.match(/NOT SCREENED/g)?.length, 2, text);
  assert.match(text, /2 files were not screened/);
  const sarif = JSON.parse(readFileSync(join(dir, 'stillfield.sarif'), 'utf8'));
  assert.equal(sarif.runs[0].results.length, 2);
  assert.ok(sarif.runs[0].results.every((x: { ruleId: string; level: string }) => x.ruleId === 'not-screened' && x.level === 'error'));
});
