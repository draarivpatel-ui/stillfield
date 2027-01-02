// Reports for videos whose first picture starts after the file start, and outputs that must stay unchanged otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, runCli, writeClip } from './helpers.ts';

const ACTION = join(import.meta.dirname, '..', 'src', 'action.ts');

/** Full frame flashing whose sound starts before its first picture, written with -itsoffset. */
function writeSoundFirstClip(offset = '2', fps = 10, duration = 3): string {
  const tag = `${offset.replace(/\W/g, '_')}-${fps}-${duration}`;
  const file = join(OUT, `presentation-offset-sound-first-${tag}.mp4`);
  if (existsSync(file)) return file;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', offset, '-f', 'lavfi', '-i', `color=black:s=192x128:r=${fps}:d=${duration},drawbox=c=white:t=fill:enable=mod(n\\,2)`,
    '-f', 'lavfi', '-i', `anullsrc=d=${Number(offset) + duration}`,
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/** The same flashing video with sound and picture starting together. */
async function writeTogetherClip(): Promise<string> {
  const file = join(OUT, 'presentation-offset-together.mp4');
  if (existsSync(file)) return file;
  const video = await writeClip('fail-full-4hz', '.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'copy', '-shortest', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/** ffprobe's independent measure of the delay from the file start to the first video picture. */
function presentationShift(file: string): number {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time:format=start_time', '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const meta = JSON.parse(probe.stdout);
  const video = meta.streams.find((x: { codec_type: string }) => x.codec_type === 'video');
  assert.ok(video, probe.stdout);
  return Math.max(0, Number(video.start_time) - Number(meta.format.start_time));
}

function note(shift: number): string {
  return `The picture starts ${shift.toFixed(2)} s into the file. Add that to the times below to find them in a player.`;
}

test('a file whose picture starts after its sound keeps screening times and names the shift once', () => {
  const file = writeSoundFirstClip();
  const shift = presentationShift(file);
  assert.ok(shift >= 0.1, `test file shift ${shift}`);
  const jsonRun = runCli([file, '--json', '--timeline']);
  assert.equal(jsonRun.code, 1, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.ok(Math.abs(report.presentationOffset - shift) < 0.02, `${report.presentationOffset} != ${shift}`);
  assert.equal(report.timeline.t[0], 0, 'the times themselves stay on the screening clock');
  assert.ok(report.worstWindows[0].start < shift, `window start ${report.worstWindows[0].start}, shift ${shift}`);

  const text = runCli([file, '--no-color']);
  assert.equal(text.code, 1, text.stderr);
  const wanted = note(shift);
  assert.equal(text.stdout.split('\n').filter((line) => line === wanted).length, 1, text.stdout);
});

test('JSON starts at one frame while the sentence starts at 0.1 s', () => {
  const belowFile = writeSoundFirstClip('0.0834', 24, 1);
  const belowShift = presentationShift(belowFile);
  assert.ok(belowShift > 1 / 24, `below test file shift ${belowShift}`);
  assert.ok(belowShift < 0.1, `below test file shift ${belowShift}`);
  const belowJson = runCli([belowFile, '--json']);
  assert.equal(belowJson.code, 1, belowJson.stderr);
  assert.ok(Math.abs(JSON.parse(belowJson.stdout).presentationOffset - belowShift) < 0.02);
  const belowText = runCli([belowFile, '--no-color']);
  assert.equal(belowText.code, 1, belowText.stderr);
  assert.doesNotMatch(belowText.stdout, /picture starts .* into the file/);

  const atFile = writeSoundFirstClip('0.125', 24, 1);
  const atShift = presentationShift(atFile);
  assert.ok(atShift >= 0.1, `at test file shift ${atShift}`);
  const atJson = runCli([atFile, '--json']);
  assert.equal(atJson.code, 1, atJson.stderr);
  assert.ok(Math.abs(JSON.parse(atJson.stdout).presentationOffset - atShift) < 0.02);
  const atText = runCli([atFile, '--no-color']);
  assert.equal(atText.code, 1, atText.stderr);
  assert.ok(atText.stdout.includes(note(atShift)), atText.stdout);
});

test('ordinary video and sound and picture together carry no shift note', async () => {
  for (const file of [await writeClip('fail-full-4hz', '.mp4'), await writeTogetherClip()]) {
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 1, jsonRun.stderr);
    assert.equal(JSON.parse(jsonRun.stdout).presentationOffset, undefined, file);
    const text = runCli([file, '--no-color']);
    assert.equal(text.code, 1, text.stderr);
    assert.doesNotMatch(text.stdout, /picture starts .* into the file/, file);
  }
});

function runAction(cwd: string, env: Record<string, string>) {
  const summary = join(cwd, 'summary.md');
  const output = join(cwd, 'output.txt');
  writeFileSync(summary, '');
  writeFileSync(output, '');
  const r = spawnSync(process.execPath, [ACTION], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_PATH: '', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, summary: readFileSync(summary, 'utf8'), output: readFileSync(output, 'utf8') };
}

test('the action names the shift in its timed annotation, summary and SARIF, and not without one', async () => {
  const file = writeSoundFirstClip();
  const shift = presentationShift(file);
  const dir = join(OUT, 'action-presentation-offset');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = runAction(dir, { INPUT_PATHS: file, INPUT_SARIF: join(dir, 'out.sarif') });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const wanted = note(shift);
  assert.ok(r.stdout.includes(wanted), `annotation missing the shift note\n${r.stdout}`);
  assert.match(r.summary, new RegExp(`the picture starts ${shift.toFixed(2).replace('.', '\\.')} s into the file`));
  const sarif = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
  assert.ok(
    sarif.runs[0].results.some((x: { message: { text: string } }) => x.message.text.includes(wanted)),
    'SARIF missing the shift note',
  );

  const ordinary = await writeClip('fail-full-4hz', '.mp4');
  const plainDir = join(OUT, 'action-presentation-offset-plain');
  rmSync(plainDir, { recursive: true, force: true });
  mkdirSync(plainDir, { recursive: true });
  const plain = runAction(plainDir, { INPUT_PATHS: ordinary, INPUT_SARIF: join(plainDir, 'out.sarif') });
  assert.equal(plain.code, 1, plain.stdout + plain.stderr);
  assert.doesNotMatch(plain.stdout, /picture starts .* into the file/);
  assert.doesNotMatch(plain.summary, /picture starts .* into the file/);
  const plainSarif = JSON.parse(readFileSync(join(plainDir, 'out.sarif'), 'utf8'));
  assert.ok(!plainSarif.runs[0].results.some((x: { message: { text: string } }) => /picture starts .* into the file/.test(x.message.text)));

  const small = writeSoundFirstClip('0.0834', 24, 1);
  const smallDir = join(OUT, 'action-presentation-offset-small');
  rmSync(smallDir, { recursive: true, force: true });
  mkdirSync(smallDir, { recursive: true });
  const smallRun = runAction(smallDir, { INPUT_PATHS: small, INPUT_SARIF: join(smallDir, 'out.sarif') });
  assert.equal(smallRun.code, 1, smallRun.stdout + smallRun.stderr);
  assert.doesNotMatch(smallRun.stdout, /picture starts .* into the file/);
  assert.doesNotMatch(smallRun.summary, /picture starts .* into the file/);
  const smallSarif = JSON.parse(readFileSync(join(smallDir, 'out.sarif'), 'utf8'));
  assert.ok(!smallSarif.runs[0].results.some((x: { message: { text: string } }) => /picture starts .* into the file/.test(x.message.text)));
});
