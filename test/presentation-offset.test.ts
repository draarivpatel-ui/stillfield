// Reports for videos whose first picture starts after the file start, and outputs that must stay unchanged otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatMarkers } from '../src/core/markers.ts';
import { probe as probeVideo } from '../src/node/ffmpeg.ts';
import { mp4Structure } from '../src/node/mp4-timing.ts';
import { OUT, runCli, writeClip, writeVideoOnlyLatePictureClip } from './helpers.ts';
import { writeVariableRateClip } from './vfr-media.ts';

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

/** The same late-picture flash in Matroska, written by ffmpeg without changing its muxer name. */
function writeSoundFirstMkvClip(offset = '2', fps = 10, duration = 3): string {
  const tag = `${offset.replace(/\W/g, '_')}-${fps}-${duration}`;
  const file = join(OUT, `presentation-offset-sound-first-${tag}.mkv`);
  if (existsSync(file)) return file;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', offset, '-f', 'lavfi', '-i', `color=black:s=192x128:r=${fps}:d=${duration},drawbox=c=white:t=fill:enable=mod(n\\,2)`,
    '-f', 'lavfi', '-i', `anullsrc=d=${Number(offset) + duration}`,
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/**
 * The round 4 reader's shape: a 7 s Matroska file with sound at 0 and picture at 2 s. Changing the muxer name
 * makes the reader treat the video track's end as file clock time, so the incomplete warning's end is already a player time.
 */
function writeIncompleteLateMkvClip(): string {
  const file = join(OUT, 'presentation-offset-incomplete-late.mkv');
  if (existsSync(file)) return file;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', '2', '-f', 'lavfi', '-i', 'color=black:s=192x128:r=10:d=5,drawbox=c=white:t=fill:enable=mod(n\\,2)',
    '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const bytes = readFileSync(file);
  const muxerName = Buffer.from('Lavf', 'ascii');
  let muxer = bytes.indexOf(muxerName);
  assert.ok(muxer >= 0, 'the muxer name was not found in the test file');
  while (muxer >= 0) {
    bytes[muxer] = 'X'.charCodeAt(0);
    muxer = bytes.indexOf(muxerName, muxer + 1);
  }
  writeFileSync(file, bytes);
  return file;
}

/** A calm video whose sound starts before its first picture, so a pass has no timed reason. */
function writeCalmSoundFirstClip(offset = '2'): string {
  const file = join(OUT, `presentation-offset-calm-${offset.replace(/\W/g, '_')}.mkv`);
  if (existsSync(file)) return file;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', offset, '-f', 'lavfi', '-i', 'color=gray:s=192x128:r=10:d=2',
    '-f', 'lavfi', '-i', `anullsrc=d=${Number(offset) + 2}`,
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/** Twenty fast pictures followed by long holds, with the whole video half a second after the sound. */
function writeVariableRateSoundFirstClip(): string {
  const file = join(OUT, 'presentation-offset-variable-rate.mp4');
  if (existsSync(file)) return file;
  const durations = [...Array(20).fill(100), ...Array(4).fill(4000)];
  const video = writeVariableRateClip(OUT, durations, 'presentation-variable-rate');
  const seconds = durations.reduce((a, b) => a + b, 0) / 1000;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds + 1}`,
    '-itsoffset', '0.5', '-i', video,
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'copy', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

/** Flashing MP4 or MOV in which the sound and the picture both start after zero. */
function writeAllLateClip(ext: 'mp4' | 'mov', videoOffset = '3', soundOffset = '1'): string {
  const file = join(OUT, `presentation-offset-all-late-v${videoOffset}-a${soundOffset}.${ext}`);
  if (existsSync(file)) return file;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', videoOffset, '-f', 'lavfi', '-i', 'color=black:s=192x128:r=10:d=3,drawbox=c=white:t=fill:enable=mod(n\\,2)',
    '-itsoffset', soundOffset, '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

interface TopBox {
  type: string;
  start: number;
  end: number;
}

function topBoxes(b: Buffer): TopBox[] {
  const out: TopBox[] = [];
  let p = 0;
  while (p + 8 <= b.length) {
    let size = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    let head = 8;
    if (size === 1) {
      size = Number(b.readBigUInt64BE(p + 8));
      head = 16;
    } else if (size === 0) size = b.length - p;
    if (size < head || p + size > b.length) break;
    out.push({ type, start: p, end: p + size });
    p += size;
  }
  return out;
}

/** Move a single-track fragmented file's whole decode timeline later by patching every tfdt. */
function shiftTfdt(b: Buffer, seconds: number): Buffer {
  const out = Buffer.from(b);
  const boxes = topBoxes(out);
  const moov = boxes.find((x) => x.type === 'moov');
  assert.ok(moov, 'no moov box');
  const mdhd = out.indexOf('mdhd', moov.start + 8, 'latin1');
  assert.ok(mdhd >= 0 && mdhd < moov.end, 'no mdhd box');
  const version = out[mdhd + 4];
  const timescale = out.readUInt32BE(mdhd + 4 + (version === 1 ? 20 : 12));
  const add = BigInt(Math.round(seconds * timescale));
  let patched = 0;
  for (const box of boxes) {
    if (box.type !== 'moof') continue;
    let p = box.start + 8;
    while (p + 8 <= box.end) {
      const size = out.readUInt32BE(p);
      const type = out.toString('latin1', p + 4, p + 8);
      if (size < 8 || p + size > box.end) break;
      if (type === 'traf') {
        let q = p + 8;
        while (q + 8 <= p + size) {
          const s2 = out.readUInt32BE(q);
          const t2 = out.toString('latin1', q + 4, q + 8);
          if (s2 < 8 || q + s2 > p + size) break;
          if (t2 === 'tfdt') {
            const v = out[q + 8];
            if (v === 0) {
              out.writeUInt32BE((out.readUInt32BE(q + 12) + Number(add)) >>> 0, q + 12);
              patched++;
            } else if (v === 1) {
              out.writeBigUInt64BE(out.readBigUInt64BE(q + 12) + add, q + 12);
              patched++;
            }
          }
          q += s2;
        }
      }
      p += size;
    }
  }
  assert.ok(patched > 0, 'no tfdt box found to patch');
  return out;
}

/** Flashing fragmented MP4 whose one video track starts two seconds after zero. */
function writeFragmentedVideoOnlyLateClip(): string {
  const base = join(OUT, 'presentation-offset-fragmented-base.mp4');
  const file = join(OUT, 'presentation-offset-fragmented-late.mp4');
  if (!existsSync(base)) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=black:s=192x128:r=10:d=3,drawbox=c=white:t=fill:enable=mod(n\\,2)',
      '-fps_mode', 'passthrough', '-c:v', 'libx264', '-bf', '0', '-g', '10', '-pix_fmt', 'yuv420p',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', base], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  if (!existsSync(file)) writeFileSync(file, shiftTfdt(readFileSync(base), 2));
  return file;
}


type FragmentedDurationKind = 'delay-moov' | 'dash-single' | 'bframes';

/** Small five-second fragmented files in the forms ffmpeg writes for delayed media. */
function writeFragmentedDurationClip(kind: FragmentedDurationKind, indexed = false): string {
  const tag = indexed ? '-sidx' : '';
  const file = join(OUT, `fragmented-duration-${kind}${tag}.mp4`);
  if (existsSync(file)) return file;
  const input = 'testsrc=size=160x120:rate=10:duration=5';
  const head = ['-v', 'error', '-y', '-f', 'lavfi', '-i', input,
    '-fps_mode', 'passthrough', '-c:v', 'libx264', '-g', '10', '-pix_fmt', 'yuv420p', '-output_ts_offset', '2'];
  if (kind === 'dash-single') {
    const mpd = join(OUT, `fragmented-duration-${kind}${tag}.mpd`);
    const r = spawnSync('ffmpeg', [...head, '-bf', '0', '-f', 'dash', '-seg_duration', '1', '-single_file', '1', '-single_file_name', `fragmented-duration-${kind}${tag}.mp4`, mpd], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } else {
    const flags = kind === 'delay-moov'
      ? 'frag_keyframe+empty_moov+delay_moov+default_base_moof'
      : 'frag_keyframe+empty_moov+default_base_moof';
    const r = spawnSync('ffmpeg', [...head, '-bf', kind === 'bframes' ? '2' : '0',
      '-movflags', indexed ? `${flags}+dash` : flags, file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.ok(existsSync(file), `ffmpeg did not write ${file}`);
  return file;
}

/** Cut everything after the last complete sidx. The index still promises the fragment that follows it. */
function writeSidxPromisedCutClip(kind: FragmentedDurationKind): string {
  const source = writeFragmentedDurationClip(kind, true);
  const file = join(OUT, `fragmented-duration-${kind}-cut.mp4`);
  if (existsSync(file)) return file;
  const data = readFileSync(source);
  const boxes = topBoxes(data);
  const indexes = boxes.filter((x) => x.type === 'sidx');
  assert.ok(indexes.length >= 2, `${kind}: only ${indexes.length} sidx boxes`);
  writeFileSync(file, data.subarray(0, indexes[indexes.length - 1].end));
  return file;
}

/** Keep the fragment index trailer after cutting the final fragment it names, with no sidx in the file. */
function writeMfraPromisedCutClip(kind: 'delay-moov' | 'bframes'): string {
  const source = writeFragmentedDurationClip(kind);
  const file = join(OUT, `fragmented-duration-${kind}-mfra-cut.mp4`);
  if (existsSync(file)) return file;
  const data = readFileSync(source);
  const boxes = topBoxes(data);
  const indexes = boxes.filter((x) => x.type === 'sidx');
  const moofs = boxes.filter((x) => x.type === 'moof');
  const mfras = boxes.filter((x) => x.type === 'mfra');
  assert.equal(indexes.length, 0, `${kind}: mfra proof is not isolated from sidx`);
  assert.ok(moofs.length >= 2, `${kind}: only ${moofs.length} moof boxes`);
  assert.ok(mfras.length, `${kind}: no mfra box`);
  const mfra = mfras[mfras.length - 1];
  writeFileSync(file, Buffer.concat([data.subarray(0, moofs[moofs.length - 1].start), data.subarray(mfra.start, mfra.end)]));
  return file;
}

function ffprobeStreamDuration(file: string): number {
  const video = probeMeta(file).streams.find((x) => x.codec_type === 'video');
  assert.ok(video?.duration, JSON.stringify(probeMeta(file)));
  return Number(video.duration);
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

/** The elementary H.264 form of the ordinary failing clip, a stream with no container start time. */
async function writeRawH264Clip(): Promise<string> {
  const file = join(OUT, 'presentation-offset-raw.h264');
  if (existsSync(file)) return file;
  const video = await writeClip('fail-full-4hz', '.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

function probeMeta(file: string): { streams: { codec_type: string; start_time?: string; duration?: string; avg_frame_rate?: string }[]; format: { start_time?: string } } {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration,avg_frame_rate:format=start_time', '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  return JSON.parse(probe.stdout);
}

/** ffprobe's independent measure of the delay from the file start to the first video picture. */
function presentationShift(file: string): number {
  const meta = probeMeta(file);
  const video = meta.streams.find((x) => x.codec_type === 'video');
  assert.ok(video, JSON.stringify(meta));
  return Math.max(0, Number(video.start_time) - Number(meta.format.start_time));
}

function streamAndFormatStarts(file: string): { video: number; format: number } {
  const meta = probeMeta(file);
  const video = meta.streams.find((x) => x.codec_type === 'video');
  assert.ok(video, JSON.stringify(meta));
  return { video: Number(video.start_time), format: Number(meta.format.start_time) };
}

function firstSrtCueStart(text: string): number {
  const line = text.split('\n').find((x) => x.includes('-->'));
  assert.ok(line, text);
  const m = /(\d+):(\d+):(\d+),(\d+) -->/.exec(line);
  assert.ok(m, line);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function averageFps(file: string): number {
  const video = probeMeta(file).streams.find((x) => x.codec_type === 'video');
  const rate = video?.avg_frame_rate;
  assert.ok(rate, 'no average video rate');
  const [a, b] = rate.split('/').map(Number);
  return b ? a / b : a;
}

function note(shift: number): string {
  return `The picture starts ${shift.toFixed(2)} s into the file. Add that to this report's times to find them in a player.`;
}

test('a file whose picture starts after its sound keeps screening times and names the shift once', () => {
  const file = writeSoundFirstMkvClip();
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

test('ordinary late MKV and MP4 files keep the shift field and sentence', () => {
  for (const file of [writeVariableRateSoundFirstClip(), writeSoundFirstMkvClip()]) {
    const shift = presentationShift(file);
    assert.ok(shift >= 0.1, `ordinary test file shift ${shift}`);
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 1, jsonRun.stderr);
    const report = JSON.parse(jsonRun.stdout);
    assert.ok(Math.abs(report.presentationOffset - shift) < 0.02, `${file}: ${report.presentationOffset} != ${shift}`);
    const text = runCli([file, '--no-color']);
    assert.equal(text.code, 1, text.stderr);
    assert.ok(text.stdout.includes(note(shift)), `${file}\n${text.stdout}`);
  }
});

test('an incomplete report with a file clock end leaves out the shift field and sentence', () => {
  const file = writeIncompleteLateMkvClip();
  const shift = presentationShift(file);
  assert.ok(shift >= 0.1, `incomplete test file shift ${shift}`);
  const jsonRun = runCli([file, '--json']);
  assert.equal(jsonRun.code, 1, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  const stopped = report.reasons.find((x: { code: string; end?: number; message: string }) => x.code === 'incomplete' && x.end !== undefined);
  assert.ok(stopped, JSON.stringify(report.reasons));
  assert.match(stopped.message, /Decoding stopped early/);
  assert.equal(report.presentationOffset, undefined);
  const text = runCli([file, '--no-color']);
  assert.equal(text.code, 1, text.stderr);
  assert.doesNotMatch(text.stdout, /picture starts .* into the file/);
});

test('JSON and the sentence start together at 0.1 s', () => {
  const belowFile = writeSoundFirstMkvClip('0.0834', 24, 1);
  const belowShift = presentationShift(belowFile);
  assert.ok(belowShift > 0, `below test file shift ${belowShift}`);
  assert.ok(belowShift < 0.1, `below test file shift ${belowShift}`);
  const belowJson = runCli([belowFile, '--json']);
  assert.equal(belowJson.code, 1, belowJson.stderr);
  assert.equal(JSON.parse(belowJson.stdout).presentationOffset, undefined);
  const belowText = runCli([belowFile, '--no-color']);
  assert.equal(belowText.code, 1, belowText.stderr);
  assert.doesNotMatch(belowText.stdout, /picture starts .* into the file/);

  const atFile = writeSoundFirstMkvClip('0.125', 24, 1);
  const atShift = presentationShift(atFile);
  assert.ok(atShift >= 0.1, `at test file shift ${atShift}`);
  const atJson = runCli([atFile, '--json']);
  assert.equal(atJson.code, 1, atJson.stderr);
  assert.ok(Math.abs(JSON.parse(atJson.stdout).presentationOffset - atShift) < 0.02);
  const atText = runCli([atFile, '--no-color']);
  assert.equal(atText.code, 1, atText.stderr);
  assert.ok(atText.stdout.includes(note(atShift)), atText.stdout);
});

test('an MP4 or MOV in which every track starts late counts the wait from zero', () => {
  for (const ext of ['mp4', 'mov'] as const) {
    const file = writeAllLateClip(ext);
    const starts = streamAndFormatStarts(file);
    assert.ok(starts.format > 0.9, `${ext} format start ${starts.format}`);
    assert.ok(starts.video > 2.9, `${ext} video start ${starts.video}`);
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 1, jsonRun.stderr);
    const report = JSON.parse(jsonRun.stdout);
    assert.ok(Math.abs(report.presentationOffset - starts.video) < 0.02, `${ext}: ${report.presentationOffset} != ${starts.video}`);
    const text = runCli([file, '--no-color']);
    assert.equal(text.code, 1, text.stderr);
    assert.ok(text.stdout.includes(note(starts.video)), `${ext}\n${text.stdout}`);
  }
});

test('a silent MP4 whose only track starts late counts the wait in JSON, text and SRT', async () => {
  const file = await writeVideoOnlyLatePictureClip();
  const starts = streamAndFormatStarts(file);
  assert.ok(starts.format > 0.45, `format start ${starts.format}`);
  assert.ok(Math.abs(starts.video - starts.format) < 0.05, `video ${starts.video}, format ${starts.format}`);
  const srt = join(OUT, 'presentation-offset-video-only-late.srt');
  rmSync(srt, { force: true });
  const jsonRun = runCli([file, '--json', '--markers', srt]);
  assert.equal(jsonRun.code, 1, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.ok(Math.abs(report.presentationOffset - starts.video) < 0.02, `${report.presentationOffset} != ${starts.video}`);
  const text = runCli([file, '--no-color']);
  assert.equal(text.code, 1, text.stderr);
  assert.ok(text.stdout.includes(note(starts.video)), text.stdout);
  assert.ok(firstSrtCueStart(readFileSync(srt, 'utf8')) >= starts.video - 0.02, readFileSync(srt, 'utf8'));
});

test('a fragmented MP4 whose only track starts late counts the wait from zero', () => {
  const file = writeFragmentedVideoOnlyLateClip();
  const starts = streamAndFormatStarts(file);
  assert.ok(starts.format > 1.9, `format start ${starts.format}`);
  assert.ok(starts.video > 1.9, `video start ${starts.video}`);
  const jsonRun = runCli([file, '--json']);
  assert.equal(jsonRun.code, 1, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.ok(Math.abs(report.presentationOffset - starts.video) < 0.02, `${report.presentationOffset} != ${starts.video}`);
});

test('a healthy fragmented MP4 keeps its declared media length in every ffmpeg muxer form', () => {
  for (const kind of ['delay-moov', 'dash-single', 'bframes'] as const) {
    const file = writeFragmentedDurationClip(kind);
    const raw = ffprobeStreamDuration(file);
    const info = probeVideo(file);
    assert.ok(info.movDuration !== undefined, `${kind}: no MOV duration`);
    assert.ok(Math.abs(info.movDuration - 5) < 0.02,
      `${kind}: movDuration ${info.movDuration}, ffprobe stream duration ${raw}`);
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 0, `${kind}: ${jsonRun.stderr}`);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.complete, true, `${kind}: ${JSON.stringify(report.reasons)}`);
    assert.ok(Math.abs(report.media.duration - 5) < 0.2, `${kind}: report duration ${report.media.duration}`);
  }
});

test('a fragmented MP4 cut after a sidx promise keeps the ffprobe length and stays incomplete', () => {
  for (const kind of ['delay-moov', 'dash-single', 'bframes'] as const) {
    const file = writeSidxPromisedCutClip(kind);
    const raw = ffprobeStreamDuration(file);
    const info = probeVideo(file);
    assert.ok(info.movDuration !== undefined, `${kind}: no MOV duration`);
    assert.ok(Math.abs(info.movDuration - raw) < 0.02,
      `${kind}: movDuration ${info.movDuration} changed from ffprobe stream duration ${raw}`);
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 2, `${kind}: ${jsonRun.stderr}`);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.complete, false, `${kind}: ${JSON.stringify(report.reasons)}`);
  }
});

test('a fragmented MP4 cut before a fragment its mfra still promises is structurally incomplete', () => {
  for (const kind of ['delay-moov', 'bframes'] as const) {
    const file = writeMfraPromisedCutClip(kind);
    assert.equal(mp4Structure(file).complete, false, `${kind}: mfra promise was not seen`);
    const raw = ffprobeStreamDuration(file);
    const info = probeVideo(file);
    assert.ok(info.movDuration !== undefined, `${kind}: no MOV duration`);
    assert.ok(Math.abs(info.movDuration - raw) < 0.02,
      `${kind}: movDuration ${info.movDuration} changed from ffprobe stream duration ${raw}`);
    const jsonRun = runCli([file, '--json']);
    assert.equal(jsonRun.code, 2, `${kind}: ${jsonRun.stderr}`);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.complete, false, `${kind}: ${JSON.stringify(report.reasons)}`);
  }
});

test('a variable rate picture delay uses the same 0.1 s threshold', () => {
  const file = writeVariableRateSoundFirstClip();
  const shift = presentationShift(file);
  assert.ok(shift > 0.45 && shift < 0.55, `variable-rate test file shift ${shift}`);
  assert.ok(averageFps(file) < 2, `variable-rate test file average rate ${averageFps(file)}`);
  const jsonRun = runCli([file, '--json']);
  assert.equal(jsonRun.code, 1, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.ok(Math.abs(report.presentationOffset - shift) < 0.02, `${report.presentationOffset} != ${shift}`);
  const text = runCli([file, '--no-color']);
  assert.equal(text.code, 1, text.stderr);
  assert.ok(text.stdout.includes(note(shift)), text.stdout);
});

test('a passing report has no field or sentence even when its picture starts late', () => {
  const file = writeCalmSoundFirstClip();
  assert.ok(presentationShift(file) >= 0.1, 'the calm test file should start late');
  const jsonRun = runCli([file, '--json']);
  assert.equal(jsonRun.code, 0, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.equal(report.verdict, 'pass');
  assert.equal(report.presentationOffset, undefined);
  const text = runCli([file, '--no-color']);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /picture starts .* into the file/);
});

function writeCountingFfmpeg(): { countFile: string; env: Record<string, string> } {
  const dir = join(OUT, 'presentation-offset-counting-ffmpeg');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const found = spawnSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  const real = found.stdout.trim();
  assert.ok(real, 'ffmpeg is not on PATH');
  const countFile = join(dir, 'count.txt');
  const wrapper = join(dir, 'ffmpeg');
  writeFileSync(wrapper, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
appendFileSync(process.env.FFMPEG_COUNT, JSON.stringify(process.argv.slice(2)) + '\\n');
const r = spawnSync(process.env.REAL_FFMPEG, process.argv.slice(2), { stdio: 'inherit' });
if (r.error) {
  console.error(r.error.message);
  process.exit(1);
}
process.exit(r.status ?? 1);
`);
  chmodSync(wrapper, 0o755);
  return { countFile, env: { FFMPEG_PATH: wrapper, REAL_FFMPEG: real, FFMPEG_COUNT: countFile } };
}

function ffmpegStarts(countFile: string): number {
  return existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
}

test('a pass starts no extra ffmpeg, and SRT never measures the shift twice', async () => {
  const { countFile, env } = writeCountingFfmpeg();
  const passing = await writeClip('pass-full-2hz', '.mp4');
  const plain = runCli([passing, '--json'], env);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(ffmpegStarts(countFile), 3, readFileSync(countFile, 'utf8'));

  rmSync(countFile, { force: true });
  const srt = join(OUT, 'presentation-offset-counted.srt');
  rmSync(srt, { force: true });
  const marked = runCli([writeSoundFirstClip(), '--json', '--markers', srt], env);
  assert.equal(marked.code, 1, marked.stderr);
  assert.equal(ffmpegStarts(countFile), 4, readFileSync(countFile, 'utf8'));
  assert.match(readFileSync(srt, 'utf8'), /00:00:02,\d{3} --> /);
});

test('a raw h264 EDL is byte for byte the one written without measuring a start time', async () => {
  const file = await writeRawH264Clip();
  const edl = join(OUT, 'presentation-offset-raw.edl');
  rmSync(edl, { force: true });
  const r = runCli([file, '--json', '--markers', edl]);
  assert.equal(r.code, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.presentationOffset, undefined);
  assert.equal(readFileSync(edl, 'utf8'), formatMarkers(report, 'edl'));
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
  const file = writeSoundFirstMkvClip();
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

  const small = writeSoundFirstMkvClip('0.0834', 24, 1);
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
