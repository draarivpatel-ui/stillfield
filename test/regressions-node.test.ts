// Regressions: Node side fixes, through the CLI on real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUT, lastMdat, runCli, writeClip } from './helpers.ts';
import { screenMany } from '../src/node/screen-many.ts';
import { screen } from '../src/node/screen.ts';
import { parseDisplay } from '../src/node/sources.ts';
import { ffmpegVersion, passthroughArgs, probe } from '../src/node/ffmpeg.ts';
import { mp4LastSampleTiming, mp4Structure } from '../src/node/mp4-timing.ts';
import { srgbConverter } from '../src/node/pixels.ts';
import { patchMp4FinalHold } from './vfr-media.ts';
import { decodeGif } from '../src/core/gif.ts';
import { FlashAnalyzer } from '../src/core/analyzer.ts';

const ff = (...a: string[]) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
// these tests stand in for ffmpeg or ffprobe with a #!/bin/sh script, which Windows cannot execute
const noShell = process.platform === 'win32' && 'needs a POSIX shell';
const codes = (rep: { reasons: { code: string }[] }) => rep.reasons.map((x) => x.code).join(', ');
const hash = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
const passingVideo = (file: string) => {
  const r = runCli([file, '--json']);
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(0, 300));
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, true, codes(rep));
  return rep;
};
const incompleteVideo = (file: string) => {
  const r = runCli([file, '--json']);
  assert.equal(r.code, 2, r.stderr + r.stdout.slice(0, 300));
  const rep = JSON.parse(r.stdout);
  assert.ok(rep.schema === 'stillfield/not-screened@1' || rep.complete === false, r.stdout.slice(0, 200));
  return rep;
};

test('--red-floor changes detection of dark red flashes in a video', () => {
  const raw = join(OUT, 'dark-red.rgb');
  const input = join(OUT, 'dark-red.mp4');
  // Alternate black and dark red, like the GIF regression. Encode losslessly so the
  // video pixels stay below the default red floor but above a floor of zero.
  const frames = Buffer.alloc(16 * 16 * 3 * 12);
  for (let i = 1; i < 12; i += 2) {
    for (let p = i * 16 * 16 * 3; p < (i + 1) * 16 * 16 * 3; p += 3) frames[p] = 16;
  }
  writeFileSync(raw, frames);
  ff('-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '16x16', '-r', '10', '-i', raw,
    '-c:v', 'libx264rgb', '-qp', '0', input);

  const normal = runCli([input, '--area', 'frame', '--json']);
  assert.equal(normal.code, 0, normal.stderr);
  const before = JSON.parse(normal.stdout);
  assert.equal(before.complete, true);
  assert.equal(before.wcag231, 'pass');
  assert.equal(before.red.maxFlashesPerSecond, 0);

  const lowered = runCli([input, '--area', 'frame', '--red-floor', '0', '--json']);
  assert.equal(lowered.code, 1, lowered.stderr);
  const after = JSON.parse(lowered.stdout);
  assert.equal(after.complete, true);
  assert.equal(after.wcag231, 'fail');
  assert.equal(after.red.maxFlashesPerSecond, 5);
  assert.equal(after.general.maxFlashesPerSecond, 0);
});

function writeHeldLastFrameMkv(file: string): boolean {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '6',
    '-vf', 'setpts=N+floor(N/2)*8', ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,5)\\,DURATION*60\\,DURATION)'", file], { encoding: 'utf8' });
  if (r.status !== 0) return false;
  const p = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time',
    '-of', 'csv=p=0', file], { encoding: 'utf8' });
  if (p.status !== 0) return false;
  const rows = p.stdout.trim().split('\n').filter(Boolean);
  const last = rows.at(-1)?.split(',').map(Number);
  return !!last && last[1] >= 1.9;
}

test('a Matroska video that holds its last frame is read in full by older ffmpeg', (t) => {
  const input = join(OUT, 'held-last-frame.mkv');
  if (!writeHeldLastFrameMkv(input)) {
    t.skip('this ffmpeg did not write the final Matroska block duration');
    return;
  }
  const r = runCli([input, '--json']);
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(0, 400));
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, true, codes(rep));
  assert.ok(Math.abs(rep.media.duration - 2.7) < 0.02, `duration ${rep.media.duration}`);

  const cut = join(OUT, 'held-last-frame-cut.mkv');
  const buf = readFileSync(input);
  writeFileSync(cut, buf.subarray(0, Math.floor(buf.length / 2)));
  const c = runCli([cut, '--json']);
  assert.equal(c.code, 2, c.stdout.slice(0, 300) + c.stderr);
  const cutReport = JSON.parse(c.stdout);
  assert.ok(cutReport.schema === 'stillfield/not-screened@1' || cutReport.complete === false, c.stdout.slice(0, 300));
});

test('a Matroska video that starts after its audio is read in full by older ffmpeg', (t) => {
  const base = join(OUT, 'unusual-start-audio-base.mkv');
  if (!writeHeldLastFrameMkv(base)) {
    t.skip('this ffmpeg did not write the final Matroska block duration');
    return;
  }
  const input = join(OUT, 'unusual-start-audio.mkv');
  ff('-copyts', '-itsoffset', '10', '-i', base, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=14',
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', input);
  const packets = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time',
    '-of', 'csv=p=0', input], { encoding: 'utf8' });
  assert.equal(packets.status, 0, packets.stderr);
  const rows = packets.stdout.trim().split('\n').filter(Boolean).map((line) => line.split(',').map(Number));
  assert.equal(rows.length, 6);
  assert.ok(Math.abs(rows[0][0] - 10) < 0.1, `video starts at ${rows[0][0]}`);
  assert.ok(rows.at(-1)![1] >= 1.9, `final hold ${rows.at(-1)![1]}`);
  assert.equal(passingVideo(input).media.frames, 6);

  // A browser MediaRecorder writes a streaming WebM: no track DURATION tag and no written length.
  const browserLike = join(OUT, 'browser-recording.webm');
  const wr = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=10', '-frames:v', '30',
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '100k', '-pix_fmt', 'yuv420p', '-f', 'webm', '-'],
    { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(wr.status, 0, String(wr.stderr));
  writeFileSync(browserLike, wr.stdout);
  const browserMeta = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags', '-of', 'json', browserLike], { encoding: 'utf8' });
  assert.equal(browserMeta.status, 0, browserMeta.stderr);
  assert.doesNotMatch(browserMeta.stdout, /"DURATION/);
  passingVideo(browserLike);

  // Only the second video is default; it is the delayed six-frame track players choose.
  const side = join(OUT, 'unusual-start-side-video.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=32x32:r=1', '-frames:v', '3', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', side);
  const dual = join(OUT, 'unusual-start-two-videos.mkv');
  ff('-copyts', '-itsoffset', '10', '-i', base, '-i', side, '-map', '1:v', '-map', '0:v',
    '-disposition:v:0', '0', '-disposition:v:1', 'default', '-c', 'copy', dual);
  const dualInfo = probe(dual);
  assert.equal(dualInfo.streamIndex, 1);
  assert.equal(dualInfo.videoStreams, 2);
  const dualReport = passingVideo(dual);
  assert.equal(dualReport.media.frames, 6);
  assert.ok(Math.abs(dualReport.media.duration - 2.7) < 0.25, `chosen video duration ${dualReport.media.duration}`);

  // Copied writer and statistics metadata cannot prove whether DURATION is a length or an end.
  const copiedTags = join(OUT, 'unusual-start-copied-tags.mkv');
  ff('-i', input, '-map', '0', '-c', 'copy', '-metadata:s:v:0', '_STATISTICS_WRITING_APP=mkvmerge', copiedTags);
  const copiedMeta = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags', '-of', 'json', copiedTags], { encoding: 'utf8' });
  assert.equal(copiedMeta.status, 0, copiedMeta.stderr);
  assert.match(copiedMeta.stdout, /_STATISTICS_WRITING_APP/);
  passingVideo(copiedTags);

  const muxVersion = spawnSync('mkvmerge', ['--version'], { encoding: 'utf8' });
  const hasMkvmerge = (muxVersion.error as { code?: string } | undefined)?.code !== 'ENOENT';
  if (!hasMkvmerge) t.diagnostic('mkvmerge is unavailable; its cases are not run');
  else assert.equal(muxVersion.status, 0, muxVersion.stderr);
  const mux = (out: string, args: string[]) => {
    if (!hasMkvmerge) return;
    const r = spawnSync('mkvmerge', ['-o', out, ...args, input], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const merged = join(OUT, 'unusual-start-mkvmerge.mkv');
  const noGlobal = join(OUT, 'unusual-start-mkvmerge-no-global.mkv');
  mux(merged, []);
  mux(noGlobal, ['--no-global-tags']);
  if (hasMkvmerge) {
    passingVideo(merged);
    passingVideo(noGlobal);
    const copied = join(OUT, 'unusual-start-ffmpeg-after-mkvmerge.mkv');
    ff('-i', merged, '-map', '0', '-c', 'copy', copied);
    passingVideo(copied);
  }

  // Repair uses the same video without sound, so AAC priming does not move the container origin.
  const videoOnly = join(OUT, 'unusual-start-video-only.mkv');
  ff('-copyts', '-itsoffset', '10', '-i', base, '-map', '0:v', '-c:v', 'copy', videoOnly);
  const output = join(OUT, 'unusual-start-video-only.reduced.mkv');
  const fixed = runCli([videoOnly, '--fix', '--fix-out', output, '--json']);
  assert.equal(fixed.code, 0, fixed.stderr + fixed.stdout.slice(0, 400));
  const packetTimes = (file: string) => {
    const p = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    return p.stdout.trim().split('\n').map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  };
  const before = packetTimes(videoOnly);
  const after = packetTimes(output);
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i++) {
    assert.ok(Math.abs(after[i] - before[i]) < 0.001, `frame ${i}: ${before[i]} became ${after[i]}`);
  }

  // A long copy exercises the same end interpretation beyond a few frames.
  const long = join(OUT, 'unusual-start-long.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=3', '-frames:v', '300', '-vf', 'setpts=10/TB+N',
    ...passthroughArgs(), '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,299)\\,DURATION*6\\,DURATION)'", long);
  passingVideo(long);
  if (hasMkvmerge) {
    const longMerged = join(OUT, 'unusual-start-long-mkvmerge.mkv');
    const muxLong = spawnSync('mkvmerge', ['-o', longMerged, long], { encoding: 'utf8' });
    assert.equal(muxLong.status, 0, muxLong.stderr);
    passingVideo(longMerged);
  }
});

test('a transparent VP9 WebM with Opus and a late start is read in full', () => {
  const alpha = join(OUT, 'unusual-start-alpha-opus.webm');
  ff('-copyts', '-itsoffset', '10', '-f', 'lavfi', '-i', 'color=c=black@0.5:s=64x64:r=10:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3', '-map', '0:v', '-map', '1:a',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-c:a', 'libopus', alpha);
  const meta = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags=alpha_mode', '-of', 'json', alpha], { encoding: 'utf8' });
  assert.equal(meta.status, 0, meta.stderr);
  assert.match(meta.stdout, /"alpha_mode":\s*"1"/);
  assert.equal(passingVideo(alpha).media.frames, 20);
});

test('zero-filled Matroska holes and prefix cuts stay incomplete', (t) => {
  const source = join(OUT, 'mkv-hole-source.mkv');
  ff('-copyts', '-itsoffset', '10', '-f', 'lavfi', '-i', 'testsrc2=s=48x32:r=4:d=20',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=33', '-map', '0:v', '-map', '1:a', ...passthroughArgs(),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '4', '-c:a', 'pcm_s16le', source);
  const version = spawnSync('mkvmerge', ['--version'], { encoding: 'utf8' });
  if ((version.error as { code?: string } | undefined)?.code === 'ENOENT') {
    t.skip('mkvmerge is unavailable');
    return;
  }
  assert.equal(version.status, 0, version.stderr);
  const joined = join(OUT, 'mkv-hole-joined.mkv');
  const noGlobal = join(OUT, 'mkv-hole-noglobal.mkv');
  for (const [out, extra] of [[joined, []], [noGlobal, ['--no-global-tags']]] as const) {
    const mux = spawnSync('mkvmerge', ['-o', out, ...extra, source], { encoding: 'utf8' });
    assert.equal(mux.status, 0, mux.stderr);
  }
  const parents = [source, joined, noGlobal];
  for (const file of parents) passingVideo(file);

  const zeroRange = (file: string, out: string, from: number, to: number) => {
    const original = readFileSync(file);
    const damaged = Buffer.from(original);
    const lo = Math.floor((original.length * from) / 100 / 4096) * 4096;
    const hi = Math.floor((original.length * to) / 100 / 4096) * 4096;
    damaged.fill(0, lo, hi);
    writeFileSync(out, damaged);
  };
  const holes: [string, string, number, number][] = [
    ['end', joined, 75, 95],
    ['middle-source', source, 50, 75],
    ['middle-noglobal', noGlobal, 50, 75],
  ];
  for (const [name, file, from, to] of holes) {
    const out = join(OUT, `mkv-${name}.mkv`);
    zeroRange(file, out, from, to);
    const rep = incompleteVideo(out);
    if (name === 'end') assert.match(JSON.stringify(rep.reasons), /invalid as first byte of an EBML number/i);
  }

  for (const [i, file] of parents.entries()) {
    const original = readFileSync(file);
    for (const pct of [30, 60, 90, 99]) {
      const out = join(OUT, `mkv-prefix-${i}-${pct}.mkv`);
      writeFileSync(out, original.subarray(0, Math.floor((original.length * pct) / 100)));
      incompleteVideo(out);
    }
  }
});

test('a variable frame rate video that holds its last frame for 4 s is read in full, not truncated', () => {
  // 60 frames at 30 fps, then the last frame's own duration set to 4 s (as screen recorders write a final hold)
  const cfr = join(OUT, 'vfr-base.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=320x240:r=30', '-t', '2', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', cfr);
  const held = join(OUT, 'vfr-held.mp4');
  ff('-i', cfr, '-c', 'copy', '-bsf:v', "setts=duration='if(eq(N\\,59)\\,DURATION*120\\,DURATION)'", held);
  const r = runCli([held, '--json']);
  const rep = JSON.parse(r.stdout);
  assert.ok(!rep.reasons.some((x: { code: string }) => x.code === 'incomplete'), codes(rep) + ' ' + JSON.stringify(rep.reasons));
  assert.equal(rep.complete, true);
  assert.equal(rep.media.duration, 5.967);
  assert.equal(rep.media.fps, 10.056);
  assert.equal(r.code, 0, r.stderr);
  const longer = runCli([held, '--json', '--max-seconds', '10']);
  assert.equal(longer.code, 0, longer.stderr + longer.stdout.slice(0, 300));
  assert.deepEqual(JSON.parse(longer.stdout), rep);
  const shorter = runCli([held, '--json', '--max-seconds', '1']);
  assert.equal(shorter.code, 2, shorter.stderr);
  assert.equal(JSON.parse(shorter.stdout).complete, false);
  assert.ok(JSON.parse(shorter.stdout).reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /length limit/.test(x.message)));
  // and the same file cut in half is still caught
  const cut = join(OUT, 'vfr-held-cut.mp4');
  ff('-i', held, '-c', 'copy', '-movflags', '+faststart', join(OUT, 'vfr-held-fs.mp4'));
  const buf = readFileSync(join(OUT, 'vfr-held-fs.mp4'));
  writeFileSync(cut, buf.subarray(0, Math.floor(buf.length / 2)));
  const c = runCli([cut, '--json']);
  assert.equal(c.code, 2, c.stdout.slice(0, 300) + c.stderr);
  assert.equal(JSON.parse(c.stdout).complete, false);
});

function videoTimes(file: string): { frames: number[]; duration: number } {
  const p = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'frame=best_effort_timestamp_time:stream=duration:format=duration', '-of', 'json', file,
  ], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const info = JSON.parse(p.stdout);
  return {
    frames: info.frames.map((frame: { best_effort_timestamp_time: string }) => Number(frame.best_effort_timestamp_time)),
    duration: Number(info.streams[0].duration ?? info.format.duration),
  };
}

const timingCases = [
  { rate: 'variable', ext: 'mp4' },
  { rate: 'constant', ext: 'mp4' },
  { rate: 'variable', ext: 'mkv' },
  { rate: 'coarse-clock variable', ext: 'mp4' },
] as const;

for (const { rate, ext } of timingCases) {
  test(`--fix preserves ${rate} frame times and video duration in ${ext}`, () => {
    const input = join(OUT, `fix-${rate}-rate-for-${ext}.mp4`);
    const out = join(OUT, `fix-${rate}-rate.reduced.${ext}`);
    const coarse = rate === 'coarse-clock variable';
    const variable = rate === 'variable';
    const filter = coarse ? ['-vf', 'setpts=N+gte(N\\,2)'] : variable ? ['-vf', 'setpts=N+floor(N/2)*8'] : [];
    ff('-f', 'lavfi', '-i', `testsrc=s=64x64:r=${coarse ? 10 : 30}`, '-frames:v', '6', ...filter,
      ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
      ...(variable ? ['-bsf:v', "setts=duration='if(eq(N\\,5)\\,4\\,DURATION)'"] : []),
      ...(coarse ? ['-video_track_timescale', '10'] : []), input);
    const before = videoTimes(input);
    assert.equal(before.frames.length, 6);
    const thirdFrame = coarse ? 0.3 : (variable ? 10 : 2) / 30;
    assert.ok(Math.abs(before.frames[2] - thirdFrame) < 0.0001);
    const run = runCli([input, '--fix', '--fix-out', out, '--json']);
    assert.equal(run.code, 0, run.stderr);
    const after = videoTimes(out);
    assert.equal(after.frames.length, before.frames.length);
    // FFmpeg's Matroska output muxer stores times on a millisecond grid.
    const tolerance = ext === 'mkv' ? 0.00051 : 0.0001;
    for (let i = 0; i < before.frames.length; i++) {
      assert.ok(Math.abs(after.frames[i] - before.frames[i]) < tolerance,
        `frame ${i}: expected ${before.frames[i]}, got ${after.frames[i]}`);
    }
    assert.ok(Math.abs(after.duration - before.duration) < (ext === 'mkv' ? 0.001 : 0.0001),
      `duration: expected ${before.duration}, got ${after.duration}`);
  });
}

test('--fix keeps the start offset between the video and a silent audio track', async () => {
  const video = await writeClip('pass-slow-fade', '.mp4');
  const input = join(OUT, 'fix-delayed-video.mp4');
  const output = join(OUT, 'fix-delayed-video.reduced.mp4');
  ff('-itsoffset', '0.2', '-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3',
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', input);
  const offset = (file: string) => {
    const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', file],
      { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    const streams: { codec_type: string; start_time: string }[] = JSON.parse(p.stdout).streams;
    const video = streams.find((stream) => stream.codec_type === 'video');
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    assert.ok(video && audio, 'expected both video and audio streams');
    return Number(video.start_time) - Number(audio.start_time);
  };
  assert.ok(Math.abs(offset(input) - 0.2) < 0.001);
  const run = runCli([input, '--fix', '--fix-out', output, '--json']);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(Math.abs(offset(output) - offset(input)) < 0.001, `output offset: ${offset(output)}`);
});

for (const delay of [0, 0.2, 1]) {
  test(`--fix keeps a 2 s final video hold with an audio lead of ${delay} s`, () => {
    const base = join(OUT, `hold-base-${delay}.mp4`);
    const input = join(OUT, `hold-delay-${delay}.mp4`);
    const output = join(OUT, `hold-delay-${delay}.reduced.mp4`);
    ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '6', '-vf', 'setpts=N+floor(N/2)*8',
      ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', base);
    ff('-itsoffset', String(delay), '-i', base, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=4',
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac',
      '-bsf:v', "setts=duration='if(eq(N\\,5)\\,DURATION*60\\,DURATION)'", input);

    const run = runCli([input, '--fix', '--fix-out', output, '--json']);
    assert.equal(run.code, 0, run.stderr);
    const before = videoTimes(input);
    const after = videoTimes(output);
    assert.equal(before.frames.length, 6);
    assert.equal(after.frames.length, 6);
    for (let i = 0; i < before.frames.length; i++) {
      assert.ok(Math.abs(after.frames[i] - before.frames[i]) < 0.0001, `frame ${i}`);
    }
    // For a delayed track, ffprobe can shorten the last packet it reports. Use the stream length.
    const hold = after.duration - (after.frames[5] - after.frames[0]);
    const warning = /final video frame may be held for less time/;
    if ((ffmpegVersion()?.[0] ?? 7) < 7 && hold < 1.9999) {
      assert.match(run.stderr, warning);
    } else {
      assert.ok(Math.abs(hold - 2) < 0.0001, `expected a 2 s hold, got ${hold} s`);
      assert.doesNotMatch(run.stderr, warning);
    }
    assert.equal(JSON.parse(run.stdout).after.complete, true);
  });
}

const unusualStartCases = [
  { name: 'video starting 0.001 s after audio', kind: 'delay-001', frames: 6, keepAbsStart: true },
  { name: 'video starting 3.7 s after audio with a 2 s final hold', kind: 'delay-37', frames: 8, keepAbsStart: true },
  { name: 'video whose first timestamp is 5 s', kind: 'start-5s', frames: 8, keepAbsStart: false },
  { name: 'fragmented MP4 with empty_moov and uneven frame times', kind: 'frag-empty', frames: 8, keepAbsStart: true },
  { name: 'multi-fragment MP4 with uneven frame times', kind: 'frag-multi', frames: 30, keepAbsStart: true },
] as const;

for (const tc of unusualStartCases) {
  test(`screens as complete and --fix keeps frame times for ${tc.name}`, () => {
    const input = join(OUT, `unusual-${tc.kind}.mp4`);
    const output = join(OUT, `unusual-${tc.kind}.reduced.mp4`);
    if (tc.kind === 'delay-001' || tc.kind === 'delay-37' || tc.kind === 'frag-empty') {
      const base = join(OUT, `unusual-${tc.kind}-base.mp4`);
      ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', String(tc.frames), '-vf', 'setpts=N+floor(N/2)*8',
        ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', base);
      const last = tc.frames - 1;
      if (tc.kind === 'frag-empty') {
        ff('-i', base, '-c:v', 'copy',
          '-bsf:v', `setts=duration='if(eq(N\\,${last})\\,DURATION*60\\,DURATION)'`,
          '-movflags', 'frag_keyframe+empty_moov', input);
      } else {
        const delay = tc.kind === 'delay-001' ? '0.001' : '3.7';
        const audioDur = tc.kind === 'delay-001' ? '4' : '8';
        ff('-itsoffset', delay, '-i', base, '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=mono:d=${audioDur}`,
          '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac',
          ...(tc.kind === 'delay-001' ? ['-video_track_timescale', '1000'] : []),
          '-bsf:v', `setts=duration='if(eq(N\\,${last})\\,DURATION*60\\,DURATION)'`, input);
      }
    } else if (tc.kind === 'start-5s') {
      ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '8', '-vf', 'setpts=5/TB+N+floor(N/2)*8',
        ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-bsf:v', "setts=duration='if(eq(N\\,7)\\,DURATION*60\\,DURATION)'", input);
      patchMp4FinalHold(input, 2);
    } else {
      ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '30', '-vf', 'setpts=N+floor(N/5)*15',
        ...passthroughArgs(), '-c:v', 'libx264', '-g', '10', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-bsf:v', "setts=duration='if(eq(N\\,29)\\,DURATION*60\\,DURATION)'",
        '-movflags', 'frag_keyframe', input);
    }

    const screenRun = runCli([input, '--json']);
    assert.equal(screenRun.code, 0, screenRun.stdout.slice(0, 400) + screenRun.stderr);
    const screened = JSON.parse(screenRun.stdout);
    assert.equal(screened.complete, true, codes(screened));
    // An unused length limit must keep the same final frame hold, including on older ffmpeg demuxers.
    const capped = runCli([input, '--json', '--max-seconds', '20']);
    assert.equal(capped.code, 0, capped.stdout.slice(0, 400) + capped.stderr);
    assert.deepEqual(JSON.parse(capped.stdout), screened);

    const run = runCli([input, '--fix', '--fix-out', output, '--json']);
    assert.equal(run.code, 0, run.stdout.slice(0, 400) + run.stderr);
    const fixRep = JSON.parse(run.stdout);
    assert.equal(fixRep.before.complete, true);
    assert.equal(fixRep.after.complete, true);

    const before = videoTimes(input);
    const after = videoTimes(output);
    assert.equal(before.frames.length, tc.frames);
    assert.equal(after.frames.length, before.frames.length);
    for (let i = 0; i < before.frames.length; i++) {
      const expected = tc.keepAbsStart ? before.frames[i] : before.frames[i] - before.frames[0];
      const actual = tc.keepAbsStart ? after.frames[i] : after.frames[i] - after.frames[0];
      assert.ok(Math.abs(actual - expected) < 0.001, `frame ${i}: expected ${expected}, got ${actual}`);
    }
    const hold = after.duration - (after.frames[after.frames.length - 1] - after.frames[0]);
    const warning = /final video frame may be held for less time/;
    if ((ffmpegVersion()?.[0] ?? 7) < 7 && hold < 1.999) {
      assert.match(run.stderr, warning);
    } else {
      assert.ok(Math.abs(after.duration - before.duration) < 0.001, `duration: expected ${before.duration}, got ${after.duration}`);
      assert.doesNotMatch(run.stderr, warning);
    }
  });
}

test('an MP4 whose final picture has zero length is incomplete when ffmpeg passes times through', () => {
  const raw = join(OUT, 'last-zero-flash.gray');
  const input = join(OUT, 'last-zero-flash.mp4');
  const width = 64;
  const height = 64;
  const frames = 75;
  const changesAt = [10, 20, 30, 40, 50, 60, 74];
  const pixels = Buffer.alloc(width * height * frames);
  for (let i = 0; i < frames; i++) {
    const changes = changesAt.filter((x) => x <= i).length;
    pixels.fill(changes % 2 ? 230 : 15, i * width * height, (i + 1) * width * height);
  }
  writeFileSync(raw, pixels);
  // Uneven presentation times make ffmpeg's passthrough decode drop a final packet whose length is zero.
  // The bitstream filter first gives that packet a distinct nonzero length; patching it to zero with the
  // durations made to agree gives the exact sample-table shape ffmpeg 7.1 writes when it does not know it.
  ff('-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${width}x${height}`, '-r', '30', '-i', raw,
    '-vf', 'setpts=PTS+if(gte(N\\,37)\\,0.05/TB\\,0)', ...passthroughArgs(),
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '90000',
    '-bsf:v', "setts=duration='if(eq(N\\,74)\\,DURATION*2\\,DURATION)'", input);
  patchMp4FinalHold(input, 0);

  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', input], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), '75');
  const r = runCli([input, '--display', '64x64', '--area', 'frame', '--json']);
  assert.equal(r.code, 2, r.stdout.slice(0, 400) + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.media.frames, 74, 'ffmpeg passthrough reads every picture but the zero length final one');
  assert.equal(rep.complete, false, codes(rep));
  assert.ok(rep.reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /zero/.test(x.message) && /75/.test(x.message) && /74/.test(x.message)), JSON.stringify(rep.reasons));
});

const scanTopBoxes = (buf: Buffer): { type: string; start: number; end: number }[] => {
  const out: { type: string; start: number; end: number }[] = [];
  let pos = 0;
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let head = 8;
    if (size === 1) {
      if (pos + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      head = 16;
    } else if (size === 0) size = buf.length - pos;
    if (size < head || pos + size > buf.length) break;
    out.push({ type, start: pos, end: pos + size });
    pos += size;
  }
  return out;
};

test('a fragmented MP4 cut after a moof and before its mdat header is incomplete', () => {
  const input = join(OUT, 'frag-moof-cut-source.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '1', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '30000', '-movflags', 'frag_every_frame+empty_moov+default_base_moof', input);
  assert.equal(JSON.parse(runCli([input, '--display', '64x64', '--json']).stdout).complete, true, 'the whole file should be complete');
  const buf = readFileSync(input);
  const boxes = scanTopBoxes(buf);
  const moof = boxes.filter((x) => x.type === 'moof').at(-1);
  assert.ok(moof, 'the fragmented file should have a moof box');
  const next = boxes.find((x) => x.start === moof.end);
  assert.equal(next?.type, 'mdat', 'the last moof should be followed by its mdat');

  for (const tail of [0, 7]) {
    const cut = join(OUT, `frag-moof-cut-${tail}.mp4`);
    writeFileSync(cut, buf.subarray(0, moof.end + tail));
    assert.equal(mp4Structure(cut).complete, false, `tail ${tail}: the moof names media data that is not there`);
    const r = runCli([cut, '--display', '64x64', '--json']);
    assert.equal(r.code, 2, `tail ${tail}: ${r.stdout.slice(0, 300)}${r.stderr}`);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.complete, false, `tail ${tail}: ${codes(rep)}`);
    assert.ok(rep.reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /end of this video file is missing/.test(x.message)), `tail ${tail}: ${JSON.stringify(rep.reasons)}`);
  }
});

test('a fragmented MP4 with external data references is not named as missing its end', () => {
  const input = join(OUT, 'frag-dref-source.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '12',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '1', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '30000', '-movflags', 'frag_every_frame+empty_moov+default_base_moof', input);
  const buf = readFileSync(input);
  const boxes = scanTopBoxes(buf);
  const moof = boxes.filter((x) => x.type === 'moof').at(-1);
  assert.ok(moof, 'the fragmented file should have a moof box');

  const cut = join(OUT, 'frag-dref-cut.mp4');
  writeFileSync(cut, buf.subarray(0, moof.end));
  assert.equal(mp4Structure(cut).complete, false, 'the local cut control should prove media bytes missing');

  const external = Buffer.from(buf.subarray(0, moof.end));
  const dref = external.indexOf(Buffer.from('dref', 'latin1'));
  assert.notEqual(dref, -1, 'the fragmented file should have a data reference table');
  const url = external.indexOf(Buffer.from('url ', 'latin1'), dref);
  assert.notEqual(url, -1, 'the data reference table should have a url entry');
  assert.ok(url >= 4 && external.readUInt32BE(url - 4) >= 12, 'the url entry should have room for its flags');
  assert.equal(external[url + 7], 1, 'the writer should mark its data reference self-contained');
  external[url + 7] = 0;
  const externalFile = join(OUT, 'frag-dref-external.mp4');
  writeFileSync(externalFile, external);
  assert.equal(mp4Structure(externalFile).complete, true, 'bytes in another file cannot prove this file is cut');

  // QuickTime gives an alis entry the same version and flags shape, but this proof accepts only url
  // and urn entries. Another entry type proves nothing in either direction, so the local cut proof runs.
  for (const flag of [1, 0]) {
    const alias = Buffer.from(buf.subarray(0, moof.end));
    alias.write('alis', url, 4, 'latin1');
    alias[url + 7] = flag;
    const aliasFile = join(OUT, `frag-dref-alis-${flag}.mp4`);
    writeFileSync(aliasFile, alias);
    assert.equal(mp4Structure(aliasFile).complete, false, `alis flag ${flag}: another reference type must not suppress the local proof`);
  }
});

test('truncated delayed and fragmented MP4s at 50, 90 and 99 percent still end as incomplete', () => {
  const longBase = join(OUT, 'trunc-unusual-base.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=160x120:r=30', '-t', '6', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', longBase);
  const delayed = join(OUT, 'trunc-unusual-delayed.mp4');
  ff('-itsoffset', '3.7', '-i', longBase, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=10',
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', delayed);
  const frag = join(OUT, 'trunc-unusual-frag.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=160x120:r=30', '-frames:v', '90', '-vf', 'setpts=N+floor(N/10)*5',
    ...passthroughArgs(), '-c:v', 'libx264', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,89)\\,DURATION*60\\,DURATION)'",
    '-movflags', 'frag_keyframe+empty_moov', frag);

  for (const [label, src] of [['delayed', delayed], ['fragmented', frag]] as const) {
    assert.equal(JSON.parse(runCli([src, '--display', '64x64', '--json']).stdout).complete, true, `${label} full file should be complete`);
    const buf = readFileSync(src);
    for (const pct of [50, 90, 99]) {
      const cut = join(OUT, `trunc-unusual-${label}-${pct}.mp4`);
      writeFileSync(cut, buf.subarray(0, Math.floor((buf.length * pct) / 100)));
      assert.equal(mp4LastSampleTiming(cut), null, `${label} ${pct}% should fail MP4 box completeness`);
      const r = runCli([cut, '--display', '64x64', '--json']);
      assert.equal(r.code, 2, `${label} ${pct}%: ${r.stdout.slice(0, 300) + r.stderr}`);
      assert.equal(JSON.parse(r.stdout).complete, false, `${label} ${pct}% must be incomplete`);
    }
  }
});

test('a fragmented MP4 cut mid fragment still gets the length check (its frame count covers one fragment only)', async () => {
  const calm = join(OUT, 'frag-calm.mp4');
  ff('-stream_loop', '2', '-i', await writeClip('pass-slow-fade', '.mp4'), '-c', 'copy', '-movflags', 'frag_keyframe', '-frag_duration', '1000000', calm);
  const cut = join(OUT, 'frag-calm-cut.mp4');
  const buf = readFileSync(calm);
  writeFileSync(cut, buf.subarray(0, Math.floor(buf.length / 2)));
  const rep = JSON.parse(runCli([cut, '--json']).stdout);
  assert.equal(rep.complete, false);
  assert.ok(rep.reasons.some((x: { message: string }) => /Decoding stopped early/.test(x.message)), JSON.stringify(rep.reasons));
});

test('a fragmented MP4 that ends inside a box is incomplete even when the shown video track is whole', () => {
  const input = join(OUT, 'frag-two-track-structure.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30',
    '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=30',
    '-frames:v', '96', '-map', '0:v', '-map', '1:v',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '30000', '-movflags', 'frag_keyframe+empty_moov', '-frag_duration', '1000000', input);
  assert.equal(JSON.parse(runCli([input, '--display', '64x64', '--json']).stdout).complete, true, 'the whole file should be complete');

  const buf = readFileSync(input);
  const last = lastMdat(buf);
  assert.ok(last, 'the fragmented file should have an mdat box');
  const cut = join(OUT, 'frag-two-track-structure-cut.mp4');
  const cutAt = Math.floor((last.start + 8 + last.end) / 2);
  writeFileSync(cut, buf.subarray(0, cutAt));
  assert.equal(mp4LastSampleTiming(cut), null, 'the cut file should fail MP4 box completeness');

  const r = runCli([cut, '--display', '64x64', '--json']);
  assert.equal(r.code, 2, r.stdout.slice(0, 300) + r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.complete, false, codes(rep));
  assert.ok(rep.reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /end of this video file is missing/.test(x.message)), JSON.stringify(rep.reasons));
});


test('only a known fragmented MP4 box header proves that the file ends inside a box', () => {
  const input = join(OUT, 'frag-box-proof-clean.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '30000', '-movflags', 'frag_keyframe+empty_moov', input);
  const buf = readFileSync(input);
  const withTail = (name: string, tail: Buffer) => {
    const file = join(OUT, `frag-box-proof-${name}.mp4`);
    writeFileSync(file, Buffer.concat([buf, tail]));
    return mp4Structure(file);
  };
  const shortBox = (type: string, size = 100) => {
    const tail = Buffer.alloc(9);
    tail.writeUInt32BE(size, 0);
    tail.write(type, 4, 4, 'latin1');
    return tail;
  };

  for (const type of ['moof', 'mdat']) {
    assert.equal(withTail(`cut-${type}`, shortBox(type)).complete, false, `${type} should prove a cut`);
  }
  assert.equal(withTail('wrong-sized-free', shortBox('free')).complete, true, 'a free box says nothing about pictures');
  const large = Buffer.alloc(17);
  large.writeUInt32BE(1, 0);
  large.write('mdat', 4, 4, 'latin1');
  large.writeBigUInt64BE(100n, 8);
  assert.equal(withTail('cut-large-mdat', large).complete, false, 'a 64 bit mdat size should prove a cut');

  assert.equal(withTail('unknown-type', shortBox('zzzz')).complete, true, 'an unknown type should say nothing');
  const small = Buffer.alloc(9);
  small.writeUInt32BE(4, 0);
  small.write('mdat', 4, 4, 'latin1');
  assert.equal(withTail('small-size', small).complete, true, 'a size smaller than its header should say nothing');
  assert.equal(withTail('four-zero', Buffer.alloc(4)).complete, true, 'fewer than 8 bytes should say nothing');
  assert.equal(withTail('zero-512', Buffer.alloc(512)).complete, true, 'a size zero box reaches the end');
});

test('bytes after the last box of a healthy fragmented MP4 do not prove a cut', () => {
  const input = join(OUT, 'frag-tail-clean.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '60',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '30000', '-movflags', 'frag_keyframe+empty_moov', '-frag_duration', '1000000', input);
  assert.equal(JSON.parse(runCli([input, '--display', '64x64', '--json']).stdout).complete, true, 'the whole file should be complete');
  const buf = readFileSync(input);
  const wrongFree = Buffer.alloc(8);
  wrongFree.writeUInt32BE(100, 0);
  wrongFree.write('free', 4, 4, 'latin1');
  const endings: [string, Buffer][] = [
    ['four zero bytes', Buffer.alloc(4)],
    ['512 zero bytes', Buffer.alloc(512)],
    ['an ID3v1 tag', Buffer.concat([Buffer.from('TAG', 'latin1'), Buffer.alloc(125)])],
    ['a free box with a wrong size', wrongFree],
    ['appended text', Buffer.from('a note appended by a tool', 'latin1')],
  ];
  for (const [name, tail] of endings) {
    const file = join(OUT, `frag-tail-${tail.length}-${name.includes('text') ? 'text' : name.includes('ID3') ? 'id3' : name.includes('free') ? 'free' : 'zero'}.mp4`);
    writeFileSync(file, Buffer.concat([buf, tail]));
    const r = runCli([file, '--display', '64x64', '--json']);
    assert.equal(r.code, 0, `${name}: ${r.stdout.slice(0, 300)}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).complete, true, `${name}: ${codes(JSON.parse(r.stdout))}`);
  }
});


test('healthy ordinary MP4 box layouts are complete', () => {
  const input = join(OUT, 'healthy-layout-moov-end.mp4');
  ff('-f', 'lavfi', '-i', 'color=black:s=64x64:r=30:d=1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-pix_fmt', 'yuv420p', input);
  const ordinary = readFileSync(input);
  assert.equal(scanTopBoxes(ordinary).at(-1)?.type, 'moov', 'this ordinary MP4 should have its moov at the end');
  assert.equal(mp4Structure(input).complete, true, 'a moov at the end is a healthy ordinary layout');
  let r = runCli([input, '--display', '64x64', '--json']);
  assert.equal(r.code, 0, r.stdout.slice(0, 300) + r.stderr);
  assert.equal(JSON.parse(r.stdout).complete, true, codes(JSON.parse(r.stdout)));

  const fast = join(OUT, 'healthy-layout-faststart.mp4');
  ff('-i', input, '-c', 'copy', '-movflags', '+faststart', fast);
  const fastbuf = readFileSync(fast);
  const fastboxes = scanTopBoxes(fastbuf);
  const media = fastboxes.at(-1);
  assert.equal(media?.type, 'mdat', 'the faststart copy should end in its media box');

  const spacer = (type: string) => {
    const b = Buffer.alloc(8);
    b.writeUInt32BE(8, 0);
    b.write(type, 4, 4, 'latin1');
    return b;
  };
  const withSpace = join(OUT, 'healthy-layout-free-skip.mp4');
  writeFileSync(withSpace, Buffer.concat([fastbuf, spacer('free'), spacer('skip')]));
  assert.equal(mp4Structure(withSpace).complete, true, 'free and skip boxes are healthy filler');
  r = runCli([withSpace, '--display', '64x64', '--json']);
  assert.equal(r.code, 0, r.stdout.slice(0, 300) + r.stderr);
  assert.equal(JSON.parse(r.stdout).complete, true, codes(JSON.parse(r.stdout)));

  const zeroEnd = Buffer.from(fastbuf);
  assert.ok(media && zeroEnd.readUInt32BE(media.start) === media.end - media.start, 'the media box should use a 32 bit size');
  zeroEnd.writeUInt32BE(0, media!.start);
  const zeroFile = join(OUT, 'healthy-layout-mdat-size0.mp4');
  writeFileSync(zeroFile, zeroEnd);
  assert.equal(mp4Structure(zeroFile).complete, true, 'an mdat of size 0 reaches exactly the end of the file');
  r = runCli([zeroFile, '--display', '64x64', '--json']);
  assert.equal(r.code, 0, r.stdout.slice(0, 300) + r.stderr);
  assert.equal(JSON.parse(r.stdout).complete, true, codes(JSON.parse(r.stdout)));
});

test('fragment-shaped trailing bytes of a healthy plain MP4 do not prove a cut', () => {
  const input = join(OUT, 'plain-tail-source.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '12',
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', input);
  const buf = readFileSync(input);
  assert.equal(JSON.parse(runCli([input, '--display', '64x64', '--json']).stdout).complete, true, 'the plain source should be complete');
  const tail = (type: string, bytes: number) => {
    const b = Buffer.alloc(bytes);
    b.writeUInt32BE(0x7fffffff, 0);
    b.write(type, 4, 4, 'latin1');
    return b;
  };
  for (const [type, bytes] of [['moof', 8], ['mdat', 24], ['sidx', 40]] as const) {
    const file = join(OUT, `plain-tail-${type}.mp4`);
    writeFileSync(file, Buffer.concat([buf, tail(type, bytes)]));
    assert.deepEqual(mp4Structure(file), { fragmented: false, complete: true }, `${type}: header-shaped filler is not fragmentation evidence`);
    const r = runCli([file, '--display', '64x64', '--json']);
    assert.equal(r.code, 0, `${type}: ${r.stdout.slice(0, 300)}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).complete, true, `${type}: ${codes(JSON.parse(r.stdout))}`);
    if (type === 'moof') {
      const fixed = join(OUT, 'plain-tail-moof.reduced.mp4');
      rmSync(fixed, { force: true });
      const repair = runCli([file, '--display', '64x64', '--fix', '--fix-out', fixed, '--json']);
      assert.equal(repair.code, 0, repair.stdout.slice(0, 500) + repair.stderr);
      assert.equal(existsSync(fixed), true, 'a harmless trailing header must not stop --fix writing its copy');
    }
  }
});

test('a sound cut after the last picture is incomplete only in a fragmented MP4', () => {
  const videoEnd = (file: string): number => {
    const p = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,size', '-of', 'json', file], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    const packets = (JSON.parse(p.stdout).packets ?? []) as { pos?: string; size?: string }[];
    return Math.max(0, ...packets.map((x) => Number(x.pos) + Number(x.size)));
  };
  const make = (file: string, movflags: string) => {
    const video = join(OUT, 'sound-tail-video-only.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '90',
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
      '-video_track_timescale', '30000', video);
    ff('-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=4.4',
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k',
      '-max_interleave_delta', '100000', '-movflags', movflags,
      ...(movflags.includes('frag') ? ['-frag_duration', '1000000'] : []), file);
    assert.equal(JSON.parse(runCli([file, '--display', '64x64', '--json']).stdout).complete, true, 'the whole file should be complete');
  };
  const cutAfterPicture = (source: string, out: string) => {
    const buf = readFileSync(source);
    const last = lastMdat(buf);
    assert.ok(last, 'the file should have an mdat box');
    const pictureEnd = videoEnd(source);
    const firstSoundOnlyByte = Math.max(pictureEnd, last.start + 8);
    const cutAt = Math.floor((firstSoundOnlyByte + last.end) / 2);
    assert.ok(cutAt > pictureEnd && cutAt > last.start + 8 && cutAt < last.end,
      `no room after the last picture inside the final mdat: picture ${pictureEnd}, mdat ${last.start}..${last.end}`);
    writeFileSync(out, buf.subarray(0, cutAt));
  };

  for (const [label, movflags] of [['fragmented', 'frag_keyframe+empty_moov'], ['ordinary', '+faststart']] as const) {
    const input = join(OUT, `sound-tail-${label}.mp4`);
    const cut = join(OUT, `sound-tail-${label}-cut.mp4`);
    make(input, movflags);
    cutAfterPicture(input, cut);
    const r = runCli([cut, '--display', '64x64', '--json']);
    const rep = JSON.parse(r.stdout);
    if (label === 'fragmented') {
      assert.equal(r.code, 2, `${label}: ${r.stdout.slice(0, 300)}${r.stderr}`);
      assert.equal(rep.complete, false, `${label}: ${codes(rep)}`);
      assert.ok(rep.reasons.some((x: { code: string; message: string }) => x.code === 'incomplete' && /end of this video file is missing/.test(x.message)), `${label}: ${JSON.stringify(rep.reasons)}`);
    } else {
      assert.equal(r.code, 0, `${label}: ${r.stdout.slice(0, 300)}${r.stderr}`);
      assert.equal(rep.complete, true, `${label}: ${codes(rep)}`);
      assert.equal(rep.media.frames, 90, `${label}: all pictures should be read`);
      assert.ok(!rep.reasons.some((x: { code: string }) => x.code === 'incomplete'), `${label}: ${JSON.stringify(rep.reasons)}`);
    }
  }
});

test('--fix-out that names the input by another spelling or link is refused, input untouched', async () => {
  const src = await writeClip('fail-full-4hz', '.gif');
  const copy = join(OUT, 'alias-in.gif');
  copyFileSync(src, copy);
  const h = hash(copy);
  const tries: string[] = [];
  // a case variant, on a case insensitive volume (the macOS default)
  const upper = join(OUT, 'ALIAS-IN.GIF');
  if (existsSync(upper)) tries.push(upper);
  const sym = join(OUT, 'alias-sym.gif');
  rmSync(sym, { force: true });
  symlinkSync(copy, sym);
  tries.push(sym);
  const hard = join(OUT, 'alias-hard.gif');
  rmSync(hard, { force: true });
  linkSync(copy, hard);
  tries.push(hard);
  for (const out of tries) {
    const r = runCli([copy, '--fix', '--fix-out', out]);
    assert.equal(r.code, 2, `${out}: ${r.stderr}`);
    assert.match(r.stderr, /same file|overwrite/);
    assert.equal(hash(copy), h, `input changed by --fix-out ${out}`);
  }
  // the other way round: the input given through the link, the output as the real file
  const r = runCli([sym, '--fix', '--fix-out', copy]);
  assert.equal(r.code, 2);
  assert.equal(hash(copy), h);
});

test('a failed --fix write deletes only its own file, never one already at --fix-out', { skip: noShell }, async () => {
  const src = await writeClip('fail-full-4hz', '.gif');
  const input = join(OUT, 'fail-enc-in.gif');
  copyFileSync(src, input);
  const h = hash(input);
  const out = join(OUT, 'fail-enc-out.gif');
  writeFileSync(out, 'keep me');
  // an ffmpeg that answers -version but fails on every encode (any run that reads frames from a pipe)
  const wrapper = join(OUT, 'ffmpeg-fails-encode.sh');
  const real = spawnSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(wrapper, `#!/bin/sh\nfor a in "$@"; do [ "$a" = "pipe:0" ] && { echo "simulated encode failure" >&2; exit 1; }; done\nexec "${real}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const r = runCli([input, '--fix', '--fix-out', out], { FFMPEG_PATH: wrapper });
  assert.equal(r.code, 2, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'keep me');
  assert.equal(hash(input), h);
  // no temporary file left behind
  const left = spawnSync('ls', ['-a', OUT], { encoding: 'utf8' }).stdout.split('\n').filter((f) => /stillfield-tmp/.test(f));
  assert.deepEqual(left, []);
});

test('--fix reports that the written file was not fully screened when its screen is incomplete', { skip: noShell }, async () => {
  // simulated by an ffprobe that claims the written file holds 60 s and 1800 frames, far more than it does
  const src = await writeClip('fail-full-4hz', '.mp4');
  const out = join(OUT, 'fix-after-incomplete.mp4');
  const realProbe = spawnSync('sh', ['-c', 'command -v ffprobe'], { encoding: 'utf8' }).stdout.trim();
  const wrapper = join(OUT, 'ffprobe-lies.sh');
  writeFileSync(
    wrapper,
    `#!/bin/sh\nlast=""; for a in "$@"; do last="$a"; done\ncase "$last" in *stillfield-tmp*) "${realProbe}" "$@" | sed -e 's/"duration": "[0-9.]*"/"duration": "60.000000"/' -e 's/"nb_frames": "[0-9]*"/"nb_frames": "1800"/' ;; *) exec "${realProbe}" "$@" ;; esac\n`,
  );
  chmodSync(wrapper, 0o755);
  const r = runCli([src, '--fix', '--fix-out', out, '--no-color'], { FFPROBE_PATH: wrapper });
  assert.equal(r.code, 2, r.stdout.slice(-600) + r.stderr);
  assert.match(r.stdout, /not fully screened/i);
  assert.doesNotMatch(r.stdout, /screened without a WCAG 2\.3\.1 failure/);
});

test('--fix survives a failed read-back probe of the written file', { skip: noShell }, async () => {
  const src = await writeClip('pass-full-2hz', '.mp4');
  const out = join(OUT, 'fix-probe-readback.mp4');
  rmSync(out, { force: true });
  const realProbe = spawnSync('sh', ['-c', 'command -v ffprobe'], { encoding: 'utf8' }).stdout.trim();
  const state = join(OUT, 'ffprobe-readback-failed-once');
  rmSync(state, { force: true });
  const wrapper = join(OUT, 'ffprobe-fails-readback-once.sh');
  writeFileSync(
    wrapper,
    `#!/bin/sh
last=""; for a in "$@"; do last="$a"; done
case "$last" in *stillfield-tmp*) if [ ! -e "${state}" ]; then touch "${state}"; echo "simulated read-back probe failure" >&2; exit 1; fi ;; esac
exec "${realProbe}" "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  const r = runCli([src, '--fix', '--fix-out', out, '--json'], { FFPROBE_PATH: wrapper });
  assert.equal(r.code, 0, r.stdout.slice(0, 700) + r.stderr);
  assert.equal(existsSync(out), true, 'the good encode should still become the --fix output');
  assert.match(r.stdout, /written colour labels could not be read back/);
  assert.match(r.stdout, /Colour requested as/);
});

test('--display needs a width and height of at least 1', () => {
  assert.throws(() => parseDisplay('0x0'), /at least 1/);
  assert.throws(() => parseDisplay('640x0'), /at least 1/);
  assert.deepEqual(parseDisplay('1x1'), { width: 1, height: 1 });
});

test('a GIF with bytes after its trailer is complete; one cut before the trailer is not', async () => {
  const gif = readFileSync(await writeClip('fail-full-4hz', '.gif'));
  const joined = new Uint8Array(Buffer.concat([gif, Buffer.from('appended data, not part of the GIF')]));
  assert.equal(decodeGif(joined).truncated, false);
  assert.equal(decodeGif(new Uint8Array(gif)).truncated, false);
  // cut the trailer off: the last frame is whole, the end marker is missing
  assert.equal(decodeGif(new Uint8Array(gif.subarray(0, gif.length - 1))).truncated, true);
});

test('a coverage reason is never below warn, so complete false never comes with a plain pass', () => {
  const a = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 64, displayHeight: 64, fps: 30 });
  const f = new Uint8Array(64 * 64 * 3);
  for (let i = 0; i < 45; i++) a.push(f, i / 30);
  a.addReason({ code: 'incomplete', level: 'info', message: 'part not read' });
  const r = a.finish();
  assert.equal(r.complete, false);
  assert.notEqual(r.verdict, 'pass');
});

test('an MP4 fragment that claims four billion samples without a size for each is read at once', () => {
  const u32 = (...values: number[]) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
  };
  const count = 0xffffffff;
  const moov = box('moov',
    box('trak',
      box('tkhd', u32(0, 0, 0, 1, 0)),
      box('mdia', box('mdhd', u32(0, 0, 0, 1000, 0)), box('hdlr', u32(0, 0), Buffer.from('vide', 'latin1')), box('minf', box('stbl', box('stts', u32(0, 0)))))),
    box('mvex', box('trex', u32(0, 1, 1, 100, 0, 0))));
  const file = join(OUT, 'many-samples.mp4');
  writeFileSync(file, Buffer.concat([moov, box('moof', box('traf', box('tfhd', u32(0, 1)), box('trun', u32(0, count))))]));
  const start = performance.now();
  assert.deepEqual(mp4LastSampleTiming(file, 1), { samples: count, lastDuration: 0.1 });
  assert.ok(performance.now() - start < 1000);
});

test('GIFs on several threads give the reports of one after the other, in order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-many-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blink = (file: string, size: string, frames: number, rate = 20) =>
    ff('-f', 'lavfi', '-i', `color=black:s=${size}:r=${rate}:d=1,drawbox=color=white:t=fill:enable=lt(mod(n\\,${frames})\\,${frames / 2})`, file);
  // More files than threads, one too large to share the memory, one missing and one that is no GIF.
  const files = Array.from({ length: 9 }, (_, i) => join(root, `${i}.gif`));
  files.forEach((file, i) => (i === 1 ? blink(file, '2200x2000', 2, 2) : blink(file, `${200 + 11 * i}x200`, i % 2 ? 4 : 20)));
  files.splice(3, 0, join(root, 'missing.gif'));
  files.splice(6, 0, join(root, 'text.gif'));
  writeFileSync(files[6], 'not a picture');
  const answer = (promise: Promise<unknown>) => promise.then((r) => JSON.stringify(r), (e: Error) => `error: ${e.message}`);
  const many = screenMany(files, {}, 3);
  const verdicts = new Set<string>();
  for (const [i, file] of files.entries()) {
    const got = await answer(many(i));
    assert.equal(got, await answer(screen(file)), file);
    verdicts.add(/"verdict":"(\w+)"/.exec(got)?.[1] ?? 'error');
  }
  assert.deepEqual([...verdicts].sort(), ['error', 'fail', 'pass']);
});

test('an error that ffmpeg prints into the line of a frame is not lost', { skip: noShell }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-joined-'));
  const before = process.env.FFMPEG_PATH;
  t.after(() => {
    if (before === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = before;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, 'cut.mkv');
  // The title must not count as an error, wherever it is printed.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=3', '-metadata', 'title=corrupt', '-c:v', 'mpeg4', '-q:v', '3', file);
  const whole = await screen(file);
  assert.equal(whole.complete, true, JSON.stringify(whole.reasons));
  truncateSync(file, Math.floor(statSync(file).size * 0.6));
  const expected = await screen(file);
  assert.match(JSON.stringify(expected.reasons), /ffmpeg reported damaged or missing data/);
  // The real messages of ffmpeg. Each error moves to the end of a frame's line and loses its tag, as in av_log of
  // ffmpeg when another thread logs between the two calls of showinfo.
  writeFileSync(join(root, 'join.mjs'), `import { createInterface } from 'node:readline';
    let frame = null, moved = 0; const errors = [];
    const flush = () => { if (frame !== null) { const e = errors.shift(); if (e) moved++; console.error(frame + (e ?? '')); if (e) console.error('[Parsed_showinfo_1 @ 0x1] '); } frame = null; };
    createInterface({ input: process.stdin }).on('line', (line) => {
      if (/Parsed_showinfo.* pts:/.test(line)) { flush(); frame = line; }
      else if (/^\\[.*(corrupt|Invalid|prematurely|rror)/.test(line)) errors.push(line.replace(/^(\\[[^\\]]*\\] ?)+/, ''));
      else { flush(); console.error(line); }
    }).on('close', () => { flush(); if (errors.length || !moved) console.error('[test] Invalid data found: not every message could be joined'); });`);
  const joined = join(root, 'ffmpeg');
  writeFileSync(joined, `#!/bin/sh\nif [ "$2" != -nostdin ]; then exec ${before ?? 'ffmpeg'} "$@"; fi\n{ ${before ?? 'ffmpeg'} "$@" 2>&1 >&3 3>&- | '${process.execPath}' '${root}/join.mjs' 3>&-; } 3>&1\n`);
  chmodSync(joined, 0o755);
  process.env.FFMPEG_PATH = joined;
  const report = await screen(file);
  const strip = (reasons: unknown) => JSON.stringify(reasons).replace(/\[[^\]"]* @ 0x[0-9a-f]+\] /g, '');
  assert.equal(strip(report.reasons), strip(expected.reasons));
});

test('an error that ffmpeg prints right after its progress line is not lost', { skip: noShell }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-progress-'));
  const before = process.env.FFMPEG_PATH;
  t.after(() => {
    if (before === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = before;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, 'cut.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=3', '-c:v', 'mpeg4', '-q:v', '3', file);
  truncateSync(file, Math.floor(statSync(file).size * 0.6));
  // ffmpeg itself, only with progress lines all the time instead of twice a second.
  const busy = join(root, 'ffmpeg');
  writeFileSync(busy, `#!/bin/sh\nexec ${before ?? 'ffmpeg'} -stats_period 0.000001 "$@"\n`);
  chmodSync(busy, 0o755);
  const expected = await screen(file);
  assert.match(JSON.stringify(expected.reasons), /ffmpeg reported damaged or missing data/);
  process.env.FFMPEG_PATH = busy;
  // ffmpeg chooses whether the input error stands alone or is written into a frame line. Keep the
  // product's counts, levels and times exact, but not that threading detail or a component label.
  const strip = (reasons: unknown) => JSON.stringify(reasons, (_key, value) =>
    typeof value === 'string' ? value.replace(/\(1 message, first: .*\); frames/, '(1 message); frames') : value);
  for (let i = 0; i < 5; i++) {
    const report = await screen(file);
    assert.match(JSON.stringify(report.reasons), /File ended prematurely/);
    assert.equal(strip(report.reasons), strip(expected.reasons));
  }
});

test('a fragmented MP4 cut into its first moof is incomplete and --fix writes nothing', () => {
  const input = join(OUT, 'first-moof-cut-source.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '60',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe', input);
  assert.equal(mp4Structure(input).complete, true, 'the whole fragmented file should be complete');
  const buf = readFileSync(input);
  const moof = scanTopBoxes(buf).find((x) => x.type === 'moof');
  assert.ok(moof, 'the fragmented file should have a moof box');
  for (const bytes of [8, 16]) {
    const cut = join(OUT, `first-moof-cut-${bytes}.mp4`);
    writeFileSync(cut, buf.subarray(0, moof.start + bytes));
    assert.equal(mp4Structure(cut).complete, false, `${bytes} bytes of the first moof must not pass as complete`);
    const r = runCli([cut, '--display', '64x64', '--json']);
    assert.equal(r.code, 2, `${bytes} bytes: ${r.stdout.slice(0, 300)}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).complete, false);
    if (bytes === 8) {
      const fixed = join(OUT, 'first-moof-cut.reduced.mp4');
      rmSync(fixed, { force: true });
      const repair = runCli([cut, '--display', '64x64', '--fix', '--fix-out', fixed, '--json']);
      assert.equal(repair.code, 2, repair.stdout.slice(0, 300) + repair.stderr);
      assert.equal(existsSync(fixed), false, 'an incomplete input must not produce a fixed copy');
    }
  }
});

test('a sidx that indexes media past the end makes the CLI incomplete', () => {
  for (const [label, flags] of [
    ['dash', 'dash+frag_keyframe'],
    ['global', 'frag_keyframe+dash+global_sidx'],
  ] as const) {
    const input = join(OUT, `sidx-${label}-source.mp4`);
    ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '90',
      '-c:v', 'libx264', '-preset', 'veryfast', '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p',
      '-movflags', flags, input);
    assert.equal(mp4Structure(input).complete, true, `${label}: the whole indexed file should be complete`);
    const buf = readFileSync(input);
    const boxes = scanTopBoxes(buf);
    assert.ok(boxes.some((x) => x.type === 'sidx'), `${label}: no sidx box`);
    const lastMoof = boxes.map((x) => x.type).lastIndexOf('moof');
    assert.ok(lastMoof >= 0, `${label}: no moof box`);
    const cut = join(OUT, `sidx-${label}-cut.mp4`);
    writeFileSync(cut, buf.subarray(0, boxes[lastMoof].start));
    assert.equal(mp4Structure(cut).complete, false, `${label}: the sidx still lists media bytes beyond EOF`);
    const r = runCli([cut, '--display', '64x64', '--json']);
    assert.equal(r.code, 2, `${label}: ${r.stdout.slice(0, 300)}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).complete, false, `${label}: ${r.stdout.slice(0, 200)}`);
  }
});

test('a plain MP4 segment index still proves missing media without making the file fragmented', () => {
  const input = join(OUT, 'plain-sidx-source.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '12',
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', input);
  const plain = readFileSync(input);
  const plainBoxes = scanTopBoxes(plain);
  const plainMoov = plainBoxes.find((x) => x.type === 'moov');
  assert.ok(plainMoov, 'the source should have a movie box');
  assert.equal(plainBoxes.some((x) => x.type === 'moof'), false, 'the source should have no fragment box');
  assert.equal(scanTopBoxes(plain.subarray(plainMoov.start + 8, plainMoov.end)).some((x) => x.type === 'mvex'), false, 'the movie box should not declare fragments');
  const u16 = (x: number) => Buffer.from([x >>> 8, x & 255]);
  const u32 = (x: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(x >>> 0, 0);
    return b;
  };
  const reference = Buffer.concat([u32(0x1000), u32(40), u32(0)]);
  const sidx = Buffer.concat([
    u32(8 + 24 + reference.length), Buffer.from('sidx'),
    u32(0), u32(1), u32(1000), u32(0), u32(0), u16(0), u16(1), reference,
  ]);
  const cut = join(OUT, 'plain-sidx-cut.mp4');
  writeFileSync(cut, Buffer.concat([plain, sidx]));
  assert.deepEqual(mp4Structure(cut), { fragmented: false, complete: false }, 'the index proves a cut without fragment evidence');
  const r = runCli([cut, '--display', '64x64', '--json']);
  assert.equal(r.code, 2, r.stdout.slice(0, 300) + r.stderr);
  assert.equal(JSON.parse(r.stdout).complete, false, r.stdout.slice(0, 200));
});

test('HDR alpha is composited before bright light is counted', () => {
  const convert = srgbConverter('smpte2084', 'bt2020', [255, 255, 255]);
  assert.ok(convert, 'PQ BT.2020 should have an HDR converter');
  const step = (v: number, alpha: number) => {
    const shown = convert(new Uint16Array([v, v, v, alpha]), 4);
    return shown.steps![0];
  };
  assert.equal(step(65535, 0), step(0, 0), 'fully hidden pixels are exactly the background');
  const opaque = step(65535, 65535) - step(0, 65535);
  const half = step(65535, 32768) - step(0, 32768);
  assert.ok(half > 0, `half visible light should still count: ${half}`);
  assert.ok(half < opaque, `half visible light ${half} should count less than opaque light ${opaque}`);
  const opaqueRgb = convert(new Uint16Array([65535, 65535, 65535]), 3).steps![0];
  assert.equal(step(65535, 65535), opaqueRgb, 'opaque HDR pixels must keep exactly their old value');
});

test('invisible HDR pixels do not produce an HDR flash warning', () => {
  const width = 64;
  const height = 64;
  const frames = 24;
  const raw = join(OUT, 'hdr-alpha.raw');
  const input = join(OUT, 'hdr-alpha.mkv');
  const data = Buffer.alloc(width * height * 4 * frames);
  for (let f = 0; f < frames; f++) {
    const v = f % 2 ? 240 : 0;
    for (let p = 0; p < width * height; p++) {
      const q = (f * width * height + p) * 4;
      data[q] = v;
      data[q + 1] = v;
      data[q + 2] = v;
      data[q + 3] = 0;
    }
  }
  writeFileSync(raw, data);
  ff('-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${width}x${height}`, '-framerate', '30', '-i', raw,
    '-c:v', 'ffv1', '-pix_fmt', 'gbrap16le', '-color_trc', 'smpte2084', '-color_primaries', 'smpte432', input);
  const r = runCli([input, '--json']);
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(0, 400));
  const report = JSON.parse(r.stdout);
  assert.equal(report.wcag231, 'pass');
  assert.ok(!report.reasons.some((x: { code: string }) => x.code === 'hdr-flash'), codes(report));
});
