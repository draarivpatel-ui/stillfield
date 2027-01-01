// Regressions for the small Matroska repairs in 0.8.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, runCli } from './helpers.ts';
import { passthroughArgs, probe } from '../src/node/ffmpeg.ts';

const generatorFfmpeg = existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';

const ff = (...args: string[]) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

const ffGen = (...args: string[]) => {
  const r = spawnSync(generatorFfmpeg, ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

const passingVideo = (file: string) => {
  const r = runCli([file, '--json']);
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(0, 300));
  const report = JSON.parse(r.stdout);
  assert.equal(report.complete, true, JSON.stringify(report.reasons));
  return report;
};

const incompleteVideo = (file: string, args: string[] = []) => {
  const r = runCli([file, '--json', ...args]);
  assert.equal(r.code, 2, r.stderr + r.stdout.slice(0, 300));
  const report = JSON.parse(r.stdout);
  assert.ok(report.schema === 'stillfield/not-screened@1' || report.complete === false, r.stdout.slice(0, 200));
  return report;
};

function writeHeldLastFrameMkv(file: string): void {
  // ffmpeg 4.4 does not have the duration option of setts. Use the runner's newer ffmpeg only to write the fixture;
  // the product and every other fixture use the ffmpeg version being tested.
  const r = spawnSync(generatorFfmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=4:d=20', '-frames:v', '80',
    '-vf', 'setpts=N+8*gte(N\\,2)', '-vsync', 'passthrough', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '4', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,79)\\,DURATION\\,DURATION)'", file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const rows = packetTimes(file, 'v:0');
  assert.equal(rows.length, 80);
  assert.ok(rows[2][0] - rows[1][0] > 1, `irregular step ${rows[2][0] - rows[1][0]}`);
  assert.ok(rows.at(-1)![1] >= 0.23, `final hold ${rows.at(-1)?.[1]}`);
}

function packetTimes(file: string, stream = 'v:0'): [number, number][] {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'packet=pts_time,duration_time',
    '-of', 'csv=p=0', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').filter(Boolean).map((line) => line.split(',').map(Number) as [number, number]);
}

function mkvmerge(out: string, input: string): boolean {
  const version = spawnSync('mkvmerge', ['--version'], { encoding: 'utf8' });
  if ((version.error as { code?: string } | undefined)?.code === 'ENOENT') return false;
  assert.equal(version.status, 0, version.stderr);
  const r = spawnSync('mkvmerge', ['-o', out, input], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return true;
}

test('zero-filled holes in a finished Matroska file are incomplete', (t) => {
  const source = join(OUT, '081-hole-source.mkv');
  ff('-copyts', '-itsoffset', '10', '-f', 'lavfi', '-i', 'testsrc2=s=48x32:r=4:d=20',
    '-itsoffset', '0', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=33', '-map', '0:v', '-map', '1:a',
    ...passthroughArgs(), '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '4', '-c:a', 'pcm_s16le', source);
  const joined = join(OUT, '081-hole-joined.mkv');
  if (!mkvmerge(joined, source)) {
    t.skip('mkvmerge is unavailable');
    return;
  }
  passingVideo(joined);

  for (const [name, from, to] of [['middle', 0.5, 0.75], ['end', 0.75, 0.95]] as const) {
    const damaged = Buffer.from(readFileSync(joined));
    const at = (part: number) => Math.floor((damaged.length * part) / 4096) * 4096;
    damaged.fill(0, at(from), at(to));
    const file = join(OUT, `081-hole-${name}.mkv`);
    writeFileSync(file, damaged);
    const report = incompleteVideo(file);
    assert.match(JSON.stringify(report.reasons), /invalid as first byte of an EBML number/i);
  }
});

test('repair uses the final hold of the selected video track on older ffmpeg', () => {
  const held = join(OUT, '081-multi-held.mkv');
  const side = join(OUT, '081-multi-side.mkv');
  const input = join(OUT, '081-multi-input.mkv');
  const output = join(OUT, '081-multi-output.mkv');
  writeHeldLastFrameMkv(held);
  ffGen('-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=3', '-frames:v', '30', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', side);
  ffGen('-i', side, '-i', held, '-map', '0:v', '-map', '1:v', '-disposition:v:0', '0', '-disposition:v:1', 'default', '-c', 'copy', input);
  const info = probe(input);
  assert.equal(info.streamIndex, 1);
  assert.equal(info.videoStreams, 2);
  passingVideo(input);

  const fixed = runCli([input, '--fix', '--fix-out', output, '--json']);
  assert.equal(fixed.code, 0, fixed.stderr + fixed.stdout.slice(0, 300));
  const before = packetTimes(input, '1').at(-1)![1];
  const after = packetTimes(output, 'v:0').at(-1)![1];
  assert.ok(Math.abs(after - before) < 0.02, `final hold: input ${before}, output ${after}`);
});

test('a limit past the end is unused, while real and cut-file limits still count', () => {
  const source = join(OUT, '081-cap-source.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=48x32:r=4:d=20', '-frames:v', '80',
    ...passthroughArgs(), '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '4', source);
  const meta = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags=DURATION', '-of', 'json', source], { encoding: 'utf8' });
  assert.equal(meta.status, 0, meta.stderr);
  const tag = JSON.parse(meta.stdout).streams[0].tags?.DURATION;
  assert.match(tag, /^00:00:20\.0\d+$/, `unexpected fixture DURATION ${tag}`);
  const patched = Buffer.from(readFileSync(source));
  const tagAt = patched.indexOf(Buffer.from(tag, 'ascii'));
  assert.notEqual(tagAt, -1, 'DURATION tag bytes not found');
  const replacement = `00:00:20.3${'0'.repeat(Math.max(0, tag.length - 10))}`;
  assert.equal(replacement.length, tag.length);
  patched.write(replacement, tagAt, 'ascii');
  writeFileSync(source, patched);
  assert.ok(Math.abs((probe(source).videoDuration ?? 0) - 20.3) < 0.01, `stated length ${probe(source).videoDuration}`);
  const uncappedRun = runCli([source, '--json']);
  assert.equal(uncappedRun.code, 0, uncappedRun.stderr + uncappedRun.stdout.slice(0, 300));
  const uncapped = JSON.parse(uncappedRun.stdout);
  assert.equal(uncapped.complete, true, JSON.stringify(uncapped.reasons));
  assert.equal(uncapped.media.frames, 80);

  const pastEnd = runCli([source, '--json', '--max-seconds', '20.25']);
  assert.equal(pastEnd.code, 0, pastEnd.stderr + pastEnd.stdout.slice(0, 300));
  assert.deepEqual(JSON.parse(pastEnd.stdout), uncapped);

  const real = incompleteVideo(source, ['--max-seconds', '3']);
  assert.ok(real.reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /length limit/.test(x.message)),
    JSON.stringify(real.reasons));

  const cutBytes = readFileSync(source);
  const cut = join(OUT, '081-cap-cut.mkv');
  writeFileSync(cut, cutBytes.subarray(0, Math.floor(cutBytes.length / 2)));
  const cutReport = incompleteVideo(cut, ['--max-seconds', '20.25']);
  assert.match(JSON.stringify(cutReport.reasons), /Decoding stopped early|end of this video file is missing|damaged or missing data/i);
});

test('the README names a tested MP4 copy command for a delayed Matroska picture', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /ffmpeg -i input\.mkv -map 0:v -map 0:a\? -c copy output\.mp4/);
  const input = join(OUT, '081-readme-late.mkv');
  const copy = join(OUT, '081-readme-copy.mp4');
  ff('-copyts', '-itsoffset', '10', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=10:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3', '-map', '0:v', '-map', '1:a',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input);
  ff('-i', input, '-map', '0:v', '-map', '0:a?', '-c', 'copy', copy);
  passingVideo(copy);
});
