// The web page reads a video's own frame rate from its container (it never plays dropped media).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { OUT } from './helpers.ts';
import { detectFrameRate, mp4Rate } from '../web/src/framerate.ts';
import { timedRgbFrameHeader, timedRgbHeader } from '../src/node/timed-rgb.ts';

function make(name: string, rate: string, extra: string[]): string {
  const f = join(OUT, name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=160x120:rate=${rate}`, '-t', '2', ...extra, f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return f;
}

for (const rate of ['24', '30', '30000/1001', '60000/1001', '60']) {
  const want = rate.includes('/') ? Number(rate.split('/')[0]) / Number(rate.split('/')[1]) : Number(rate);
  test(`frame rate from MP4 and WebM containers: ${rate}`, async () => {
    const tag = rate.replace('/', '_');
    for (const [ext, args] of [
      ['.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']],
      ['.mov', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']],
      ['.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']],
      ['.webm', ['-c:v', 'libvpx-vp9', '-b:v', '200k', '-deadline', 'realtime']],
    ] as const) {
      const f = make(`rate-${tag}-${args.length}${ext}`, rate, [...args]);
      const r = await detectFrameRate(await openAsBlob(f));
      assert.ok(r, `${ext} ${rate}: no rate`);
      assert.ok(Math.abs(r!.fps - want) < 0.01, `${ext} ${rate}: ${r!.fps}`);
      assert.ok(Math.abs(r!.maxFps - r!.fps) < 1e-9, `${ext} ${rate}: up to ${r!.maxFps}`);
    }
  });
}

test('fragmented MP4 and unknown containers give no rate (the page then warns)', async () => {
  const frag = make('rate-frag.mp4', '30', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov']);
  assert.equal(await detectFrameRate(await openAsBlob(frag)), null);
  assert.equal(await detectFrameRate(new Blob([new Uint8Array(64)])), null);
});

test('a short burst of fast frames in a variable frame rate MP4 sets the fastest rate', async () => {
  // 60 s at 30 fps with 12 frames at 60 fps after 10 s: under 1% of the frames, so a percentile missed it
  const base = make('rate-burst-base.mp4', '30', ['-t', '60', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '600']);
  const f = join(OUT, 'rate-burst.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', base, '-c', 'copy', '-bsf:v', "setts=ts='if(lt(N\\,300)\\,N/30\\,if(lt(N\\,312)\\,10+(N-300)/60\\,10.2+(N-312)/30))/TB'", f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const rate = await detectFrameRate(await openAsBlob(f));
  assert.ok(rate);
  assert.ok(Math.abs(rate!.fps - 30) < 0.01, String(rate!.fps));
  assert.ok(Math.abs(rate!.maxFps - 60) < 0.01, String(rate!.maxFps));
  // a single short frame (a timestamp glitch) is not a sustained rate
  const g = join(OUT, 'rate-glitch.mp4');
  const r2 = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', base, '-c', 'copy', '-bsf:v', "setts=ts='if(lt(N\\,300)\\,N/30\\,(N+0.5)/30)/TB'", g], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const gl = await detectFrameRate(await openAsBlob(g));
  assert.ok(gl && Math.abs(gl.maxFps - 30) < 0.01, String(gl?.maxFps));
});

/** The movie box of an MP4 with one video track, from its frame durations in milliseconds and any display offsets. */
function movie(durations: number[], offsets?: number[]): Uint8Array {
  const u32 = (...v: number[]) => {
    const b = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
    return b;
  };
  const box = (type: string, ...parts: Buffer[]) => Buffer.concat([u32(8 + Buffer.concat(parts).length), Buffer.from(type), ...parts]);
  const stts = box('stts', u32(0, durations.length, ...durations.flatMap((d) => [1, d])));
  const ctts = offsets ? [box('ctts', u32(0, offsets.length, ...offsets.flatMap((d) => [1, d])))] : [];
  return box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, 0, 0)), box('hdlr', u32(0, 0), Buffer.from('vide'), u32(0, 0, 0)), box('minf', box('stbl', stts, ...ctts))));
}

test('short frames between long ones set the fastest rate, so a strobe is not taken for a slow video', () => {
  // white for 33 ms, black for 125 ms: over 6 flashes a second, which 8 samples a second mostly miss
  const strobe = mp4Rate(movie(Array.from({ length: 41 }, (_, i) => (i % 2 ? 33 : 125))))!;
  assert.ok(Math.abs(strobe.maxFps - 1000 / 33) < 0.01, String(strobe.maxFps));
  // one or two short frames a second are not a rate, and neither is the rounding of 24 fps to milliseconds
  const rare = mp4Rate(movie(Array.from({ length: 80 }, (_, i) => (i % 8 === 7 ? 33 : 125))))!;
  assert.equal(rare.maxFps, 8);
  const rounded = mp4Rate(movie(Array.from({ length: 48 }, (_, i) => (i % 3 ? 42 : 41))))!;
  assert.equal(rounded.maxFps, rounded.fps);
});

test('a WebM with short frames between long ones is not taken for its average rate', async () => {
  // DefaultDuration holds one number, the average. Two pictures a second, and in the fourth second 10 flashes of 20 ms.
  const times = Array.from({ length: 34 }, (_, i) => (i < 6 ? i * 500 : i < 26 ? 3000 + Math.floor((i - 6) / 2) * 100 + (i % 2) * 20 : (i - 18) * 500));
  const file = (ms: number[], average: number) => new Blob([
    timedRgbHeader(2, 2, average),
    ...ms.map((t) => Buffer.concat([timedRgbFrameHeader(12, t * 1000, 1000), Buffer.alloc(12)])),
  ]);
  const strobe = await detectFrameRate(file(times, 8 / 34));
  assert.ok(Math.abs(strobe!.fps - 4.25) < 0.01, String(strobe!.fps));
  assert.ok(strobe!.maxFps > 45 && strobe!.maxFps <= 50, String(strobe!.maxFps));
  // a constant rate whose times are rounded to 1 ms, stored out of order, stays what it is
  const steady = await detectFrameRate(file(Array.from({ length: 60 }, (_, i) => Math.round(((i ^ 1) * 1000) / 45)), 1 / 45));
  assert.equal(steady!.maxFps, steady!.fps);
});

test('fragmented MP4 with samples in the movie box still has unknown frame rate', async () => {
  // Without empty_moov, the sample table describes only the first group of pictures.
  // The first second plays at 24 fps and the rest at 48 fps.
  const file = make('rate-frag-initial.mp4', '48', [
    '-vf', 'setpts=N+min(N\\,24)', '-vsync', 'passthrough', '-c:v', 'libx264', '-bf', '0', '-g', '24', '-movflags', 'frag_keyframe',
  ]);
  assert.equal(await detectFrameRate(await openAsBlob(file)), null);
});

test('three brief frames count even with other short frames between them', () => {
  // A 25 fps clip with four 10 ms flashes. The 25 ms frames are also under
  // two thirds of the median but should not hide the faster flashes.
  const rate = mp4Rate(movie([...Array(32).fill(40), ...Array(4).fill([10, 40, 25, 40]).flat()]))!;
  assert.equal(rate.fps, 25);
  assert.equal(rate.maxFps, 100);
});

test('Matroska block times count when TrackType comes before TrackNumber', async () => {
  const header = timedRgbHeader(2, 2, 1 / 25);
  const offset = header.indexOf(Buffer.from('d7810173c58101838101', 'hex'));
  assert.ok(offset >= 0);
  header.set(Buffer.from('83810173c58101d78101', 'hex'), offset);
  const times = [0, 40, 80, 90, 100, 110, 120, 160, 200];
  const file = new Blob([header, ...times.map((ms, i) => Buffer.concat([
    timedRgbFrameHeader(12, ms * 1000, ((times[i + 1] ?? 240) - ms) * 1000), Buffer.alloc(12),
  ]))]);
  const rate = await detectFrameRate(file);
  assert.ok(rate && rate.maxFps > 60, JSON.stringify(rate));
});

test('reordered MP4 frames use presentation intervals for the sampling warning', async () => {
  const base = make('rate-reorder-base.mp4', '25', [
    '-c:v', 'libx264', '-x264-params', 'bframes=2:b-adapt=0', '-video_track_timescale', '1000',
  ]);
  // Leave the decode clock alone. Delay every other picture in the first
  // second by 30 ms, so it shows for only 10 ms before the next picture.
  const file = join(OUT, 'rate-reorder.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', base, '-c', 'copy',
    '-bsf:v', "setts=pts='PTS+30*lt(PTS,1000)*mod(PTS/40,2)'", '-video_track_timescale', '1000', file],
    { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const packets = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts', '-of', 'json', file], { encoding: 'utf8' });
  const pts: number[] = JSON.parse(packets.stdout).packets.map((p: { pts: number }) => p.pts);
  assert.ok(pts.some((t, i) => t < pts[i - 1]));
  assert.deepEqual(pts.sort((a, b) => a - b).slice(0, 7), [0, 70, 80, 150, 160, 230, 240]);
  const rate = await detectFrameRate(await openAsBlob(file));
  assert.equal(rate?.fps, 25);
  assert.equal(rate?.maxFps, 100);
});

test('unusual display offsets do not hide the rate', () => {
  const steady = Array(60).fill(20);
  const read = (offsets: number[], durations = steady) => mp4Rate(movie(durations, offsets));
  // QuickTime files have negative offsets in version 0, which calls them unsigned.
  assert.deepEqual(read(Array.from({ length: 60 }, (_, i) => [0, 20, -20][i % 3])), { fps: 50, maxFps: 50, container: 'mp4' });
  // Frames without an offset are shown at their decode time.
  for (const some of [[], [0, 0, 0]]) assert.equal(read(some)?.maxFps, 50);
  // Two frames at one time show as one, and a frame without a duration shifts no other.
  assert.equal(read([20, ...Array(59).fill(0)])?.fps, 50);
  assert.equal(read(Array(61).fill(0), [20, 0, ...Array(59).fill(20)])?.maxFps, 50);
});

test('a double speed movie edit cannot use the unedited sampling rate', async () => {
  for (const ext of ['mp4', 'mov']) {
    const file = make('rate-edit.' + ext, '40', ['-c:v', 'libx264', '-bf', '0', '-use_editlist', '1']);
    const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
    const edit = data.indexOf('elst');
    assert.ok(edit > 0);
    assert.equal(data.readUInt32BE(edit + 8), 1);
    const rate = edit + (data[edit + 4] === 1 ? 28 : 20);
    assert.equal(data.readUInt32BE(rate), 65536);
    data.writeUInt32BE(2 * 65536, rate);
    assert.equal(await detectFrameRate(new Blob([data])), null);
  }
});

test('a truncated edit list header cannot establish the video rate', async () => {
  const file = make('rate-short-edit.mp4', '25', ['-c:v', 'libx264', '-bf', '0', '-use_editlist', '1']);
  const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
  const edit = data.indexOf('elst');
  assert.ok(edit > 0);
  const size = data.readUInt32BE(edit - 4);
  // The last byte of the entry count is missing. The next box starts with a zero byte.
  data.writeUInt32BE(15, edit - 4);
  data.writeUInt32BE(size - 15, edit + 11);
  data.write('free', edit + 15);
  assert.equal(await detectFrameRate(new Blob([data])), null);
});

test('a video that starts after its sound keeps its rate', async () => {
  // The delay is an empty entry in the edit list, before the entry for the video.
  const video = make('rate-delay-video.mp4', '25', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  const file = join(OUT, 'rate-delay.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=3', '-itsoffset', '0.2', '-i', video,
    '-map', '1:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'aac', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
  const edit = data.indexOf('elst');
  assert.equal(data.readUInt32BE(edit + 8), 2);
  assert.equal(data.readInt32BE(edit + (data[edit + 4] === 1 ? 24 : 16)), -1);
  const rate = await detectFrameRate(new Blob([data]));
  assert.ok(rate && Math.abs(rate.fps - 25) < 0.01, String(rate?.fps));
  // Two entries that both show video can cut a hold short.
  data.writeInt32BE(0, edit + (data[edit + 4] === 1 ? 24 : 16));
  if (data[edit + 4] === 1) data.writeInt32BE(0, edit + 20);
  assert.equal(await detectFrameRate(new Blob([data])), null);
});
