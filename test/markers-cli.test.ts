// End to end marker output: real media through the CLI and ffmpeg-written frame rates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { firstPictureContainerTime, probe } from '../src/node/ffmpeg.ts';
import { OUT, runCli, writeClip, writeMixedLoopingGif, writePngFolder, writeSmallFlashingGif, writeWhiteFlashGif } from './helpers.ts';

function rateNumber(rate: string): number {
  const parts = rate.split('/').map(Number);
  return parts.length === 2 ? parts[0] / parts[1] : parts[0];
}

/** A full frame black and white alternation encoded at the exact rate asked for. */
export function writeRateFlashClip(root: string, rate: string, seconds = 3, toggle = 3, delayed = false, allKeyframes = false): string {
  const tag = `${rate.replace(/[^a-z0-9]+/gi, '_')}-${String(seconds).replace(/[^a-z0-9]+/gi, '_')}s-${toggle}${allKeyframes ? '-allkey' : ''}`;
  const file = join(root, `marker-flash-${tag}${delayed ? '-offset-final' : ''}.mp4`);
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const fps = rateNumber(rate);
  const count = Math.ceil(seconds * fps);
  const frames: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (Math.floor(i / toggle) % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, `marker-flash-${tag}.rgb`);
  const plain = join(root, `marker-flash-${tag}-plain.mp4`);
  writeFileSync(raw, Buffer.concat(frames));
  const timescale = rate.includes('/') ? rate.split('/')[0] : String(rateNumber(rate));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', rate, '-i', raw,
    '-c:v', 'libx264', '-bf', '0', ...(allKeyframes ? ['-g', '1', '-keyint_min', '1', '-sc_threshold', '0'] : []), '-pix_fmt', 'yuv420p', '-video_track_timescale', timescale, '-use_editlist', '0', plain], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  if (!delayed) {
    const rename = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', plain, '-c', 'copy', file], { encoding: 'utf8' });
    assert.equal(rename.status, 0, rename.stderr);
    return file;
  }
  const offset = file;
  const sound = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', plain, '-c', 'copy', '-output_ts_offset', '0.4', offset], { encoding: 'utf8' });
  assert.equal(sound.status, 0, sound.stderr);
  return offset;
}

/** A three second alternating clip whose missing every seventh input picture leaves variable frame durations. */
function writeDroppedFrameVfrClip(root: string): string {
  const file = join(root, 'marker-dropped-vfr.mp4');
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const count = 180;
  const frames: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (i % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, 'marker-dropped-vfr.rgb');
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', '60', '-i', raw,
    '-vf', "select='not(eq(mod(n\,7)\,6))'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '60', '-use_editlist', '0', file], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** Three separated 1.5 s flashing stretches in a 13 s clip, all aligned to whole frames. */
function writeThreeStretchClip(root: string): string {
  const file = join(root, 'marker-three-stretches.mp4');
  if (existsSync(file)) return file;
  const width = 256;
  const height = 192;
  const fps = 24;
  const spans: [number, number][] = [[0.5, 2], [4.5, 6], [8.5, 10]];
  const frames: Buffer[] = [];
  for (let i = 0; i < 13 * fps; i++) {
    const t = i / fps;
    const data = Buffer.alloc(width * height * 3);
    if (spans.some(([start, end]) => t >= start && t < end) && Math.floor(i / 3) % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, 'marker-three-stretches.rgb');
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', raw,
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '24', '-use_editlist', '0', file], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** A calm first half followed by flashing that runs into the last picture. */
function writeEndFlashClip(root: string): string {
  const file = join(root, 'marker-end-flash.mp4');
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const fps = 24;
  const frames: Buffer[] = [];
  for (let i = 0; i < 3 * fps; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (i >= 1.5 * fps && Math.floor(i / 3) % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, 'marker-end-flash.rgb');
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', raw,
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '24', '-use_editlist', '0', file], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** Flashing video whose sound starts half a second before its first picture. */
function writeAudioBeforeVideoClip(root: string): string {
  const file = join(root, 'marker-audio-before-video.mp4');
  if (existsSync(file)) return file;
  const video = writeRateFlashClip(root, '24');
  const muxed = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-itsoffset', '0.5', '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'copy', '-shortest', file], { encoding: 'utf8' });
  assert.equal(muxed.status, 0, muxed.stderr);
  return file;
}

function firstCopytsPictureTime(file: string): number {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-nostats', '-copyts', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  const match = /pts_time:\s*([-+eE\d.]+)/.exec(r.stderr);
  assert.ok(match, `no copyts showinfo timestamp for ${file}`);
  return Number(match[1]);
}

function fileStart(file: string): number {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const start = Number(JSON.parse(probe.stdout).format?.start_time);
  return Number.isFinite(start) ? start : 0;
}

function formatName(file: string): string {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  return probe.stdout.trim();
}

/** The exact player shift the brief names: first decoded picture time on the container clock, minus the file start. */
function exactPresentationShift(file: string): number {
  return Math.max(0, firstCopytsPictureTime(file) - fileStart(file));
}

function firstDecodedSourceTime(file: string): number {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-nostats', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  const match = /pts_time:\s*([-+eE\d.]+)/.exec(r.stderr);
  assert.ok(match, `no showinfo timestamp for ${file}`);
  return Number(match[1]);
}

function streamMinusFileStart(file: string): number {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time:format=start_time', '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const meta = JSON.parse(probe.stdout);
  const video = meta.streams.find((x: { codec_type: string }) => x.codec_type === 'video');
  assert.ok(video, probe.stdout);
  return Math.max(0, Number(video.start_time) - Number(meta.format.start_time));
}

type JoinedStreamKind = 'ts' | 'mpg';

/** Raw black and white pictures at 10 fps. Ten frames end on white, so repeating one second part flashes across the joint. */
function writeJoinedFlashRaw(root: string, seconds: 1 | 2): string {
  const file = join(root, `marker-joined-flash-${seconds}s.rgb`);
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const frames: Buffer[] = [];
  for (let i = 0; i < seconds * 10; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (i % 2) data.fill(255);
    frames.push(data);
  }
  writeFileSync(file, Buffer.concat(frames));
  return file;
}

function joinedStreamFormat(kind: JoinedStreamKind): string {
  return kind === 'ts' ? 'mpegts' : 'mpeg';
}

/** One independently timestamped second of the flashing stream, in the container type being tested. */
function writeJoinedFlashPart(root: string, kind: JoinedStreamKind, offset: number): string {
  const ext = kind === 'ts' ? 'ts' : 'mpg';
  const file = join(root, `marker-joined-${kind}-offset-${offset}.part.${ext}`);
  if (existsSync(file)) return file;
  const args = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x64', '-r', '10', '-i', writeJoinedFlashRaw(root, 1),
    '-c:v', 'mpeg2video', '-bf', '0', '-q:v', '2', '-pix_fmt', 'yuv420p'];
  if (kind === 'ts') args.push('-mpegts_copyts', '1');
  args.push('-output_ts_offset', String(offset), '-f', joinedStreamFormat(kind), file);
  const encoded = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** The same pictures encoded as one continuous two second stream. */
function writeJoinedFlashReference(root: string, kind: JoinedStreamKind): string {
  const ext = kind === 'ts' ? 'ts' : 'mpg';
  const file = join(root, `marker-joined-${kind}-reference.${ext}`);
  if (existsSync(file)) return file;
  const args = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x64', '-r', '10', '-i', writeJoinedFlashRaw(root, 2),
    '-c:v', 'mpeg2video', '-bf', '0', '-q:v', '2', '-pix_fmt', 'yuv420p'];
  if (kind === 'ts') args.push('-mpegts_copyts', '1');
  args.push('-f', joinedStreamFormat(kind), file);
  const encoded = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** Two capture files byte joined, as a simple recording tool writes them. */
function writeJoinedFlashContainer(root: string, kind: JoinedStreamKind, firstOffset: number, secondOffset: number): string {
  const ext = kind === 'ts' ? 'ts' : 'mpg';
  const file = join(root, `marker-joined-${kind}-${firstOffset}-then-${secondOffset}.${ext}`);
  if (existsSync(file)) return file;
  const first = writeJoinedFlashPart(root, kind, firstOffset);
  const second = writeJoinedFlashPart(root, kind, secondOffset);
  writeFileSync(file, Buffer.concat([readFileSync(first), readFileSync(second)]));
  return file;
}

function copytsPictureTimes(file: string, count: number): number[] {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-nostats', '-copyts', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', String(count), '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  const times = [...r.stderr.matchAll(/pts_time:\s*([-+eE\d.]+)/g)].map((m) => Number(m[1]));
  assert.equal(times.length, count, `expected ${count} decoded pictures in ${file}`);
  return times;
}

/** Prove the fixture really has the clock shape being tested before it can prove anything about screening. */
function assertJoinedClock(file: string, shape: 'same' | 'later' | 'earlier'): void {
  const times = copytsPictureTimes(file, 20);
  const steps = times.slice(1).map((time, index) => time - times[index]);
  const backward = Math.min(...steps);
  const forward = Math.max(...steps);
  if (shape === 'same') assert.ok(backward < -0.3, `same-clock joint step ${backward}`);
  if (shape === 'later') assert.ok(forward > 100 && forward < 1000, `later-clock joint step ${forward}`);
  if (shape === 'earlier') assert.ok(backward < -100 || forward > 90000, `earlier-clock joint step ${backward}, ${forward}`);
}

function oneGeneralFailure(report: { reasons: { code: string; level: string; start?: number; end?: number }[] }): { start?: number; end?: number } {
  const failures = report.reasons.filter((x) => x.code === 'general-flash' && x.level === 'fail');
  assert.equal(failures.length, 1, JSON.stringify(report.reasons));
  return failures[0];
}

/** The keyframe-flashing video elementary input shared by the transport-stream marker fixtures. */
function writeTransportVideo(root: string): string {
  const file = join(root, 'marker-transport-video.mp4');
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const fps = 24;
  const frames: Buffer[] = [];
  for (let i = 0; i < 5 * fps; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (Math.floor(i / 3) % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, 'marker-transport.rgb');
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', raw,
    '-c:v', 'libx264', '-bf', '0', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '24000', '-use_editlist', '0', file], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return file;
}

/** Remove video packets before a non-keyframe cut while keeping sound and control packets at their original times. */
function cutTransportVideoPackets(root: string, base: string, file: string): string {
  if (existsSync(file)) return file;
  const data = readFileSync(base);
  const packetPid = (pos: number) => ((data[pos + 1] & 0x1f) << 8) | data[pos + 2];
  const pesPayload = (pos: number): number | null => {
    if ((data[pos + 1] & 0x40) === 0) return null;
    const adaptation = (data[pos + 3] >> 4) & 3;
    let at = pos + 4;
    if (adaptation & 2) at += 1 + data[pos + 4];
    return (adaptation & 1) && at + 14 <= pos + 188 ? at : null;
  };
  let videoPid: number | null = null;
  const starts: { pos: number; pts: number }[] = [];
  for (let pos = 0; pos + 188 <= data.length; pos += 188) {
    assert.equal(data[pos], 0x47, 'the generated transport stream lost packet alignment');
    const at = pesPayload(pos);
    if (at === null || data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1) continue;
    const streamId = data[at + 3];
    if (streamId < 0xe0 || streamId > 0xef) continue;
    const pid = packetPid(pos);
    videoPid ??= pid;
    if (pid !== videoPid || (data[at + 7] & 0x80) === 0) continue;
    const q = at + 9;
    const pts = (((data[q] >> 1) & 7) * 2 ** 30 + data[q + 1] * 2 ** 22 + ((data[q + 2] >> 1) & 0x7f) * 2 ** 15 + data[q + 3] * 2 ** 7 + ((data[q + 4] >> 1) & 0x7f)) / 90000;
    starts.push({ pos, pts });
  }
  assert.ok(videoPid !== null && starts.length > 48, 'the generated transport stream has no timed video');
  const cut = starts.find((x) => x.pts >= starts[0].pts + 1.55);
  assert.ok(cut, 'the generated transport stream is too short for a cut between keyframes');
  const parts: Buffer[] = [];
  for (let pos = 0; pos + 188 <= data.length; pos += 188) {
    if (packetPid(pos) !== videoPid || pos >= cut.pos) parts.push(data.subarray(pos, pos + 188));
  }
  writeFileSync(file, Buffer.concat(parts));
  return file;
}

/** Flashing MPEG-TS cut after a keyframe, so the first decodable picture is later than the stream start. */
function writeCutTransportStream(root: string): string {
  const file = join(root, 'marker-cut-between-keyframes.ts');
  if (existsSync(file)) return file;
  const video = writeTransportVideo(root);
  const base = join(root, 'marker-transport-base.ts');
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-c', 'copy', '-mpegts_copyts', '1', '-output_ts_offset', '2.65', '-f', 'mpegts', base], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return cutTransportVideoPackets(root, base, file);
}

/** Flashing MPEG-TS whose sound begins before the video, cut between keyframes as a broadcast capture can be. */
function writeCutTransportStreamWithSound(root: string): string {
  const file = join(root, 'marker-sound-cut-between-keyframes.ts');
  if (existsSync(file)) return file;
  const video = writeTransportVideo(root);
  const base = join(root, 'marker-sound-transport-base.ts');
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-itsoffset', '1.6', '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'mp2', '-c:v', 'copy',
    '-mpegts_copyts', '1', '-output_ts_offset', '2.627', '-f', 'mpegts', base], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  return cutTransportVideoPackets(root, base, file);
}

/** Flashing MPEG program stream whose sound begins before the video, byte-cut between keyframes. */
function writeCutProgramStreamWithSound(root: string): string {
  const file = join(root, 'marker-sound-cut-between-keyframes.mpg');
  if (existsSync(file)) return file;
  const width = 64;
  const height = 64;
  const fps = 24;
  const frames: Buffer[] = [];
  for (let i = 0; i < 7 * fps; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (Math.floor(i / 3) % 2) data.fill(255);
    frames.push(data);
  }
  const raw = join(root, 'marker-program.rgb');
  const video = join(root, 'marker-program-video.m2v');
  const base = join(root, 'marker-program-base.mpg');
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', raw,
    '-c:v', 'mpeg2video', '-bf', '2', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-f', 'mpeg2video', video], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  const muxed = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
    '-itsoffset', '1.6', '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'mp2', '-c:v', 'copy',
    '-output_ts_offset', '2.627', '-f', 'mpeg', base], { encoding: 'utf8' });
  assert.equal(muxed.status, 0, muxed.stderr);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time,pos,flags', '-of', 'json', base], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(probe.status, 0, probe.stderr);
  const timed = (JSON.parse(probe.stdout).packets ?? [])
    .filter((x: { pts_time?: string; pos?: string }) => x.pts_time !== undefined && x.pos !== undefined && x.pts_time !== 'N/A' && x.pos !== 'N/A')
    .map((x: { pts_time: string; pos: string; flags?: string }) => ({ pts: Number(x.pts_time), pos: Number(x.pos), flags: x.flags ?? '' }));
  assert.ok(timed.length >= 2, `too few timed program stream packets: ${probe.stdout.slice(0, 500)}`);
  const first = timed[0].pts;
  const pick = timed.find((x) => x.pts >= first + 1.55 && !x.flags.includes('K')) ?? timed.find((x) => x.pts >= first + 1.55);
  assert.ok(pick, 'the generated program stream is too short for a cut between keyframes');
  const data = readFileSync(base);
  writeFileSync(file, data.subarray(pick.pos));
  return file;
}

/** An all-keyframe flashing MP4 stream-copied after 0.1 s, which ffmpeg writes with an edit list. */
function writeEditListTrimmedClip(root: string): string {
  const file = join(root, 'marker-edit-list-trim.mp4');
  if (existsSync(file)) return file;
  const base = writeRateFlashClip(root, '24', 3, 3, false, true);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-ss', '0.1', '-i', base, '-c', 'copy', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const bytes = readFileSync(file);
  assert.ok(bytes.includes('elst'), 'ffmpeg did not write the edit list this fixture needs');
  return file;
}

/** Flashing video copied into Matroska with a negative input offset. */
function writeNegativeOffsetMkvClip(root: string): string {
  const file = join(root, 'marker-negative-offset.mkv');
  if (existsSync(file)) return file;
  const base = writeRateFlashClip(root, '24');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-itsoffset', '-0.5', '-i', base, '-c', 'copy', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/** Flashing MPEG-TS whose 33 bit presentation clock starts at 95,443 s and wraps negative. */
function writeHighTimestampTransportClip(root: string): string {
  const file = join(root, 'marker-high-timestamp.ts');
  if (existsSync(file)) return file;
  const base = writeRateFlashClip(root, '24');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', base, '-c', 'copy', '-mpegts_copyts', '1', '-output_ts_offset', '95443', '-f', 'mpegts', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

function cueTimes(srt: string): [number, number][] {
  return srt.split(/\r?\n/).filter((x) => x.includes('-->')).map((line) => {
    const times = [...line.matchAll(/(\d+):(\d+):(\d+),(\d+)/g)].map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000);
    assert.equal(times.length, 2, line);
    return [times[0], times[1]];
  });
}

function rgbFrame(file: string, at: number, srt?: string): Buffer {
  const frame = Math.round(at * 24);
  const filters = [`select='eq(n\,${frame})'`];
  if (srt) filters.unshift(`subtitles=${srt}`);
  const args = ['-v', 'error', '-i', file, '-vf', filters.join(','), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
  const r = spawnSync('ffmpeg', args, { maxBuffer: 1024 * 1024 });
  assert.equal(r.status, 0, String(r.stderr));
  assert.ok(r.stdout.length > 0, `no frame at ${at}`);
  return r.stdout;
}

function firstCueTimes(srt: string): [number, number] {
  const line = srt.split(/\r?\n/).find((x) => x.includes('-->'));
  assert.ok(line, srt);
  const times = [...line.matchAll(/(\d+):(\d+):(\d+),(\d+)/g)].map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000);
  assert.equal(times.length, 2, line);
  return [times[0], times[1]];
}

test('a foreign existing marker file is refused before screening starts', () => {
  const output = join(OUT, 'foreign-markers.srt');
  writeFileSync(output, '1\n00:00:01,000 --> 00:00:02,000\nsomeone else wrote this\n');
  const r = runCli(['missing-input.mp4', '--markers', output]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /refusing to overwrite .*foreign-markers\.srt/);
  assert.doesNotMatch(r.stderr, /missing-input\.mp4/);
  assert.match(readFileSync(output, 'utf8'), /someone else wrote this/);
});


test('a personal subtitle that starts with Stillfield is preserved byte for byte', async () => {
  const file = await writeClip('pass-full-2hz', '.gif');
  const output = join(OUT, 'personal-markers.srt');
  const original = Buffer.from('1\r\n00:00:00,000 --> 00:00:03,000\r\nStillfield is the name of our app.\r\nToday we will show you how it works.\r\n\r\n');
  writeFileSync(output, original);
  const r = runCli([file, '--markers', output]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /refusing to overwrite .*personal-markers\.srt/);
  assert.deepEqual(readFileSync(output), original);
});

test('exports in both marker formats can be overwritten after CRLF conversion', async () => {
  const failing = await writeClip('fail-full-4hz', '.gif');
  const passing = await writeClip('pass-full-2hz', '.gif');
  for (const format of ['srt', 'edl'] as const) {
    const output = join(OUT, `reusable-markers.${format}`);
    const first = runCli([failing, '--markers', output]);
    assert.equal(first.code, 1, first.stderr);
    writeFileSync(output, readFileSync(output, 'utf8').replace(/\n/g, '\r\n'));
    const second = runCli([passing, '--markers', output]);
    assert.notEqual(second.code, 2, second.stderr);
  }
});

test('numbered batch marker files get the same foreign-file protection', async () => {
  const first = await writeClip('fail-full-4hz', '.gif');
  const second = await writeClip('pass-full-2hz', '.gif');
  const given = join(OUT, 'protected-batch.srt');
  const numbered = join(OUT, 'protected-batch.1.fail-full-4hz.srt');
  writeFileSync(numbered, 'not a Stillfield marker file');
  const r = runCli([first, second, '--markers', given]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /refusing to overwrite .*protected-batch\.1\.fail-full-4hz\.srt/);
  assert.match(readFileSync(numbered, 'utf8'), /not a Stillfield marker file/);
});

test('a looping GIF folds failure times onto one play', () => {
  const file = join(OUT, 'loop-fold-markers.gif');
  writeSmallFlashingGif(file);
  const out = join(OUT, 'loop-fold-markers.srt');
  const r = runCli([file, '--display', '1024x768', '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  const srt = readFileSync(out, 'utf8');
  assert.match(srt, /Stillfield fail while looping:/);
  const times = cueTimes(srt);
  assert.equal(times.length, 1, srt);
  assert.ok(times[0][1] <= 2.001, `folded end ${times[0][1]}`);
});

test('the reader\'s 40 frame mixed GIF writes one cue per kind across repeated plays', () => {
  const file = join(OUT, 'mixed-loop-40.gif');
  writeMixedLoopingGif(file);
  const out = join(OUT, 'mixed-loop-40.srt');
  const r = runCli([file, '--display', '1024x768', '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  const srt = readFileSync(out, 'utf8');
  const times = cueTimes(srt);
  assert.equal(times.length, 2, srt);
  assert.equal((srt.match(/red flashes/g) ?? []).length, 1, srt);
  assert.equal((srt.match(/general flashes/g) ?? []).length, 1, srt);
});

test('a dark background failure writes one entry, not a duplicate', () => {
  const file = join(OUT, 'dark-duplicate-flash.gif');
  writeWhiteFlashGif(file);
  const out = join(OUT, 'dark-duplicate-markers.srt');
  const r = runCli([file, '--display', '1024x768', '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  const srt = readFileSync(out, 'utf8');
  assert.equal(cueTimes(srt).length, 1, srt);
  assert.match(r.stderr, /1 failure entry written/);
});

test('a GIF rate outside Resolve rates is written as a 30 fps clock in EDL', () => {
  const file = join(OUT, 'edl-clock-rate.gif');
  writeSmallFlashingGif(file);
  const out = join(OUT, 'edl-clock-rate.edl');
  const r = runCli([file, '--display', '1024x768', '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  const edl = readFileSync(out, 'utf8');
  assert.match(edl, /30 fps timecode used as a clock; the media's rate is 10 fps/);
  assert.match(edl, /Import into a 30 fps timeline/);
  assert.match(edl, /^001  001      V     C        01:00:00:00 /m);
});

test('an incomplete first-frame failure carries the note and the CLI says the screen is incomplete', async () => {
  const file = await writeClip('fail-full-4hz', '.mp4');
  const out = join(OUT, 'partial-markers.edl');
  const r = runCli([file, '--markers', out, '--max-seconds', '1.2']);
  assert.equal(r.code, 1, r.stderr);
  const edl = readFileSync(out, 'utf8');
  assert.equal((edl.match(/^\d{3}  001/gm) ?? []).length, 1, edl);
  assert.match(edl, /^001  001      V     C        01:00:00:00 01:00:00:01 01:00:00:00 01:00:00:01$/m);
  assert.match(edl, /screen incomplete/);
  assert.match(r.stderr, /screen incomplete/);
});

test('SRT times move forward when sound starts before the first picture', () => {
  const file = writeAudioBeforeVideoClip(OUT);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time:format=start_time', '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const meta = JSON.parse(probe.stdout);
  const video = meta.streams.find((x: { codec_type: string }) => x.codec_type === 'video');
  assert.ok(video.start_time - Number(meta.format.start_time) > 0.45, probe.stdout);
  const out = join(OUT, 'audio-before-video.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  const [start] = firstCueTimes(readFileSync(out, 'utf8'));
  assert.ok(Math.abs(start - (failure.start + 0.5)) < 0.05, `${start} != ${failure.start + 0.5}`);
  const first = spawnSync('ffmpeg', ['-v', 'error', '-copyts', '-i', file, '-vf', `subtitles=${out},select='eq(n\,0)'`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1024 * 1024 });
  assert.equal(first.status, 0, String(first.stderr));
  const plain = spawnSync('ffmpeg', ['-v', 'error', '-copyts', '-i', file, '-vf', "select='eq(n\,0)'", '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1024 * 1024 });
  assert.equal(plain.status, 0, String(plain.stderr));
  assert.notDeepEqual(first.stdout, plain.stdout, 'the shifted cue should burn onto the first picture');
});

test('a wrong marker extension is refused before screening starts', () => {
  const output = join(OUT, 'markers.txt');
  const r = runCli(['missing-input.mp4', '--markers', output]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /--markers needs a filename ending in \.srt or \.edl/);
  assert.doesNotMatch(r.stderr, /missing-input\.mp4/);
  assert.equal(existsSync(output), false);
});

test('an input that is not screened leaves its old marker file as it was', () => {
  const output = join(OUT, 'missing-input-markers.srt');
  writeFileSync(output, '');
  const r = runCli(['missing-input.mp4', '--markers', output]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /left as it was/);
  assert.equal(readFileSync(output, 'utf8'), '');
});

test('SRT markers follow real failure times and ffmpeg reads the file back', async () => {
  const file = await writeClip('fail-full-4hz', '.mp4');
  const out = join(OUT, 'fail-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  assert.ok(failure, 'the proof clip should fail');
  const srt = readFileSync(out, 'utf8');
  const [start, end] = firstCueTimes(srt);
  assert.ok(Math.abs(start - failure.start) <= 0.001, `${start} != ${failure.start}`);
  assert.ok(Math.abs(end - failure.end) <= 0.001, `${end} != ${failure.end}`);
  assert.match(srt, /Stillfield fail: general flashes, 4 a second over a large area \(limit 3\)/);
  const readBack = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'srt', '-'], { encoding: 'utf8' });
  assert.equal(readBack.status, 0, readBack.stderr);
  assert.match(readBack.stdout, /,\d{3} --> \d/);
});

test('ffmpeg burns the three marked stretches only inside their cue times', () => {
  const file = writeThreeStretchClip(OUT);
  const out = join(OUT, 'three-stretch-markers.srt');
  const r = runCli([file, '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  const text = readFileSync(out, 'utf8');
  const times = cueTimes(text);
  assert.equal(times.length, 3, text);
  times.forEach(([start, end], index) => {
    const inside = start + Math.min(0.2, (end - start) / 2);
    const next = times[index + 1]?.[0];
    const after = next && next > end + 0.05 ? end + Math.min(0.3, (next - end) / 2) : end + 0.3;
    assert.notDeepEqual(rgbFrame(file, inside, out), rgbFrame(file, inside), `cue ${index + 1} should burn inside`);
    assert.deepEqual(rgbFrame(file, after, out), rgbFrame(file, after), `cue ${index + 1} should be absent after its end`);
  });
});

test('passing and warning-only inputs write empty marker files', async () => {
  for (const [name, clipName] of [['pass', 'pass-full-2hz'], ['warn', 'warn-extended-2.5hz']] as const) {
    const file = await writeClip(clipName, '.gif');
    const out = join(OUT, `${name}-markers.srt`);
    const r = runCli([file, '--markers', out]);
    assert.notEqual(r.code, 2, r.stderr);
    assert.equal(readFileSync(out, 'utf8'), '', name);
    assert.match(r.stderr, /no failure entries written .*\(empty file\)/);
  }
});

test('an incomplete screening says so inside the marker file', async () => {
  const file = await writeClip('fail-full-4hz', '.mp4');
  const out = join(OUT, 'partial-markers.srt');
  const r = runCli([file, '--markers', out, '--max-seconds', '1.2']);
  assert.equal(r.code, 1, r.stderr);
  assert.match(readFileSync(out, 'utf8'), /Stillfield fail: general flashes[^\n]*; screen incomplete; markers cover only the part screened/);
});

test('an incomplete screen with only its note is not called an empty file', async () => {
  const file = await writeClip('pass-full-2hz', '.mp4');
  const out = join(OUT, 'partial-note-only.srt');
  const r = runCli([file, '--markers', out, '--max-seconds', '1']);
  assert.equal(r.code, 2, r.stderr);
  assert.match(readFileSync(out, 'utf8'), /Stillfield note: screen incomplete/);
  assert.doesNotMatch(r.stderr, /empty file/);
});

test('EDL output recognizes 23.976, 29.97 drop frame and 59.94 media', () => {
  for (const [rate, drop] of [['24000/1001', false], ['30000/1001', true], ['60000/1001', true]] as const) {
    const file = writeRateFlashClip(OUT, rate);
    const out = join(OUT, `rate-${rate.replace(/[^a-z0-9]+/gi, '_')}.edl`);
    const r = runCli([file, '--markers', out]);
    assert.equal(r.code, 1, r.stderr);
    const edl = readFileSync(out, 'utf8');
    assert.match(edl, drop ? /FCM: DROP FRAME/ : /FCM: NON-DROP FRAME/, rate);
    assert.match(edl, drop ? /\d\d:\d\d:\d\d;\d\d/ : /\d\d:\d\d:\d\d:\d\d/, rate);
  }
});

test('the first picture time comes from showinfo alone, not from a title, also with coloured logs', () => {
  const file = join(OUT, 'titled-first-picture.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', writeRateFlashClip(OUT, '24'), '-c', 'copy', '-metadata', 'title=test pts_time: 9', file], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const before = process.env.AV_LOG_FORCE_COLOR;
  process.env.AV_LOG_FORCE_COLOR = '1';
  try {
    assert.equal(firstPictureContainerTime(file, probe(file)), 0);
  } finally {
    if (before === undefined) delete process.env.AV_LOG_FORCE_COLOR;
    else process.env.AV_LOG_FORCE_COLOR = before;
  }
});

test('a transport clock of ten hours does not round the shift to the player', () => {
  for (const [start, delay, told] of [[36000.02, 0.12, true], [36000.04, 0.12, true], [36000.08, 0.08, false]] as const) {
    const file = join(OUT, `long-clock-${start}-${delay}.ts`);
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y',
      '-f', 'lavfi', '-i', "color=black:s=240x180:r=25:d=2,negate=enable='mod(floor(n/2),2)'",
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2.6',
      '-filter:v', `setpts=PTS+${Math.round(delay * 25)}`, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-bf', '0', '-c:a', 'mp2',
      '-output_ts_offset', String(start), '-muxdelay', '0', '-f', 'mpegts', file], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const read = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_frames',
      '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file], { encoding: 'utf8' });
    assert.equal(read.status, 0, read.stderr);
    const shift = Number(JSON.parse(read.stdout).frames[0].best_effort_timestamp_time) - fileStart(file);
    assert.equal(shift >= 0.1, told, `made with a shift of ${shift}`);
    const r = runCli([file, '--json']);
    assert.equal(r.code, 1, r.stderr);
    const { presentationOffset } = JSON.parse(r.stdout);
    if (told) assert.ok(Math.abs(presentationOffset - shift) < 0.0011, `${presentationOffset} != ${shift}`);
    else assert.equal(presentationOffset, undefined);
  }
});

test('a video-only MP4 that starts late keeps the wait in the player shift', () => {
  const file = writeRateFlashClip(OUT, '24', 3, 3, true);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.ok(Number(probe.stdout.trim().split('\n')[0]) > 0.1, probe.stdout);
  const out = join(OUT, 'delayed-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  const [start] = firstCueTimes(readFileSync(out, 'utf8'));
  const shift = firstCopytsPictureTime(file);
  assert.ok(shift > 0.1, `video-only MP4 shift ${shift}`);
  const expected = failure.start + shift;
  assert.ok(Math.abs(start - expected) < 0.05, `${start} != ${expected}`);
});

test('a transport stream cut between keyframes starts at its first decodable picture', () => {
  const file = writeCutTransportStream(OUT);
  const streamOffset = streamMinusFileStart(file);
  const firstPicture = firstDecodedSourceTime(file);
  assert.ok(firstPicture > streamOffset + 0.2, `stream ${streamOffset}, first picture ${firstPicture}`);
  const out = join(OUT, 'cut-transport-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  assert.ok(failure, r.stdout);
  const [start] = firstCueTimes(readFileSync(out, 'utf8'));
  const expected = failure.start + exactPresentationShift(file);
  assert.ok(Math.abs(start - expected) < 0.05, `${start} != ${expected}; stream ${streamOffset}, first picture ${firstPicture}`);
});

test('a transport stream with sound first, cut between keyframes, uses the exact decoded-picture shift', () => {
  const file = writeCutTransportStreamWithSound(OUT);
  assert.equal(formatName(file), 'mpegts');
  const streamOffset = streamMinusFileStart(file);
  const firstPicture = firstCopytsPictureTime(file);
  const shift = exactPresentationShift(file);
  assert.ok(streamOffset > 1, `sound should start well before the video stream: ${streamOffset}`);
  assert.ok(firstPicture - fileStart(file) > streamOffset + 0.2, `stream offset ${streamOffset}, exact shift ${shift}`);
  const out = join(OUT, 'sound-cut-transport-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  assert.ok(failure, r.stdout);
  const [start] = firstCueTimes(readFileSync(out, 'utf8'));
  const expected = failure.start + shift;
  assert.ok(Math.abs(start - expected) < 0.05, `${start} != ${expected}; exact shift ${shift}`);
});

test('a program stream with sound first, cut between keyframes, uses the exact decoded-picture shift', () => {
  const file = writeCutProgramStreamWithSound(OUT);
  assert.equal(formatName(file), 'mpeg');
  const streamOffset = streamMinusFileStart(file);
  const firstPicture = firstCopytsPictureTime(file);
  const shift = exactPresentationShift(file);
  assert.ok(streamOffset > 0.4, `sound should start before the video stream: ${streamOffset}`);
  assert.ok(firstPicture - fileStart(file) > streamOffset + 0.04, `stream offset ${streamOffset}, exact shift ${shift}`);
  const out = join(OUT, 'sound-cut-program-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  assert.ok(failure, r.stdout);
  const [start] = firstCueTimes(readFileSync(out, 'utf8'));
  const expected = failure.start + shift;
  assert.ok(Math.abs(start - expected) < 0.05, `${start} != ${expected}; exact shift ${shift}`);
});

test('joined MPEG transport and program streams keep one continuous screening clock', () => {
  for (const kind of ['ts', 'mpg'] as const) {
    const referenceRun = runCli([writeJoinedFlashReference(OUT, kind), '--json']);
    assert.equal(referenceRun.code, 1, `${kind} reference: ${referenceRun.stderr}`);
    const wanted = JSON.parse(referenceRun.stdout);
    const wantedFailure = oneGeneralFailure(wanted);
    for (const [shape, firstOffset, secondOffset] of [
      ['same', 0, 0],
      ['later', 0, 500],
      ['earlier', 500, 0],
    ] as const) {
      const file = writeJoinedFlashContainer(OUT, kind, firstOffset, secondOffset);
      assertJoinedClock(file, shape);
      const out = join(OUT, `joined-${kind}-${shape}.srt`);
      const r = runCli([file, '--markers', out, '--json']);
      assert.equal(r.code, 1, `${kind} ${shape}: ${r.stderr}`);
      const actual = JSON.parse(r.stdout);
      const actualFailure = oneGeneralFailure(actual);
      assert.equal(actual.media.frames, wanted.media.frames, `${kind} ${shape} frame count`);
      for (const key of ['fps', 'duration', 'failSeconds'] as const) {
        const actualNumber = key === 'failSeconds' ? actual.failSeconds : actual.media[key];
        const wantedNumber = key === 'failSeconds' ? wanted.failSeconds : wanted.media[key];
        assert.ok(Math.abs(actualNumber - wantedNumber) < 0.03, `${kind} ${shape} ${key}: ${actualNumber} != ${wantedNumber}`);
      }
      assert.ok(Math.abs((actualFailure.start ?? 0) - (wantedFailure.start ?? 0)) < 0.03, `${kind} ${shape} failure start ${actualFailure.start} != ${wantedFailure.start}`);
      assert.ok(Math.abs((actualFailure.end ?? 0) - (wantedFailure.end ?? 0)) < 0.03, `${kind} ${shape} failure end ${actualFailure.end} != ${wantedFailure.end}`);
      assert.ok(!actual.media.notes.some((x: string) => x.includes('non increasing timestamps')), `${kind} ${shape} nudged frames`);
      const shift = exactPresentationShift(file);
      const [cueStart] = firstCueTimes(readFileSync(out, 'utf8'));
      const expectedCue = (wantedFailure.start ?? 0) + shift;
      assert.ok(Math.abs(cueStart - expectedCue) < 0.05, `${kind} ${shape} cue ${cueStart} != ${expectedCue}`);
    }
  }
});

test('edit list, negative Matroska and wrapped transport starts keep the exact decoded-picture shift', () => {
  for (const [name, file] of [
    ['edit-list', writeEditListTrimmedClip(OUT)],
    ['negative-mkv', writeNegativeOffsetMkvClip(OUT)],
    ['high-ts', writeHighTimestampTransportClip(OUT)],
  ] as const) {
    const out = join(OUT, `${name}-exact-shift.srt`);
    const r = runCli([file, '--markers', out, '--json']);
    assert.equal(r.code, 1, `${name}: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
    assert.ok(failure, `${name}: ${r.stdout}`);
    const [start] = firstCueTimes(readFileSync(out, 'utf8'));
    const expected = failure.start + exactPresentationShift(file);
    assert.ok(Math.abs(start - expected) < 0.05, `${name}: ${start} != ${expected}`);
  }
});

test('variable frame rate times come from the pictures, not the average rate', () => {
  const file = writeDroppedFrameVfrClip(OUT);
  const out = join(OUT, 'vfr-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.notEqual(r.code, 2, r.stderr);
  if (r.code === 1) {
    const report = JSON.parse(r.stdout);
    const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
    const [start, end] = firstCueTimes(readFileSync(out, 'utf8'));
    assert.ok(Math.abs(start - failure.start) <= 0.001);
    assert.ok(Math.abs(end - failure.end) <= 0.001);
  } else {
    assert.equal(readFileSync(out, 'utf8'), '');
  }
});

test('a flashing clip shorter than one second writes a valid empty file', () => {
  const file = writeRateFlashClip(OUT, '24', 0.8);
  const out = join(OUT, 'subsecond-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.wcag231, 'pass');
  assert.match(report.reasons.map((x: { message: string }) => x.message).join(' '), /needs at least 1 s/);
  assert.equal(readFileSync(out, 'utf8'), '');
});

test('a failing stretch at the very end is written without running past the media', () => {
  const file = writeEndFlashClip(OUT);
  const out = join(OUT, 'end-flash-markers.srt');
  const r = runCli([file, '--markers', out, '--json']);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const failure = report.reasons.find((x: { level: string }) => x.level === 'fail');
  assert.ok(failure, 'the end flashing proof clip should fail');
  assert.ok(failure.end > 2.5, `failure end ${failure.end}`);
  assert.ok(failure.end <= report.media.duration, `failure end ${failure.end}, duration ${report.media.duration}`);
  const [start, end] = firstCueTimes(readFileSync(out, 'utf8'));
  assert.ok(Math.abs(start - failure.start) <= 0.001);
  assert.ok(Math.abs(end - failure.end) <= 0.001);
  assert.ok(end <= report.media.duration + 0.001);
});

test('GIF and PNG folder inputs write markers with their own picture times', async () => {
  const gif = await writeClip('fail-full-4hz', '.gif');
  const gifOut = join(OUT, 'gif-markers.srt');
  assert.equal(runCli([gif, '--markers', gifOut]).code, 1);
  assert.match(readFileSync(gifOut, 'utf8'), /,\d{3} --> \d/);

  const folder = writePngFolder('fail-full-4hz');
  const folderOut = join(OUT, 'folder-markers.srt');
  const r = runCli([folder, '--fps', '24', '--markers', folderOut]);
  assert.equal(r.code, 1, r.stderr);
  assert.match(readFileSync(folderOut, 'utf8'), /,\d{3} --> \d/);
});

test('--fix writes markers for the input before filtering, not for the repaired copy', async () => {
  const file = await writeClip('fail-full-4hz', '.gif');
  const fixed = join(OUT, 'marker-fixed.gif');
  const out = join(OUT, 'fix-markers.srt');
  const r = runCli([file, '--fix', '--fix-out', fixed, '--markers', out]);
  assert.equal(r.code, 1, r.stderr);
  assert.match(readFileSync(out, 'utf8'), /Stillfield fail/);
});

test('several inputs write one named marker file for each input, never over one another', async () => {
  const first = await writeClip('fail-full-4hz', '.gif');
  const second = await writeClip('pass-full-2hz', '.gif');
  const given = join(OUT, 'batch-markers.srt');
  const r = runCli([first, second, '--markers', given]);
  assert.equal(r.code, 1, r.stderr);
  const one = join(OUT, 'batch-markers.1.fail-full-4hz.srt');
  const two = join(OUT, 'batch-markers.2.pass-full-2hz.srt');
  assert.equal(existsSync(given), false, 'the batch template itself is not one input output');
  assert.match(readFileSync(one, 'utf8'), /,\d{3} --> \d/);
  assert.equal(readFileSync(two, 'utf8'), '');
  assert.match(r.stderr, /batch-markers\.1\.fail-full-4hz\.srt/);
  assert.match(r.stderr, /batch-markers\.2\.pass-full-2hz\.srt/);
});

test('marker paths join the output overwrite checks', async () => {
  const file = await writeClip('pass-full-2hz', '.gif');
  assert.equal(runCli([file, '--markers', file.replace(/\.gif$/, '.srt')]).code, 0);
  const videoAsSrt = join(OUT, 'input-copy.srt');
  copyFileSync(await writeClip('pass-full-2hz', '.mp4'), videoAsSrt);
  assert.equal(runCli([videoAsSrt, '--markers', videoAsSrt]).code, 2);
  const json = join(OUT, 'same-report.json');
  const r = runCli([file, '--out', json, '--markers', json.replace(/\.json$/, '.srt')]);
  assert.equal(r.code, 0, r.stderr);
  const collision = join(OUT, 'collision.srt');
  assert.equal(runCli([file, '--out', collision, '--markers', collision]).code, 2);
});
