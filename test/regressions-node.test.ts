// Regressions: Node side fixes, through the CLI on real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { OUT, runCli, writeClip } from './helpers.ts';
import { parseDisplay } from '../src/node/sources.ts';
import { ffmpegVersion, passthroughArgs } from '../src/node/ffmpeg.ts';
import { mp4LastSampleTiming } from '../src/node/mp4-timing.ts';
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

// Some older ffmpeg builds have no duration option in the setts bitstream filter (4.4 does not,
// 5.1 does), so the held-last-frame files cannot be made there; those tests skip instead of
// failing on the tool.
const settsDuration = (() => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=16x16:r=30', '-frames:v', '1',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,0)\\,DURATION*2\\,DURATION)'", '-f', 'matroska', join(OUT, 'setts-capability.mkv')],
    { encoding: 'utf8' });
  return r.status === 0;
})();
const noSettsDuration = !settsDuration && 'ffmpeg setts has no duration option';

// Issue 45: valid videos with an unusual start time are called incomplete. The last frame held
// for a second or more must still read as complete in Matroska, WebM and MPEG-TS, at start times
// of 0, 1.4 s, 10 s and negative, and a file that is really cut must still read as incomplete.
const heldLastFrameCases = [
  { container: 'matroska', ext: 'mkv', codec: ['-c:v', 'libx264'] },
  { container: 'webm', ext: 'webm', codec: ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '30'] },
  { container: 'mpegts', ext: 'ts', codec: ['-c:v', 'libx264'] },
] as const;

const startTimeCases = [
  { name: 'start 0', setpts: 'setpts=N+floor(N/2)*8', offset: 0 },
  { name: 'start 1.4 s', setpts: 'setpts=1.4/TB+N+floor(N/2)*8', offset: 1.4 },
  { name: 'start 10 s', setpts: 'setpts=10/TB+N+floor(N/2)*8', offset: 10 },
  { name: 'start negative', setpts: 'setpts=-0.5/TB+N+floor(N/2)*8', offset: -0.5 },
] as const;

for (const { container, ext, codec } of heldLastFrameCases) {
  for (const { name, setpts, offset } of startTimeCases) {
    test(`a valid ${container} video with a held last frame at ${name} screens as complete`, { skip: noSettsDuration }, () => {
      const input = join(OUT, `held-${container}-${name.replace(/[ .]/g, '_')}.${ext}`);
      ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '6', '-vf', setpts,
        ...passthroughArgs(), ...codec, '-bf', '0', '-pix_fmt', 'yuv420p',
        '-bsf:v', "setts=duration='if(eq(N\\,5)\\,DURATION*60\\,DURATION)'", input);

      const screenRun = runCli([input, '--json']);
      assert.equal(screenRun.code, 0, screenRun.stdout.slice(0, 400) + screenRun.stderr);
      const screened = JSON.parse(screenRun.stdout);
      assert.equal(screened.complete, true, `${container} ${name}: ${codes(screened)}`);

      // The same file cut in half must still be caught as incomplete. A cut Matroska or WebM
      // file can fail probing entirely (its index is at the end), which the CLI reports as an
      // empty JSON array with exit code 2; a cut file that does probe must report complete false.
      const buf = readFileSync(input);
      const cut = join(OUT, `held-${container}-${name.replace(/[ .]/g, '_')}-cut.${ext}`);
      writeFileSync(cut, buf.subarray(0, Math.floor(buf.length / 2)));
      const cutRun = runCli([cut, '--json']);
      assert.equal(cutRun.code, 2, `${container} ${name} cut: ${cutRun.stdout.slice(0, 300) + cutRun.stderr}`);
      const cutReport = JSON.parse(cutRun.stdout);
      assert.ok(
        (Array.isArray(cutReport) && cutReport.length === 0) || cutReport.complete === false,
        `${container} ${name} cut must be incomplete, got: ${cutRun.stdout.slice(0, 200)}`,
      );
    });
  }
}

test('--fix preserves frame times for a Matroska video with a held last frame at an unusual start time', { skip: noSettsDuration }, () => {
  const input = join(OUT, 'fix-held-mkv-start14.mkv');
  const output = join(OUT, 'fix-held-mkv-start14.reduced.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '6',
    '-vf', 'setpts=1.4/TB+N+floor(N/2)*8',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,5)\\,DURATION*60\\,DURATION)'", input);

  const screenRun = runCli([input, '--json']);
  assert.equal(screenRun.code, 0, screenRun.stdout.slice(0, 400) + screenRun.stderr);
  assert.equal(JSON.parse(screenRun.stdout).complete, true);

  const run = runCli([input, '--fix', '--fix-out', output, '--json']);
  assert.equal(run.code, 0, run.stdout.slice(0, 400) + run.stderr);
  const fixRep = JSON.parse(run.stdout);
  assert.equal(fixRep.before.complete, true);
  assert.equal(fixRep.after.complete, true);

  const before = videoTimes(input);
  const after = videoTimes(output);
  assert.equal(before.frames.length, 6);
  assert.equal(after.frames.length, before.frames.length);
  for (let i = 0; i < before.frames.length; i++) {
    assert.ok(Math.abs(after.frames[i] - before.frames[i]) < 0.001,
      `frame ${i}: expected ${before.frames[i]}, got ${after.frames[i]}`);
  }
});

// Issue 45, round two: the same row on older ffmpeg builds and with more codecs and muxers.
// Matroska with H.264 B-frames, with FFV1, remuxed by mkvmerge (which writes no Lavf encoder tag)
// and WebM with VP9, each at an unusual start time, must screen as complete, and a file really cut
// at 50, 90 and 99 percent must still end as incomplete.
const mkvmergeAvailable = spawnSync('mkvmerge', ['--version'], { stdio: 'ignore' }).status === 0;

const roundTwoKinds = [
  { name: 'matroska-h264-bframes', ext: 'mkv', bframes: true, needsSetts: false,
    encode: (out: string) => ff('-f', 'lavfi', '-i', 'testsrc=s=160x120:r=30', '-frames:v', '90',
      '-vf', 'setpts=1.4/TB+N', ...passthroughArgs(), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out) },
  { name: 'matroska-vfr-start14', ext: 'mkv', bframes: false, needsSetts: false,
    encode: (out: string) => ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '6',
      '-vf', 'setpts=1.4/TB+N+floor(N/2)*8', ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', out) },
  { name: 'matroska-ffv1-held', ext: 'mkv', bframes: false, needsSetts: true,
    encode: (out: string) => ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '90',
      '-vf', 'setpts=1.4/TB+N', ...passthroughArgs(), '-c:v', 'ffv1', '-pix_fmt', 'yuv420p',
      '-bsf:v', "setts=duration='if(eq(N\\,89)\\,DURATION*60\\,DURATION)'", out) },
  { name: 'webm-vp9', ext: 'webm', bframes: false, needsSetts: false,
    encode: (out: string) => ff('-f', 'lavfi', '-i', 'testsrc=s=160x120:r=30', '-frames:v', '90',
      '-vf', 'setpts=1.4/TB+N', ...passthroughArgs(), '-c:v', 'libvpx-vp9', '-deadline', 'realtime',
      '-cpu-used', '8', '-b:v', '0', '-crf', '30', '-pix_fmt', 'yuv420p', out) },
];

for (const kind of roundTwoKinds) {
  test(`a valid ${kind.name} video at an unusual start time screens as complete and a cut copy does not`, { skip: kind.needsSetts ? noSettsDuration : false }, () => {
    const input = join(OUT, `round2-${kind.name}.${kind.ext}`);
    kind.encode(input);
    if (kind.bframes) {
      const bf = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=has_b_frames', '-of', 'csv=p=0', input], { encoding: 'utf8' });
      assert.ok(Number((bf.stdout ?? '').trim()) > 0, `${kind.name}: expected B-frames, has_b_frames=${(bf.stdout ?? '').trim()}`);
    }
    const screenRun = runCli([input, '--json']);
    assert.equal(screenRun.code, 0, screenRun.stdout.slice(0, 400) + screenRun.stderr);
    const screened = JSON.parse(screenRun.stdout);
    assert.equal(screened.complete, true, `${kind.name}: ${codes(screened)}`);
    const buf = readFileSync(input);
    const cut = join(OUT, `round2-${kind.name}-cut.${kind.ext}`);
    writeFileSync(cut, buf.subarray(0, Math.floor(buf.length / 2)));
    const cutRun = runCli([cut, '--json']);
    assert.equal(cutRun.code, 2, `${kind.name} cut: ${cutRun.stdout.slice(0, 300) + cutRun.stderr}`);
    const cutReport = JSON.parse(cutRun.stdout);
    assert.ok((Array.isArray(cutReport) && cutReport.length === 0) || cutReport.complete === false,
      `${kind.name} cut must be incomplete, got: ${cutRun.stdout.slice(0, 200)}`);
  });
}

// Issue 45, round three: who wrote a Matroska number decides what it means. mkvmerge states a
// track LENGTH in its DURATION tag (last end minus first timestamp); ffmpeg's muxer states the END
// on the container clock. A remux keeps the input's Lavf ENCODER tag, so that tag alone cannot tell
// them apart. Four remux shapes (statistics tags written or not x old tags kept or removed), each
// at a video start of 0, 1.4 and 10 s, each whole and cut at a cluster border. The cut drops whole
// clusters from the end while the header, tags and segment info stay, so ffmpeg itself reports no
// error and only our own length check can notice.

interface Vint { value: number; length: number; unknown: boolean }
function readVint(buf: Buffer, pos: number): Vint {
  const first = buf[pos];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || pos + length > buf.length) throw new Error('bad EBML size');
  let value = first & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + buf[pos + i];
  return { value, length, unknown: value === Math.pow(2, 7 * length) - 1 };
}
function readId(buf: Buffer, pos: number): { id: number; length: number } {
  const first = buf[pos];
  let length = 1;
  while (length <= 4 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 4 || pos + length > buf.length) throw new Error('bad EBML id');
  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + buf[pos + i];
  return { id, length };
}
const EBML_HEAD = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;

/** Cut a Matroska file at a cluster border: the last half of the clusters are replaced by EBML
 *  Void elements of exactly the same footprint, so no byte moves. The header, tags, cues and every
 *  SeekHead position stay valid and discoverable, the segment size is untouched, and ffmpeg reads
 *  the file without an error while the clusters themselves are gone. */
function cutAtClusterBorder(src: string, out: string): void {
  const buf = readFileSync(src);
  let pos = 0;
  const head = readId(buf, pos);
  if (head.id !== EBML_HEAD) throw new Error('not an EBML file');
  pos += head.length;
  const headSize = readVint(buf, pos);
  pos += headSize.length + headSize.value;
  const seg = readId(buf, pos);
  if (seg.id !== SEGMENT) throw new Error('no segment element');
  pos += seg.length;
  const segSize = readVint(buf, pos);
  pos += segSize.length;
  const segDataStart = pos;
  const end = segSize.unknown ? buf.length : Math.min(buf.length, segDataStart + segSize.value);
  const clusters: { start: number; end: number }[] = [];
  while (pos < end) {
    const id = readId(buf, pos);
    const idStart = pos;
    pos += id.length;
    const size = readVint(buf, pos);
    pos += size.length;
    if (size.unknown) break; // cannot walk past an unknown-size element
    if (id.id === CLUSTER) clusters.push({ start: idStart, end: pos + size.value });
    pos += size.value;
  }
  const drop = Math.max(1, Math.floor(clusters.length / 2));
  if (clusters.length <= drop) throw new Error(`only ${clusters.length} clusters, cannot cut at a border`);
  const outBuf = Buffer.from(buf);
  for (const c of clusters.slice(clusters.length - drop)) {
    const span = c.end - c.start;
    let sizeLen = 1;
    while (span - 1 - sizeLen >= Math.pow(2, 7 * sizeLen)) sizeLen++;
    const value = span - 1 - sizeLen;
    if (value < 0) throw new Error('cluster too small to replace with a void');
    outBuf[c.start] = 0xec; // Void element id
    let v = value;
    for (let i = sizeLen - 1; i >= 0; i--) {
      outBuf[c.start + 1 + i] = v & 0xff;
      v = Math.floor(v / 256);
    }
    outBuf[c.start + 1] |= 0x80 >> (sizeLen - 1); // vint marker bit
  }
  writeFileSync(out, outBuf);
}

const mkvmergeShapes = [
  { name: 'stats-kept', args: (src: string, out: string) => ['-o', out, src] },
  { name: 'stats-old-tags-removed', args: (src: string, out: string) => ['-o', out, '--no-track-tags', '--no-global-tags', src] },
  { name: 'no-stats-kept', args: (src: string, out: string) => ['--disable-track-statistics-tags', '-o', out, src] },
  { name: 'no-stats-old-tags-removed', args: (src: string, out: string) => ['--disable-track-statistics-tags', '-o', out, '--no-track-tags', '--no-global-tags', src] },
];

for (const shape of mkvmergeShapes) {
  for (const start of [0, 1.4, 10]) {
    test(`mkvmerge ${shape.name} at video start ${start} s: whole screens complete, cluster-cut copy incomplete`,
      { skip: !mkvmergeAvailable && 'mkvmerge is not installed' }, () => {
        const tag = String(start).replace('.', '_');
        const src = join(OUT, `r3-matrix-${shape.name}-${tag}-src.mkv`);
        ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '300',
          '-vf', start ? `setpts=${start}/TB+N` : 'setpts=N',
          ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-g', '15', '-pix_fmt', 'yuv420p',
          '-cluster_size_limit', '2000', '-cluster_time_limit', '500', src);
        const input = join(OUT, `r3-matrix-${shape.name}-${tag}.mkv`);
        const mux = spawnSync('mkvmerge', shape.args(src, input), { encoding: 'utf8' });
        assert.equal(mux.status, 0, mux.stderr);
        // The remux must keep the unusual start, or this row tests nothing.
        if (start > 0) {
          const p = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#8',
            '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', input], { encoding: 'utf8' });
          const first = Math.min(...(p.stdout ?? '').trim().split('\n').map(Number).filter(Number.isFinite));
          assert.ok(Math.abs(first - start) < 0.05, `remux moved the start: first packet ${first}, expected ${start}`);
        }
        const whole = runCli([input, '--json']);
        assert.equal(whole.code, 0, whole.stdout.slice(0, 400) + whole.stderr);
        const screened = JSON.parse(whole.stdout);
        assert.equal(screened.complete, true, `${shape.name} start ${start}: ${codes(screened)}`);
        // Cut at a cluster border: header, tags and segment info stay, whole clusters go.
        const cut = join(OUT, `r3-matrix-${shape.name}-${tag}-cut.mkv`);
        cutAtClusterBorder(input, cut);
        // ffmpeg itself must report no error on the cut copy, so only our length check can notice.
        const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', cut, '-f', 'null', '-'], { encoding: 'utf8' });
        assert.equal(dec.status, 0, `cut copy does not decode cleanly: ${dec.stderr}`);
        assert.equal((dec.stderr ?? '').trim(), '', `cut copy reports errors: ${dec.stderr}`);
        const r = runCli([cut, '--json']);
        assert.equal(r.code, 2, `${shape.name} start ${start} cut: ${r.stdout.slice(0, 300) + r.stderr}`);
        const rep = JSON.parse(r.stdout);
        assert.ok((Array.isArray(rep) && rep.length === 0) || rep.complete === false,
          `${shape.name} start ${start} cut must be incomplete, got: ${r.stdout.slice(0, 200)}`);
      });
  }
}

// The packet reads must follow the stream probe() chose, not a hard-coded v:0: a second video
// stream or a cover picture can sit at index 0 while the shown video starts at 10 s.
test('two video streams with -copyts: the shown stream starting at 10 s screens as complete', () => {
  const decoy = join(OUT, 'r3-twovideo-decoy.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=32x32:r=30', '-frames:v', '30',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', decoy);
  const main = join(OUT, 'r3-twovideo-main.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '90', '-vf', 'setpts=10/TB+N',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', main);
  const input = join(OUT, 'r3-twovideo.mkv');
  ff('-copyts', '-i', decoy, '-copyts', '-i', main, '-map', '0:v', '-map', '1:v', '-c', 'copy',
    '-disposition:v:0', '0', '-disposition:v:1', 'default', input);
  // The shape must be what the test claims: stream 1 is the default one and still starts at 10 s.
  const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index:stream_disposition=default',
    '-of', 'json', input], { encoding: 'utf8' });
  const streams = JSON.parse(p.stdout ?? '{}').streams ?? [];
  const def = streams.find((s: { disposition?: { default?: number } }) => s.disposition?.default === 1);
  assert.ok(def && def.index === 1, `expected stream 1 to be default, got ${p.stdout}`);
  const first = spawnSync('ffprobe', ['-v', 'error', '-select_streams', '1', '-read_intervals', '%+#8',
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', input], { encoding: 'utf8' });
  const pts = Math.min(...(first.stdout ?? '').trim().split('\n').map(Number).filter(Number.isFinite));
  assert.ok(Math.abs(pts - 10) < 0.05, `stream 1 should start at 10 s, first packet ${pts}`);
  const whole = runCli([input, '--json']);
  assert.equal(whole.code, 0, whole.stdout.slice(0, 400) + whole.stderr);
  const screened = JSON.parse(whole.stdout);
  assert.equal(screened.complete, true, `two-video: ${codes(screened)}`);
});

const coverShape = ((): string | null => {
  try {
    const cover = join(OUT, 'r3-cover.jpg');
    ff('-f', 'lavfi', '-i', 'color=c=red:s=32x32', '-frames:v', '1', cover);
    const main = join(OUT, 'r3-cover-main.mkv');
    ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '90', '-vf', 'setpts=10/TB+N',
      ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', main);
    const input = join(OUT, 'r3-cover.mkv');
    ff('-copyts', '-i', cover, '-copyts', '-i', main, '-map', '0:v', '-map', '1:v', '-c', 'copy',
      '-disposition:v:0', 'attached_pic', '-disposition:v:1', 'default', input);
    const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index:stream_disposition=default,attached_pic',
      '-of', 'json', input], { encoding: 'utf8' });
    const streams = JSON.parse(p.stdout ?? '{}').streams ?? [];
    const pic = streams.find((s: { disposition?: { attached_pic?: number } }) => s.disposition?.attached_pic === 1);
    const def = streams.find((s: { disposition?: { default?: number; attached_pic?: number } }) =>
      s.disposition?.default === 1 && !s.disposition?.attached_pic);
    return pic && def && def.index !== 0 ? input : null;
  } catch {
    return null;
  }
})();

test('a cover picture at v:0 with -copyts: the shown video starting at 10 s screens as complete',
  { skip: !coverShape && 'the cover-picture shape did not survive the Matroska mux' }, () => {
    const whole = runCli([coverShape as string, '--json']);
    assert.equal(whole.code, 0, whole.stdout.slice(0, 400) + whole.stderr);
    const screened = JSON.parse(whole.stdout);
    assert.equal(screened.complete, true, `cover picture: ${codes(screened)}`);
  });

test('a Matroska file with a held last frame really cut at 50, 90 and 99 percent still ends as incomplete', { skip: noSettsDuration }, () => {
  // 90 s long, so that even a 1 percent byte cut removes more than the half second the coverage check tolerates
  const input = join(OUT, 'round2-long-held.mkv');
  ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30', '-frames:v', '2700', '-vf', 'setpts=1.4/TB+N',
    ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-bsf:v', "setts=duration='if(eq(N\\,2699)\\,DURATION*60\\,DURATION)'", input);
  const whole = runCli([input, '--json']);
  assert.equal(whole.code, 0, whole.stdout.slice(0, 400) + whole.stderr);
  const screened = JSON.parse(whole.stdout);
  assert.equal(screened.complete, true, codes(screened));
  const buf = readFileSync(input);
  for (const pct of [50, 90, 99]) {
    const cut = join(OUT, `round2-long-cut${pct}.mkv`);
    writeFileSync(cut, buf.subarray(0, Math.floor((buf.length * pct) / 100)));
    const r = runCli([cut, '--json']);
    assert.equal(r.code, 2, `${pct}%: ${r.stdout.slice(0, 300) + r.stderr}`);
    const rep = JSON.parse(r.stdout);
    assert.ok((Array.isArray(rep) && rep.length === 0) || rep.complete === false,
      `${pct}% must be incomplete, got: ${r.stdout.slice(0, 200)}`);
  }
});
