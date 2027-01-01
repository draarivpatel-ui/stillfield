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


function ebmlSizeWidth(first: number): number {
  let width = 1;
  while (width <= 8 && !(first & (1 << (8 - width)))) width++;
  assert.ok(width <= 8, 'invalid EBML size');
  return width;
}

function ebmlSizeValue(bytes: Buffer, at: number, width: number): number {
  let value = bytes[at] & ((1 << (8 - width)) - 1);
  for (let i = 1; i < width; i++) value = value * 256 + bytes[at + i];
  return value;
}

function writeUnknownEbmlSize(bytes: Buffer, at: number, width: number): void {
  bytes[at] = (1 << (9 - width)) - 1;
  bytes.fill(0xff, at + 1, at + width);
}

function writeEbmlSize(bytes: Buffer, at: number, value: number, width: number): void {
  let rest = BigInt(value);
  for (let i = width - 1; i >= 1; i--) {
    bytes[at + i] = Number(rest & 255n);
    rest >>= 8n;
  }
  bytes[at] = Number(rest) | (1 << (8 - width));
}

function makeTrailingTagsUnknownLength(file: string, out: string): void {
  const bytes = Buffer.from(readFileSync(file));
  const segmentAt = bytes.indexOf(Buffer.from('18538067', 'hex'));
  assert.notEqual(segmentAt, -1, 'Segment not found');
  const segmentSizeAt = segmentAt + 4;
  const segmentWidth = ebmlSizeWidth(bytes[segmentSizeAt]);
  const unknownFirst = (1 << (9 - segmentWidth)) - 1;
  assert.equal(bytes[segmentSizeAt], unknownFirst, 'the pipe-written WebM Segment is not unknown-length');
  assert.ok(bytes.subarray(segmentSizeAt + 1, segmentSizeAt + segmentWidth).every((byte) => byte === 0xff));

  const id = Buffer.from('1254c367', 'hex');
  const at = bytes.lastIndexOf(id);
  assert.notEqual(at, -1, 'Tags element not found');
  const sizeAt = at + id.length;
  const width = ebmlSizeWidth(bytes[sizeAt]);
  const size = ebmlSizeValue(bytes, sizeAt, width);
  const total = id.length + width + size;
  const tag = Buffer.from(bytes.subarray(at, at + total));
  writeUnknownEbmlSize(tag, id.length, width);

  let voidWidth = 0;
  let voidPayload = 0;
  for (let choice = 1; choice <= 8; choice++) {
    const payload = total - 1 - choice;
    if (payload >= 0 && payload < 2 ** (7 * choice) - 1) {
      voidWidth = choice;
      voidPayload = payload;
      break;
    }
  }
  assert.notEqual(voidWidth, 0, `cannot replace a ${total}-byte Tags element with a Void`);
  const voidElement = Buffer.alloc(total);
  voidElement[0] = 0xec;
  writeEbmlSize(voidElement, 1, voidPayload, voidWidth);
  voidElement.copy(bytes, at);
  writeFileSync(out, Buffer.concat([bytes, tag]));
}

function faultLineMatcher(): RegExp {
  const source = readFileSync(new URL('../src/node/ffmpeg.ts', import.meta.url), 'utf8');
  const raw = /const FAULT = '((?:\\.|[^'\\])*)';/.exec(source)?.[1];
  assert.ok(raw, 'FAULT not found');
  const fault = raw.replace(/\\(.)/g, '$1');
  return new RegExp(`^(?:(?:\\[[^\\]]+\\]\\s*)+.*${fault}|Error while decoding)`, 'i');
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

test('an unknown-length Tags element in a live-style WebM is complete', () => {
  const plain = join(OUT, '081-live-tags-plain.webm');
  const file = join(OUT, '081-live-tags.webm');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10:d=4', ...passthroughArgs(),
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '160k', '-metadata', 'comment=live', '-f', 'webm', 'pipe:1'], { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(made.status, 0, made.stderr.toString());
  writeFileSync(plain, made.stdout);
  makeTrailingTagsUnknownLength(plain, file);
  const probeRun = spawnSync('ffmpeg', ['-v', 'info', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(probeRun.status, 0, probeRun.stderr.slice(-500));
  assert.match(probeRun.stderr, /Found unknown-length element 0x1254c367 other than a cluster/i);
  assert.doesNotMatch(probeRun.stderr, /exceeds containing master element|invalid as first byte of an EBML number/i);
  passingVideo(file);

  const matcher = faultLineMatcher();
  assert.match('[matroska,webm @ 0x1] Element with ID 0xA at pos. 0x0 has unknown length, yet the length of an element of its type must be known.', matcher);
  assert.match('[matroska,webm @ 0x1] Found unknown-length element with ID 0xA at pos. 0x0 for which no syntax for parsing is available.', matcher);
  assert.doesNotMatch('[matroska,webm @ 0x1] Found unknown-length element 0x1254C367 other than a cluster at 0x1b2. Spec-incompliant, but parsing will nevertheless be attempted.', matcher);
  assert.match('[matroska,webm @ 0x1] Invalid element', matcher);
  assert.match('[matroska,webm @ 0x1] Invalid element\r', matcher);
  assert.doesNotMatch('[aac @ 0x1] invalid element channel count', matcher);
  assert.match('[matroska,webm @ 0x1] Read error at pos. 1 (0x1)', matcher);
  assert.doesNotMatch('[vorbis @ 0x1] Bitstream overread error', matcher);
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
  assert.match(readme, /ffmpeg -i input\.mkv -map 0:v -map "0:a\?" -c copy output\.mp4/);
  const input = join(OUT, '081-readme-late.mkv');
  ff('-copyts', '-itsoffset', '10', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=10:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3', '-map', '0:v', '-map', '1:a',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input);

  const shells = ['bash'];
  const zsh = spawnSync('zsh', ['-c', 'true'], { encoding: 'utf8' });
  if (!zsh.error) shells.push('zsh');
  for (const shell of shells) {
    const copy = join(OUT, `081-readme-copy-${shell}.mp4`);
    const command = `ffmpeg -i '${input}' -map 0:v -map "0:a?" -c copy '${copy}'`;
    const run = spawnSync(shell, ['-c', command], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${shell}: ${run.stderr}`);
    passingVideo(copy);
  }

  const vp8 = join(OUT, '081-readme-vp8.webm');
  const vp8Copy = join(OUT, '081-readme-vp8.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=10:d=2', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '160k', vp8);
  const refused = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', vp8, '-map', '0:v', '-map', '0:a?', '-c', 'copy', vp8Copy], { encoding: 'utf8' });
  assert.notEqual(refused.status, 0, 'ffmpeg copied VP8 into MP4');
  assert.match(refused.stderr, /Could not find tag for codec vp8/i);
  assert.match(refused.stderr, /codec not currently supported in container/i);
});

test('stray filler before the track list is not damage, but zeros there and filler in the pictures are', () => {
  // A live file states no sizes. Its list of places is left out too, so bytes can be put in without breaking anything.
  const source = join(OUT, '081-stray-source.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '5',
    '-f', 'matroska', '-live', '1', '-cluster_time_limit', '500', source);
  const written = readFileSync(source);
  const segment = written.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]));
  const body = segment + 4 + ebmlSizeWidth(written[segment + 4]);
  const info = written.lastIndexOf(Buffer.from([0x15, 0x49, 0xa9, 0x66]), written.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75])));
  const whole = Buffer.concat([written.subarray(0, body), written.subarray(info)]);
  const cluster = whole.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  const later = whole.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]), cluster + 4);
  assert.ok(segment > 0 && info > body && cluster > body && later > cluster);
  const put = (byte: number) => Buffer.concat([whole.subarray(0, body), Buffer.alloc(134, byte), whole.subarray(body)]);
  const save = (name: string, data: Buffer) => {
    const file = join(OUT, `081-stray-${name}.mkv`);
    writeFileSync(file, data);
    const said = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.match(said.stderr, /EBML number/, `${name}: ffmpeg reports the stray bytes`);
    return file;
  };
  assert.equal(passingVideo(save('filler', put(0x0a))).media.frames, 40);

  // Zeros are what a lost part of a file looks like, also in front.
  incompleteVideo(save('zeros', put(0)));

  // The same filler over the start of a cluster takes its pictures away.
  const broken = put(0x0a);
  broken.fill(0x0a, later + 134, later + 268);
  const report = incompleteVideo(save('lost', broken));
  assert.ok(report.media.frames < 40, `${report.media.frames} frames`);

  // Without the file information in front of the pictures nobody knows what was there.
  const noInfo = put(0x0a);
  noInfo.fill(0x0a, noInfo.indexOf(Buffer.from([0x15, 0x49, 0xa9, 0x66])), noInfo.indexOf(Buffer.from([0x16, 0x54, 0xae, 0x6b])));
  incompleteVideo(save('blind', noInfo));
});
