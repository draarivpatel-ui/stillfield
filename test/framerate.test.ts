// The web page reads a video's own frame rate from its container (it never plays dropped media).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAsBlob, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { OUT, lastMdat } from './helpers.ts';
import { passthroughArgs } from '../src/node/ffmpeg.ts';
import { cutShort, detectFrameRate, mp4Rate, shownTrackId } from '../web/src/framerate.ts';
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

test('fragmented MP4 now gives its rate from the fragments, unknown containers still give none', async () => {
  const frag = make('rate-frag.mp4', '30', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov']);
  const rate = await detectFrameRate(await openAsBlob(frag));
  assert.ok(rate, 'fragmented MP4 should now give a rate');
  assert.ok(Math.abs(rate!.fps - 30) < 0.01, `fps: ${rate!.fps}`);
  assert.ok(rate!.frames, 'fragmented MP4 should give frame times');
  assert.equal(await detectFrameRate(new Blob([new Uint8Array(64)])), null);
});

test('a cut MP4 is found by its sample tables, and data behind a whole one is not a cut', async () => {
  const file = make('rate-cut-short.mp4', '24', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']);
  const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
  assert.equal(await cutShort(new Blob([data])), 'whole');
  // The last 5 percent of the bytes gone: the sample tables still point at the missing chunks.
  const cut = data.subarray(0, Math.floor(data.length * 0.95));
  assert.equal(await cutShort(new Blob([cut])), 'cut');
  // Data of the camera behind a whole video is no sign of a cut, whatever its first bytes look like,
  // even when they parse as a media box that declares bytes past the end of the file.
  const headerTail = (type: string, bytes: number) => {
    const b = Buffer.alloc(bytes);
    b.writeUInt32BE(0x7fffffff, 0);
    b.write(type, 4, 4, 'latin1');
    return b;
  };
  for (const more of [
    Buffer.from('camera data, not a box'),
    Buffer.alloc(40),
    Buffer.from([0, 0, 0, 2, 9, 9, 9, 9, 9]),
    headerTail('moof', 8),
    headerTail('mdat', 24),
    headerTail('sidx', 40),
  ]) {
    assert.equal(await cutShort(new Blob([data, more])), 'whole');
  }
});

test('the cut check runs on fragmented MP4, and a clean box border is not called a cut', async () => {
  const frag = make('rate-frag-cut.mp4', '30', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov']);
  const data = Buffer.from(await (await openAsBlob(frag)).arrayBuffer());
  // The rate is now read from the fragments.
  const rate = await detectFrameRate(new Blob([data]));
  assert.ok(rate && Math.abs(rate.fps - 30) < 0.01, `fps: ${rate?.fps}`);
  // A fragmented recording stopped at a clean box border is not provably cut.
  assert.equal(await cutShort(new Blob([data])), null);
  // A free space box after the last fragment says nothing about pictures, even when its size is wrong.
  const free = Buffer.alloc(8);
  free.writeUInt32BE(100, 0);
  free.write('free', 4, 4, 'latin1');
  assert.equal(await cutShort(new Blob([data, free])), null);
  // Cut inside media data: the mdat header declares bytes past the end, but with no readable sample table
  // the answer is 'maybe', never a proven cut.
  const mdat = lastMdat(data);
  assert.ok(mdat, 'the fragmented file should have an mdat box');
  const cutAt = mdat.start + 8 + Math.floor((mdat.end - mdat.start - 8) / 2);
  assert.ok(cutAt > mdat.start + 8 && cutAt < mdat.end, 'the cut should be inside the media data');
  const cut = data.subarray(0, cutAt);
  assert.equal(await cutShort(new Blob([cut])), 'maybe');
});

test('the cut check does not hang on the frame rate, and never walks a WebM', async () => {
  // One video track whose edit list the rate reader refuses, so detectFrameRate gives no rate at all.
  // The sample tables are still readable and decide the cut question on their own.
  const u32 = (...v: number[]) => {
    const b = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
    return b;
  };
  const box = (type: string, ...parts: Buffer[]) => Buffer.concat([u32(8 + Buffer.concat(parts).length), Buffer.from(type), ...parts]);
  const full = (type: string, ...parts: Buffer[]) => box(type, u32(0), ...parts);
  const build = (mediaBytes: number) => {
    const ftyp = box('ftyp', Buffer.from('isom'), u32(0), Buffer.from('isom'));
    const elst = full('elst', u32(1, 1000, 0, 0x00010001)); // a speed change: the rate reader refuses it
    const stbl = box(
      'stbl',
      full('stsd', u32(1), box('avc1', u32(0, 1), Buffer.alloc(70))),
      full('stts', u32(1, 10, 40)),
      full('stsc', u32(1, 1, 10, 1)), // one chunk holding all 10 samples
      full('stsz', u32(100, 10)), // 100 bytes each
      full('stco', u32(1, 0)), // chunk offset patched below
    );
    const trak = box('trak', box('edts', elst), box('mdia', box('mdhd', u32(0, 0, 0, 1000, 0, 0)), box('hdlr', u32(0, 0), Buffer.from('vide'), u32(0, 0, 0)), box('minf', stbl)));
    const moov = box('moov', trak);
    const mdat = box('mdat', Buffer.alloc(mediaBytes));
    const file = Buffer.concat([ftyp, moov, mdat]);
    return { file, moovStart: ftyp.length, mdatPayload: ftyp.length + moov.length + 8 };
  };
  // Patch the single stco entry to the mdat payload: find the stco box inside moov and write the offset.
  const patch = (file: Buffer, moovStart: number, mdatPayload: number) => {
    const at = file.indexOf(Buffer.from('stco'), moovStart);
    assert.ok(at > 0, 'no stco box');
    file.writeUInt32BE(mdatPayload, at + 12); // fourcc, version/flags and entry count, then the first entry
  };
  const whole = build(1000);
  patch(whole.file, whole.moovStart, whole.mdatPayload);
  assert.equal(await detectFrameRate(new Blob([whole.file])), null); // the rate reader refuses the edit list
  assert.equal(await cutShort(new Blob([whole.file])), 'whole');
  const short = build(1000);
  patch(short.file, short.moovStart, short.mdatPayload);
  const cut = short.file.subarray(0, short.file.length - 50); // the last half of the one chunk is gone
  assert.equal(await cutShort(new Blob([cut])), 'cut');
});

test('a WebM or Matroska file that declares more than it holds is cut short, wherever it ends', async () => {
  const webm = readFileSync(make('rate-cut-check.webm', '24', ['-c:v', 'libvpx-vp9', '-b:v', '200k', '-deadline', 'realtime']));
  const mkv = readFileSync(make('rate-cut-check.mkv', '24', ['-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p']));
  for (const data of [webm, mkv]) {
    const whole = (await detectFrameRate(new Blob([data])))!;
    assert.equal(await cutShort(new Blob([data])), null);
    assert.equal(whole.cut, false);
    assert.equal(whole.frames!.to, 48);
    assert.equal(await cutShort(new Blob([data, new Uint8Array(500)])), null); // more behind the end is no cut
    // Every byte of the last second or so: the header of a block, its picture, the next one, the index behind them.
    const all = Array.from(whole.frames!.at);
    let last = 48;
    for (let end = data.length - 1; end > data.length - 4000 && end > 1000; end -= end > data.length - 400 ? 1 : 7) {
      const blob = new Blob([data.subarray(0, end)]);
      assert.equal(await cutShort(blob), 'short', `cut at ${end}`);
      const rate = (await detectFrameRate(blob))!;
      assert.equal(rate.cut, true);
      const left = Array.from(rate.frames!.at);
      assert.deepEqual(left, all.slice(0, left.length), `cut at ${end}`); // no time is made up
      assert.ok(left.length <= last);
      last = left.length;
    }
    assert.ok(last < 48);
    // A writer that never knew the size of the Segment. Only a part cut in the middle proves something then.
    const open = Buffer.from(data);
    const at = open.indexOf(Buffer.from('18538067', 'hex')) + 4;
    assert.equal(open[at], 0x01);
    open.fill(0xff, at + 1, at + 8);
    assert.equal(await cutShort(new Blob([open])), null);
    assert.equal(await cutShort(new Blob([open.subarray(0, open.length >> 1)])), 'short');
    // Two files one after the other, and the second one is cut.
    assert.equal(await cutShort(new Blob([data, data])), null);
    assert.equal(await cutShort(new Blob([data, data.subarray(0, data.length >> 1)])), 'short');
  }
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
function movie(durations: number[], offsets?: number[], timescale = 1000, listed = durations.length, color?: { primaries: number; transfer: number }): Uint8Array {
  const u32 = (...v: number[]) => {
    const b = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
    return b;
  };
  const u16 = (...v: number[]) => {
    const b = Buffer.alloc(v.length * 2);
    v.forEach((x, i) => b.writeUInt16BE(x, i * 2));
    return b;
  };
  const box = (type: string, ...parts: Buffer[]) => Buffer.concat([u32(8 + Buffer.concat(parts).length), Buffer.from(type), ...parts]);
  const stts = box('stts', u32(0, durations.length, ...durations.flatMap((d) => [1, d])));
  const stsz = box('stsz', u32(0, 1, listed));
  const ctts = offsets ? [box('ctts', u32(0, offsets.length, ...offsets.flatMap((d) => [1, d])))] : [];
  const stsd = color
    ? [box('stsd', u32(0, 1), box('avc1', Buffer.alloc(78), box('colr', Buffer.from('nclx'), u16(color.primaries, color.transfer, 9), Buffer.from([0]))))]
    : [];
  return box('trak', box('mdia', box('mdhd', u32(0, 0, 0, timescale, 0, 0)), box('hdlr', u32(0, 0), Buffer.from('vide'), u32(0, 0, 0)), box('minf', box('stbl', stts, ...stsd, ...ctts, stsz))));
}

test('HDR color metadata is read from synthetic MP4 and WebM containers', async () => {
  const pq = mp4Rate(movie(new Array(48).fill(40), undefined, 1000, 48, { primaries: 9, transfer: 16 }));
  assert.equal(pq?.primaries, 'bt2020');
  assert.equal(pq?.transfer, 'smpte2084');
  const hlg = mp4Rate(movie(new Array(48).fill(40), undefined, 1000, 48, { primaries: 9, transfer: 18 }));
  assert.equal(hlg?.transfer, 'arib-std-b67');

  const size = (length: number) => {
    let bytes = 1;
    while (length >= 2 ** (7 * bytes) - 1) bytes++;
    const out = Buffer.alloc(bytes);
    out.writeUIntBE(length + 2 ** (7 * bytes), 0, bytes);
    return out;
  };
  const element = (id: string, ...parts: Buffer[]) => Buffer.concat([
    Buffer.from(id, 'hex'),
    size(parts.reduce((length, part) => length + part.length, 0)),
    ...parts,
  ]);
  const integer = (id: string, value: number) => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64BE(BigInt(value));
    const first = out.findIndex((byte) => byte !== 0);
    return element(id, out.subarray(first < 0 ? 7 : first));
  };
  const colour = element('55b0', integer('55bb', 9), integer('55ba', 16), integer('55b1', 9));
  const track = element('ae', integer('d7', 1), integer('83', 1), integer('23e383', 41666666), element('e0', colour));
  const file = new Blob([element('1a45dfa3'), element('18538067', element('1654ae6b', track))]);
  const webm = await detectFrameRate(file);
  assert.equal(webm?.primaries, 'bt2020');
  assert.equal(webm?.transfer, 'smpte2084');
});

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

test('fragmented MP4 with samples in the movie box reads them together with the fragments', async () => {
  // Without empty_moov, the sample table describes the first group of pictures and the fragments
  // hold the rest. The first second plays at 24 fps and the rest at 48 fps.
  const file = make('rate-frag-initial.mp4', '48', [
    '-vf', 'setpts=N+min(N\\,24)', ...passthroughArgs(), '-c:v', 'libx264', '-bf', '0', '-g', '24', '-movflags', 'frag_keyframe',
  ]);
  const rate = await detectFrameRate(await openAsBlob(file));
  assert.ok(rate, 'should read a rate from moov samples plus fragments');
  assert.ok(rate!.frames, 'should give frame times');
  // The typical rate is the median: half the frames at 24 fps, half at 48 fps.
  assert.ok(rate!.fps >= 24 && rate!.fps <= 48, `fps: ${rate!.fps}`);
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
  const { frames, ...rate } = read(Array.from({ length: 60 }, (_, i) => [0, 20, -20][i % 3]))!;
  assert.deepEqual(rate, { fps: 50, maxFps: 50, container: 'mp4' });
  assert.equal(frames?.to, 60);
  // Frames without an offset are shown at their decode time.
  for (const some of [[], [0, 0, 0]]) assert.equal(read(some)?.maxFps, 50);
  // Two frames at one time show as one, and a frame without a duration shifts no other.
  assert.equal(read([20, ...Array(59).fill(0)])?.fps, 50);
  assert.equal(read(Array(61).fill(0), [20, 0, ...Array(59).fill(20)])?.maxFps, 50);
});

test('MP4 zero final sample durations keep the frame starts that are known', () => {
  // One frame has no frame rate, but its start is still exact. fps 0 and maxFps Infinity say that
  // the file gives times without a rate.
  const one = mp4Rate(movie([0]))!;
  assert.ok(one, 'one zero-duration frame should still give its start');
  assert.equal(one.fps, 0);
  assert.equal(one.maxFps, Infinity);
  assert.deepEqual(round(one.frames?.at), [0]);
  assert.equal(one.frames?.end, 0);

  // A positive first frame gives the rate; the zero final hold does not discard its successor.
  const two = mp4Rate(movie([40, 0]))!;
  assert.ok(two, 'a zero final duration should not discard known frame starts');
  assert.equal(two.fps, 25);
  assert.equal(two.maxFps, 25);
  assert.deepEqual(round(two.frames?.at), [0, 0.04]);
  assert.equal(two.frames?.end, 0.04);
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

const round = (times?: Float64Array) => Array.from(times ?? [], (t) => Math.round(t * 1e4) / 1e4);

test('the time of every MP4 frame is read, in the order shown', () => {
  assert.deepEqual(round(mp4Rate(movie([50, 80, 20, 40]))!.frames?.at), [0, 0.05, 0.13, 0.15]);
  // B frames are stored out of order: shown at 40, 160, 80 and 120 ms.
  assert.deepEqual(round(mp4Rate(movie([40, 40, 40, 40], [40, 120, 0, 0]))!.frames?.at), [0.04, 0.08, 0.12, 0.16]);
  assert.equal(mp4Rate(movie([1, 1, 1], undefined, 120))!.frames?.at[1], 1 / 120);
  // The end is that of the picture shown last, not of the one stored last.
  assert.equal(Math.round(mp4Rate(movie([50, 80, 20, 40]))!.frames!.end! * 1e4) / 1e4, 0.19);
  assert.equal(Math.round(mp4Rate(movie([40, 60, 40, 40], [40, 120, 0, 0]))!.frames!.end! * 1e4) / 1e4, 0.22);
  // A list that does not cover every picture in the file proves nothing about the others.
  assert.equal(mp4Rate(movie([40, 40, 40], undefined, 1000, 4))!.frames, null);
});

test('an edit list moves the times and says which frames it leaves out', async () => {
  const base = make('times-edit.mp4', '25', ['-c:v', 'libx264', '-x264-params', 'bframes=2:b-adapt=0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '1000']);
  const whole = (await detectFrameRate(await openAsBlob(base)))!.frames!;
  assert.deepEqual(round(whole.at).slice(0, 3), [0, 0.04, 0.08]);
  assert.deepEqual([whole.from, whole.to], [0, 50]);
  const data = Buffer.from(await (await openAsBlob(base)).arrayBuffer());
  const edit = data.indexOf('elst');
  assert.equal(data.readUInt32BE(edit + 4), 0);
  data.writeUInt32BE(1000, edit + 12); // one second is shown
  data.writeInt32BE(data.readInt32BE(edit + 16) + 100, edit + 16); // from 100 ms, inside the third frame
  const cut = (await detectFrameRate(new Blob([data])))!.frames!;
  assert.deepEqual(round(cut.at).slice(0, 4), [-0.1, -0.06, -0.02, 0.02]);
  assert.deepEqual([cut.from, cut.to], [3, 28]);
});

test('a WebM without a frame rate still gives the time of every frame', async () => {
  const times = [0, 40, 70, 200];
  const file = (extra: Buffer[] = []) => new Blob([
    timedRgbHeader(2, 2), ...times.map((t) => Buffer.concat([timedRgbFrameHeader(12, t * 1000, 1000), Buffer.alloc(12)])), ...extra,
  ]);
  const rate = await detectFrameRate(file());
  assert.deepEqual(round(rate?.frames?.at), [0, 0.04, 0.07, 0.2]);
  assert.equal(rate?.maxFps, Infinity);
  // What cannot be read could hold more frames.
  assert.equal(await detectFrameRate(file([Buffer.alloc(16)])), null);
});

test('a VP8 picture that is never shown is not a frame to read', async () => {
  const header = timedRgbHeader(2, 2, 0.04);
  const name = Buffer.from('868e565f554e434f4d50524553534544', 'hex'); // CodecID V_UNCOMPRESSED
  const at = header.indexOf(name);
  assert.ok(at > 0);
  // The same length again: CodecID V_VP8, then an element to skip.
  header.set(Buffer.concat([Buffer.from('8685565f565038ec87', 'hex'), Buffer.alloc(7)]), at);
  const frame = (ms: number, first: number) => Buffer.concat([timedRgbFrameHeader(12, ms * 1000, 1000), Buffer.from([first]), Buffer.alloc(11)]);
  const rate = await detectFrameRate(new Blob([header, frame(0, 0x10), frame(40, 0x11), frame(41, 0x01), frame(80, 0x11)]));
  assert.deepEqual(round(rate?.frames?.at), [0, 0.04, 0.08]);
});

// Synthetic MP4 builders for the cut-check tests below: every box is written by hand, no ffmpeg needed.
const cutU32 = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
  return b;
};
const cutBox = (type: string, ...parts: Buffer[]) => Buffer.concat([cutU32(8 + Buffer.concat(parts).length), Buffer.from(type), ...parts]);
const cutFull = (type: string, ...parts: Buffer[]) => cutBox(type, cutU32(0), ...parts);

/** A sample description entry whose data reference index is `ref`. */
const cutDesc = (kind: string, ref: number) => {
  const payload = Buffer.alloc(kind === 'soun' ? 28 : 78);
  payload.writeUInt16BE(ref, 6);
  return cutBox(kind === 'soun' ? 'mp4a' : 'avc1', payload);
};

/** A version 0 sound description, with the fields the cut check reads. */
const cutSound = (type: string, channels: number, bits: number, compressionId = 0) => {
  const payload = Buffer.alloc(28);
  payload.writeUInt16BE(1, 6);
  payload.writeUInt16BE(channels, 16);
  payload.writeUInt16BE(bits, 18);
  payload.writeInt16BE(compressionId, 20);
  return cutBox(type, payload);
};

/** A dref entry: its flags say whether the data is inside this file. */
const cutUrl = (self: boolean, type = 'url ') => cutBox(type, cutU32(self ? 1 : 0));

/** One track: handler `kind`, one sample description, optional dinf/dref entries, `chunks` stco offsets, and
 *  sample `sizes` in stsz, or in stz2 at `field` bits each. `uniform` states one size for all of them. `stbl`
 *  false leaves out the sample table, `stco` false the chunk offsets. `desc` replaces the sample description and
 *  `use` is the number of the one the samples name. */
const cutTrack = (o: {
  kind: string;
  ref?: number;
  dref?: Buffer[];
  chunks?: number[];
  sizes?: number[];
  field?: number;
  stbl?: boolean;
  stco?: boolean;
  desc?: Buffer;
  use?: number;
  uniform?: number;
}): Buffer => {
  const minf: Buffer[] = [];
  if (o.dref) minf.push(cutBox('dinf', cutFull('dref', cutU32(o.dref.length), ...o.dref)));
  if (o.stbl !== false) {
    const stbl: Buffer[] = [cutFull('stsd', cutU32(1), o.desc ?? cutDesc(o.kind, o.ref ?? 1))];
    if (o.chunks && o.sizes) {
      stbl.push(cutFull('stsc', cutU32(1), cutU32(1, o.sizes.length / Math.max(1, o.chunks.length), o.use ?? 1)));
      if (o.field) {
        const head = Buffer.alloc(12);
        head[7] = o.field;
        head.writeUInt32BE(o.sizes.length, 8);
        let data: Buffer;
        if (o.field === 16) {
          data = Buffer.alloc(o.sizes.length * 2);
          o.sizes.forEach((s, i) => data.writeUInt16BE(s, i * 2));
        } else if (o.field === 8) data = Buffer.from(o.sizes);
        else {
          data = Buffer.alloc(Math.ceil(o.sizes.length / 2));
          o.sizes.forEach((s, i) => { data[i >> 1] |= (s & 0xf) << (i % 2 ? 0 : 4); });
        }
        stbl.push(cutBox('stz2', head, data));
      } else if (o.uniform) stbl.push(cutFull('stsz', cutU32(o.uniform, o.sizes.length)));
      else stbl.push(cutFull('stsz', cutU32(0), cutU32(o.sizes.length), ...o.sizes.map((s) => cutU32(s))));
      if (o.stco !== false) stbl.push(cutFull('stco', cutU32(o.chunks.length), ...o.chunks.map((c) => cutU32(c))));
    }
    minf.push(cutBox('stbl', ...stbl));
  }
  return cutBox('trak', cutBox('mdia', cutBox('hdlr', cutU32(0, 0), Buffer.from(o.kind), cutU32(0, 0, 0)), cutBox('minf', ...minf)));
};

/** A whole file: ftyp, one moov with the tracks `make` builds, and an mdat of `media` bytes. `at` is the mdat
 *  payload offset, for chunk offsets that point into the file. */
const cutFile = (make: (at: number) => Buffer[], media: number): Buffer => {
  const ftyp = cutBox('ftyp', Buffer.from('isom'), cutU32(0), Buffer.from('isom'));
  const probe = cutBox('moov', ...make(0));
  const at = ftyp.length + probe.length + 8;
  const moov = cutBox('moov', ...make(at));
  if (moov.length !== probe.length) throw new Error('moov size changed between passes');
  return Buffer.concat([ftyp, moov, cutBox('mdat', Buffer.alloc(media))]);
};

test('a data reference into another file makes the cut answer unknown, never a cut', async () => {
  // One video track, ten 100-byte samples in one chunk at offset 5000, past the end of these small files.
  const track = (dref: Buffer[] | undefined, at: number) => cutTrack({ kind: 'vide', dref, chunks: [at], sizes: Array(10).fill(100) });
  const past = 5000;
  // The dref entry says the samples live in another file, so the offsets prove nothing about this one.
  assert.equal(await cutShort(new Blob([cutFile(() => [track([cutUrl(false)], past)], 100)])), null);
  // A self-contained reference, or no dref at all, keeps the answer the offsets give.
  assert.equal(await cutShort(new Blob([cutFile(() => [track([cutUrl(true)], past)], 100)])), 'cut');
  assert.equal(await cutShort(new Blob([cutFile(() => [track(undefined, past)], 100)])), 'cut');
  // QuickTime writes its own files with an alis entry that has the same flag.
  assert.equal(await cutShort(new Blob([cutFile(() => [track([cutUrl(true, 'alis')], past)], 100)])), 'cut');
  assert.equal(await cutShort(new Blob([cutFile((at) => [track([cutUrl(true, 'alis')], at)], 2000)])), 'whole');
  assert.equal(await cutShort(new Blob([cutFile(() => [track([cutUrl(false, 'alis')], past)], 100)])), null);
  // Offsets inside the file prove nothing either when the reference points elsewhere.
  assert.equal(await cutShort(new Blob([cutFile((at) => [track([cutUrl(false)], at)], 2000)])), null);
  // An external track cannot turn a healthy self-contained track into a cut.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    track([cutUrl(false)], past),
    cutTrack({ kind: 'soun', chunks: [at], sizes: Array(10).fill(100) }),
  ], 2000)])), null);
});

test('stz2 tables are read like stsz, and an unreadable audio track forbids a whole answer', async () => {
  const video = (at: number) => cutTrack({ kind: 'vide', chunks: [at], sizes: Array(10).fill(100) });
  // Video whole, audio in stz2 with its bytes past the end: only the table form differs from stsz.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    video(at),
    cutTrack({ kind: 'soun', chunks: [5000], sizes: Array(10).fill(100), field: 8 }),
  ], 2000)])), 'cut');
  // The same audio inside the file is whole, in stz2 as in stsz.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    video(at),
    cutTrack({ kind: 'soun', chunks: [at + 500], sizes: Array(10).fill(100), field: 8 }),
  ], 2000)])), 'whole');
  // 4-bit and 16-bit stz2 sizes read the same way.
  for (const field of [4, 16]) {
    const sizes = Array(10).fill(field === 4 ? 9 : 100);
    assert.equal(await cutShort(new Blob([cutFile(() => [cutTrack({ kind: 'vide', chunks: [5000], sizes, field })], 100)])), 'cut');
  }
  // An audio track whose tables cannot be read (no chunk offsets) forbids 'whole' from the video alone.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    video(at),
    cutTrack({ kind: 'soun', chunks: [at], sizes: Array(10).fill(100), stco: false }),
  ], 2000)])), null);
  // A track of another kind without tables changes nothing.
  assert.equal(await cutShort(new Blob([cutFile((at) => [video(at), cutTrack({ kind: 'text', stbl: false })], 2000)])), 'whole');
  // An stz2 field size that is not 4, 8 or 16 cannot be read.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    video(at),
    cutTrack({ kind: 'soun', chunks: [5000], sizes: Array(10).fill(100), field: 32 }),
  ], 2000)])), null);
});

test('a zero-byte sample references no data, so its chunk offset is not a cut', async () => {
  // One sample of zero bytes in a chunk past the end: no byte is missing.
  assert.equal(await cutShort(new Blob([cutFile(() => [cutTrack({ kind: 'vide', chunks: [5000], sizes: [0] })], 100)])), null);
  // A zero-byte chunk beside a real one: only the real bytes count.
  assert.equal(await cutShort(new Blob([cutFile((at) => [cutTrack({ kind: 'vide', chunks: [5000, at], sizes: [0, 100] })], 2000)])), 'whole');
});

test('old compressed QuickTime sound counts samples, not bytes, so it proves no cut', async () => {
  const video = (at: number) => cutTrack({ kind: 'vide', chunks: [at], sizes: Array(10).fill(100) });
  const sound = (desc: Buffer, at: number, uniform: number) => cutTrack({ kind: 'soun', desc, chunks: [at], sizes: Array(6000).fill(uniform), uniform });
  const answer = (desc: Buffer, uniform = 1) => cutShort(new Blob([cutFile((at) => [video(at), sound(desc, at + 1000, uniform)], 2000)]));
  // 6000 samples of MACE 6:1 take 1000 bytes, all in the file. The table states 6000 sizes of one byte.
  assert.equal(await answer(cutSound('MAC6', 1, 16)), null);
  assert.equal(await answer(cutSound('ima4', 2, 16, -1)), null);
  // Older writers state one byte for 16 bit sound too.
  assert.equal(await answer(cutSound('twos', 2, 16)), null);
  // Compression ID -2 says the sizes are real, and one byte a sample is right for 8 bit mono and for u-law.
  for (const desc of [cutSound('ima4', 1, 16, -2), cutSound('raw ', 1, 8), cutSound('ulaw', 1, 16)]) assert.equal(await answer(desc), 'cut');
  // Equal sizes above one byte are ordinary for ISO sound.
  assert.equal(await answer(cutSound('mp4a', 2, 16), 100), 'cut');
});

test('a sample description, a data reference or a chunk that is missing leaves the answer open', async () => {
  const sizes = Array(10).fill(100);
  const broken = [
    { use: 2 }, // the table names a second description, there is only one
    { ref: 2, dref: [cutUrl(true)] }, // the description names a second reference, there is only one
    { chunks: [] }, // ten samples and no chunk that holds them
  ];
  for (const part of broken) {
    for (const media of [100, 6000]) {
      assert.equal(await cutShort(new Blob([cutFile(() => [cutTrack({ kind: 'vide', chunks: [5000], sizes, ...part })], media)])), null);
    }
    // Beside a whole video, the sound that cannot be checked forbids 'whole'.
    assert.equal(await cutShort(new Blob([cutFile((at) => [
      cutTrack({ kind: 'vide', chunks: [at], sizes }),
      cutTrack({ kind: 'soun', chunks: [at], sizes, ...part }),
    ], 2000)])), null);
  }
  // A sound track without any sample is an ordinary empty track.
  assert.equal(await cutShort(new Blob([cutFile((at) => [
    cutTrack({ kind: 'vide', chunks: [at], sizes }),
    cutTrack({ kind: 'soun', chunks: [], sizes: [] }),
  ], 2000)])), 'whole');
});

// ---------------------------------------------------------------- fragmented MP4 tests

/** A tkhd box with the given track ID, version 0. */
const fragTkhd = (id: number) => cutBox('tkhd', cutU32(0, 0, 0, id, 0, 0, 0, 0, 0, 0));

/** An mdhd box with the given timescale, version 0. */
const fragMdhd = (timescale: number) => cutBox('mdhd', cutU32(0, 0, 0, timescale, 0, 0));

/** An hdlr box for a video track. */
const fragVide = () => cutBox('hdlr', cutU32(0, 0), Buffer.from('vide'), cutU32(0, 0, 0));

/** A trex box: track ID, default sample description index, duration, size, flags. */
const fragTrex = (id: number, dur: number, size = 100, flags = 0) =>
  cutBox('trex', cutU32(0, id, 1, dur, size, flags));

/** A tfhd box: flags, track ID, then optional fields per the flags. */
const fragTfhd = (flags: number, id: number, ...fields: number[]) =>
  cutBox('tfhd', cutU32(flags, id), ...fields.map((f) => cutU32(f)));

/** A tfdt box: version, then the base decode time (u32 for v0, u64 for v1). */
const fragTfdt = (version: number, time: number) =>
  version === 0
    ? cutBox('tfdt', cutU32(0, time))
    : cutBox('tfdt', Buffer.from([1, 0, 0, 0]), cutU32(Math.floor(time / 2 ** 32), time >>> 0));

/** A trun box. `flags` uses the standard trun flag bits; `samples` are the per-sample fields. */
const fragTrun = (version: number, flags: number, count: number, ...sampleFields: number[]) =>
  cutBox('trun', Buffer.from([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), cutU32(count), ...sampleFields.map((f) => cutU32(f)));

/**
 * A fragmented MP4 file: ftyp, moov (with mvex/trex and one video trak), then the given moof boxes.
 * The video trak has the given timescale and track ID, and optional initial samples in its stbl.
 */
const fragFile = (o: {
  timescale?: number;
  trackId?: number;
  trexDur?: number;
  initialDurations?: number[];
  initialOffsets?: number[];
  /** An edit list with one entry: where the video starts (media ticks) and how much of it is shown (movie ticks). */
  edit?: { start: number; length: number };
  moofs: Buffer[];
  extraTopLevel?: Buffer[];
}): Buffer => {
  const timescale = o.timescale ?? 1000;
  const trackId = o.trackId ?? 1;
  const ftyp = cutBox('ftyp', Buffer.from('isom'), cutU32(0), Buffer.from('isom'));
  const trex = fragTrex(trackId, o.trexDur ?? 0);
  const mvex = cutBox('mvex', trex);
  const stblParts: Buffer[] = [];
  if (o.initialDurations) {
    stblParts.push(cutFull('stsd', cutU32(1), cutDesc('vide', 1)));
    stblParts.push(cutBox('stts', cutU32(0, o.initialDurations.length, ...o.initialDurations.flatMap((d) => [1, d]))));
    if (o.initialOffsets) {
      stblParts.push(cutBox('ctts', cutU32(0, o.initialOffsets.length, ...o.initialOffsets.flatMap((d) => [1, d]))));
    }
    stblParts.push(cutFull('stsz', cutU32(0, o.initialDurations.length), ...o.initialDurations.map(() => cutU32(100))));
    stblParts.push(cutFull('stsc', cutU32(1, 1, o.initialDurations.length, 1)));
    stblParts.push(cutFull('stco', cutU32(1, 0)));
  }
  const stbl = cutBox('stbl', ...stblParts);
  const minf = cutBox('minf', stbl);
  const mdia = cutBox('mdia', fragMdhd(timescale), fragVide(), minf);
  // Version 0 elst, one entry at normal speed (rate 0x00010000): segment duration, media time, rate.
  const edts = o.edit ? cutBox('edts', cutFull('elst', cutU32(1, o.edit.length, o.edit.start, 0x00010000))) : undefined;
  const trak = cutBox('trak', fragTkhd(trackId), ...(edts ? [edts] : []), mdia);
  const mvhd = cutBox('mvhd', cutU32(0, 0, 0, 1000, 0, 0));
  const moov = cutBox('moov', mvhd, trak, mvex);
  return Buffer.concat([ftyp, moov, ...(o.extraTopLevel ?? []), ...o.moofs]);
};

test('fragmented MP4: a cut in a metadata box between fragments still warns', async () => {
  // The complete file shape has one fragment, then the metadata box, then another fragment. Cutting
  // inside the metadata box removes everything after it; only free space and an ID3v1 tag are known
  // harmless enough to stay silent.
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 1)));
  const before = fragFile({ trexDur: 40, moofs: [moof] });
  const cutInside = (type: string) => {
    const full = cutBox(type, Buffer.alloc(20));
    const withFollowing = Buffer.concat([before, full, moof]);
    return withFollowing.subarray(0, before.length + 12);
  };
  const metadataAnswers = [];
  for (const type of ['emsg', 'styp']) metadataAnswers.push(await cutShort(new Blob([cutInside(type)])));
  assert.deepEqual(metadataAnswers, ['maybe', 'maybe'], 'emsg and styp between fragments must keep the uncertain warning');
  assert.equal(await cutShort(new Blob([cutInside('zzzz')])), 'maybe', 'an unknown box keeps the uncertain warning');
  for (const type of ['free', 'skip']) {
    assert.equal(await cutShort(new Blob([cutInside(type)])), null, `${type} is only free space`);
  }
  const id3 = Buffer.alloc(128);
  id3.write('TAG', 0, 3, 'latin1');
  assert.equal(await cutShort(new Blob([Buffer.concat([before, id3])])), null, 'an ID3v1 tail is not box structure');
});

test('fragmented MP4: trex default duration gives every frame the same time step', async () => {
  // trex says every sample lasts 40 ticks on a 1000 ticks/s clock: 25 fps.
  // One moof, one traf, one trun with no per-sample fields: 10 samples at the default duration.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(0, 0, 10), // no data_offset, no per-sample fields
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate, 'no rate');
  assert.equal(rate!.fps, 25);
  assert.equal(rate!.maxFps, 25);
  assert.deepEqual(round(rate!.frames?.at), Array.from({ length: 10 }, (_, i) => i * 0.04));
});

test('fragmented MP4: tfhd default duration overrides trex', async () => {
  // trex says 40, tfhd says 50: the tfhd value wins for this fragment.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0x000008, 1, 50), // default-sample-duration-present, duration=50
      fragTfdt(0, 0),
      fragTrun(0, 0, 5),
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.equal(rate!.fps, 20); // 1000/50
  assert.deepEqual(round(rate!.frames?.at), [0, 0.05, 0.1, 0.15, 0.2]);
});

test('fragmented MP4: zero final sample durations keep the frame starts that are known', async () => {
  // ffmpeg 7.1 writes an indeterminate duration of zero for the last sample of a stream. When the
  // next fragment has its own tfdt, even a zero duration at an earlier fragment end leaves every start known.
  const zeroMoof = (time: number) => cutBox('moof',
    cutBox('traf',
      fragTfhd(0x000008, 1, 0),
      fragTfdt(0, time),
      fragTrun(0, 0, 1),
    ),
  );
  const rate = await detectFrameRate(new Blob([fragFile({ trexDur: 0, moofs: [zeroMoof(0), zeroMoof(40), zeroMoof(80)] })]));
  assert.ok(rate, 'zero final durations should not discard known tfdt frame starts');
  assert.equal(rate!.fps, 25);
  assert.equal(rate!.maxFps, 25);
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08]);

  // One frame has no frame rate at all, but its start is still exact. fps 0 and maxFps Infinity
  // say that the file gives times without a rate.
  const one = await detectFrameRate(new Blob([fragFile({ trexDur: 0, moofs: [zeroMoof(1000)] })]));
  assert.ok(one, 'one zero-duration frame should still give its start');
  assert.equal(one!.fps, 0);
  assert.equal(one!.maxFps, Infinity);
  assert.deepEqual(round(one!.frames?.at), [1]);

  // A zero duration before another sample in the same timed run makes that later start unknowable.
  const unknown = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(0, 0x000100, 2, 0, 40),
    ),
  );
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [unknown] })])), null);

  // The same rule applies to initial samples in moov. A final zero there keeps its own start, and the
  // next fragment's tfdt makes the rest exact; a zero before another untimed sample is refused.
  const initial = await detectFrameRate(new Blob([fragFile({ trexDur: 0, initialDurations: [40, 0], moofs: [zeroMoof(80)] })]));
  assert.ok(initial, 'a zero final initial sample should not discard known frame starts');
  assert.deepEqual(round(initial!.frames?.at), [0, 0.04, 0.08]);
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 0, initialDurations: [0, 40], moofs: [zeroMoof(80)] })])), null);
});

test('fragmented MP4: trun per-sample durations override the defaults', async () => {
  // trun carries its own durations: 40, 40, 80, 40.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(0, 0x000100, 4, 40, 40, 80, 40), // sample-duration-present
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08, 0.16]);
});

test('fragmented MP4: tfdt version 1 gives a 64-bit base decode time', async () => {
  // tfdt v1 with a base time of 2^32 + 100: the first frame starts there.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(1, 2 ** 32 + 100),
      fragTrun(0, 0, 3),
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  const at = round(rate!.frames?.at);
  assert.ok(Math.abs(at[0] - (2 ** 32 + 100) / 1000) < 1e-6, `first at ${at[0]}`);
  assert.ok(Math.abs(at[1] - (2 ** 32 + 140) / 1000) < 1e-6, `second at ${at[1]}`);
});

test('fragmented MP4: trun version 1 has signed composition offsets, version 0 unsigned', async () => {
  // Three samples at dts 0, 40, 80. Composition offsets shift when they are shown.
  // Version 1: offsets are signed, so -40 moves the second frame before the first.
  // Fields are interleaved per sample: dur0, cto0, dur1, cto1, dur2, cto2.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(1, 0x000100 | 0x000800, 3,
        40, 40,   // sample 0: dur=40, cto=40
        40, -40,  // sample 1: dur=40, cto=-40 (signed in v1)
        40, 0,    // sample 2: dur=40, cto=0
      ),
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  // dts: 0, 40, 80. pts = dts + cto: 40, 0, 80. Sorted: 0, 40, 80.
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08]);
});

test('fragmented MP4: several truns in one traf accumulate decode time', async () => {
  // Two truns in one traf: first has 2 samples, second has 3. No tfdt on the second trun.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(0, 0, 2), // 2 samples at default duration
      fragTrun(0, 0, 3), // 3 more samples, dts continues
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08, 0.12, 0.16]);
});

test('fragmented MP4: several trafs in one moof, only the video track is read', async () => {
  // Two trafs: one for track 1 (video), one for track 2 (audio, different track ID).
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 2), // audio track, skipped
      fragTfdt(0, 0),
      fragTrun(0, 0, 100),
    ),
    cutBox('traf',
      fragTfhd(0, 1), // video track
      fragTfdt(0, 0),
      fragTrun(0, 0, 5),
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.equal(rate!.frames?.at.length, 5); // only the video track's 5 samples
});

test('fragmented MP4: several moof boxes accumulate', async () => {
  // Two separate moof boxes, each with one traf and one trun.
  const moof1 = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 3)));
  const moof2 = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 120), fragTrun(0, 0, 2)));
  const file = fragFile({ trexDur: 40, moofs: [moof1, moof2] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08, 0.12, 0.16]);
});

test('fragmented MP4: a tfdt that goes back before a frame already read gives no rate', async () => {
  // The first moof reads 5 samples of 40 ticks, so the next decode time is 200. A second moof
  // whose tfdt starts at 100 contradicts the frames already read: the times cannot be trusted,
  // so the old behaviour stays (no rate, even sampling and the warning).
  const moof1 = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const back = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 100), fragTrun(0, 0, 3)));
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [moof1, back] })])), null);
  // The same second moof continuing exactly where the first ended is read as before.
  const on = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 200), fragTrun(0, 0, 3)));
  const rate = await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [moof1, on] })]));
  assert.ok(rate);
  assert.equal(rate!.frames?.at.length, 8);
});

test('fragmented MP4: an edit list that ends before the last fragment frame gives no rate', async () => {
  // Ten frames at 0, 40, ... 360 ticks. An edit list is written before the fragments exist and
  // cannot know how long the video becomes: one that ends at 200 ticks would leave the last four
  // frames out without a word, so the old behaviour stays (no rate, even sampling and the warning).
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 10)));
  const cut = fragFile({ trexDur: 40, edit: { start: 0, length: 200 }, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([cut])), null);
  // One frame left out is what rounding the end costs and is allowed; an edit list that covers
  // every frame is read as before.
  const one = await detectFrameRate(new Blob([fragFile({ trexDur: 40, edit: { start: 0, length: 320 }, moofs: [moof] })]));
  assert.ok(one);
  assert.equal(one!.frames!.to - one!.frames!.from, 9);
  const whole = await detectFrameRate(new Blob([fragFile({ trexDur: 40, edit: { start: 0, length: 1000 }, moofs: [moof] })]));
  assert.ok(whole);
  assert.equal(whole!.frames!.to - whole!.frames!.from, 10);
});

test('fragmented MP4: sidx and styp boxes between fragments are skipped', async () => {
  const sidx = cutBox('sidx', cutU32(0, 1, 1, 0, 0, 0));
  const styp = cutBox('styp', Buffer.from('msdh'), cutU32(0), Buffer.from('msdh'));
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const file = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [sidx, styp] });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.equal(rate!.frames?.at.length, 5);
});

test('fragmented MP4: initial samples in moov combine with fragment samples', async () => {
  // Two initial samples in moov's stbl (40 ticks each), then a moof with 3 more samples.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 80), // continues after the 2 initial samples (2 * 40 = 80)
      fragTrun(0, 0, 3),
    ),
  );
  const file = fragFile({
    trexDur: 40,
    initialDurations: [40, 40],
    moofs: [moof],
  });
  const rate = await detectFrameRate(new Blob([file]));
  assert.ok(rate);
  assert.deepEqual(round(rate!.frames?.at), [0, 0.04, 0.08, 0.12, 0.16]);
});

test('fragmented MP4: a truncated trun gives no rate, keeping the old behaviour', async () => {
  // trun claims 10 samples with per-sample durations but only has room for 2.
  const truncatedTrun = cutBox('trun',
    Buffer.from([0, 0, 0x01, 0x00]), // version 0, sample-duration-present
    cutU32(10), // claims 10 samples
    cutU32(40), cutU32(40), // only 2 durations present
  );
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), truncatedTrun));
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: a moof with no video traf gives no rate', async () => {
  // The only traf is for track 2, not the video track 1.
  const moof = cutBox('moof',
    cutBox('traf', fragTfhd(0, 2), fragTfdt(0, 0), fragTrun(0, 0, 5)),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: no duration from trun, tfhd or trex gives no rate', async () => {
  // trex has duration 0, tfhd has no duration flag, trun has no per-sample durations.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1), // no default-sample-duration-present
      fragTfdt(0, 0),
      fragTrun(0, 0, 5), // no per-sample durations
    ),
  );
  const file = fragFile({ trexDur: 0, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: a truncated tfhd gives no rate', async () => {
  // tfhd claims default-sample-duration-present but the field is missing.
  const badTfhd = cutBox('tfhd', cutU32(0x000008, 1)); // flag set, no duration field
  const moof = cutBox('moof', cutBox('traf', badTfhd, fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: too many samples gives no rate', async () => {
  // A trun claiming more than the 1M sample limit.
  const moof = cutBox('moof',
    cutBox('traf',
      fragTfhd(0, 1),
      fragTfdt(0, 0),
      fragTrun(0, 0, 1_000_001),
    ),
  );
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: runs of another track that only claim many samples do not freeze the page', async () => {
  const real = readFileSync(make('claims.mp4', '30', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof']));
  // 16 bytes each, and each says that it holds a million samples of one byte.
  const claims = Array.from({ length: 200 }, () => fragTrun(0, 0, 1_000_000));
  const moof = (time: number) => cutBox('moof',
    cutBox('traf', fragTfhd(0x000010, 2, 1), ...claims),
    cutBox('traf', fragTfhd(0x020008, 1, 512), fragTfdt(0, time), fragTrun(0, 0x000200, 1, 10)));
  const file = Buffer.concat([real, ...Array.from({ length: 100 }, (_, i) => moof(100_000 + i * 512))]);
  const start = performance.now();
  const rate = await detectFrameRate(new Blob([file]), true);
  const ms = performance.now() - start;
  assert.equal(rate?.samples?.list.length, 160);
  assert.ok(ms < 2000, `${Math.round(ms)} ms for ${file.length} bytes`);
});

test('fragmented MP4: real ffmpeg files match ffprobe packet times', async () => {
  // Make a real fragmented MP4 with ffmpeg and compare every frame time with ffprobe.
  // packet=pts_time reads from the container, as this code does, rather than from decoded frames.
  for (const fragFlags of ['frag_keyframe+empty_moov', 'frag_keyframe', 'frag_keyframe+empty_moov+default_base_moof']) {
    const file = make(`rate-frag-${fragFlags.replace(/\+/g, '_')}.mp4`, '30', [
      '-c:v', 'libx264', '-bf', '2', '-g', '15', '-pix_fmt', 'yuv420p',
      '-movflags', fragFlags,
    ]);
    const rate = await detectFrameRate(await openAsBlob(file));
    assert.ok(rate, `${fragFlags}: no rate`);
    assert.ok(rate!.frames, `${fragFlags}: no frame times`);
    // Compare with ffprobe packet times (container level, sorted into display order).
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time',
      '-of', 'csv=p=0', file,
    ], { encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    const expected = probe.stdout.trim().split('\n').map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
    const actual = Array.from(rate!.frames!.at.slice(rate!.frames!.from, rate!.frames!.to)).sort((a, b) => a - b);
    // The container can hold one more packet than ffprobe reports when the last packet sits exactly
    // at the duration boundary; compare the frames both sides agree on.
    const n = Math.min(actual.length, expected.length);
    assert.ok(Math.abs(actual.length - expected.length) <= 1, `${fragFlags}: frame count ${actual.length} vs ${expected.length}`);
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(actual[i] - expected[i]) < 0.001, `${fragFlags}: frame ${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
});

test('ordinary MP4 with trailing junk after the last box still gives its rate', async () => {
  // detectFrameRate used to return mp4Rate as soon as moov was read. Walking to the end of the
  // file first let a few junk bytes after the last box spoil an ordinary file.
  const file = make('rate-trailing-junk.mp4', '24', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']);
  const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
  // Three junk bytes: too few for a box header.
  const withJunk = Buffer.concat([data, Buffer.from([0x00, 0x00, 0x00])]);
  const rate = await detectFrameRate(new Blob([withJunk]));
  assert.ok(rate, 'trailing junk must not spoil an ordinary MP4');
  assert.ok(Math.abs(rate!.fps - 24) < 0.01, `fps: ${rate!.fps}`);
});

test('fragmented MP4: a moof whose children do not fill it exactly gives no rate', async () => {
  // The traf box claims to be larger than the moof that holds it: the moof is damaged and must
  // not be read in part as if it were complete.
  const traf = cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5));
  // Patch the traf size to run past the end of the moof.
  const badTraf = Buffer.from(traf);
  badTraf.writeUInt32BE(traf.length + 100, 0);
  const moof = cutBox('moof', badTraf);
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: a traf whose children do not fill it exactly gives no rate', async () => {
  // Leftover bytes inside the traf that are too small for a box header.
  const trafPayload = Buffer.concat([
    fragTfhd(0, 1),
    fragTfdt(0, 0),
    fragTrun(0, 0, 5),
    Buffer.from([0x00, 0x00, 0x00]), // 3 leftover bytes
  ]);
  const traf = cutBox('traf', trafPayload);
  const moof = cutBox('moof', traf);
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

test('fragmented MP4: a broken top-level box after moov gives no rate', async () => {
  // A box header that declares more bytes than the file holds, after a fragmented moov.
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const file = fragFile({ trexDur: 40, moofs: [moof] });
  // Append a box header claiming 1000 bytes when only 8 are left.
  const broken = Buffer.concat([file, cutU32(1000), Buffer.from('junk')]);
  assert.equal(await detectFrameRate(new Blob([broken])), null);
});

test('a fragmented MP4 cut inside its first moof keeps the incomplete warning', async () => {
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const whole = fragFile({ trexDur: 40, moofs: [moof] });
  const firstMoof = whole.length - moof.length;
  for (const bytes of [8, 16]) {
    assert.equal(await cutShort(new Blob([whole.subarray(0, firstMoof + bytes)])), 'maybe', `${bytes} bytes of the first moof`);
  }
});

test('fragmented MP4: a damaged stts count of four billion gives no rate instead of freezing', async () => {
  // The stts entry count is 0xffffffff: expanding it would hang the page.
  const ftyp = cutBox('ftyp', Buffer.from('isom'), cutU32(0), Buffer.from('isom'));
  const stts = cutBox('stts', cutU32(0, 1, 0xffffffff, 40));
  const stbl = cutBox('stbl', stts);
  const minf = cutBox('minf', stbl);
  const mdia = cutBox('mdia', fragMdhd(1000), fragVide(), minf);
  const trak = cutBox('trak', fragTkhd(1), mdia);
  const mvex = cutBox('mvex', fragTrex(1, 40));
  const mvhd = cutBox('mvhd', cutU32(0, 0, 0, 1000, 0, 0));
  const moov = cutBox('moov', mvhd, trak, mvex);
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const file = Buffer.concat([ftyp, moov, moof]);
  const start = Date.now();
  assert.equal(await detectFrameRate(new Blob([file])), null);
  assert.ok(Date.now() - start < 5000, 'must not hang on a damaged stts count');
});

test('fragmented MP4: mvex present but no moof box at all gives no rate', async () => {
  // The file claims to be fragmented but has no fragments: the frames are not there.
  const ftyp = cutBox('ftyp', Buffer.from('isom'), cutU32(0), Buffer.from('isom'));
  const stbl = cutBox('stbl');
  const minf = cutBox('minf', stbl);
  const mdia = cutBox('mdia', fragMdhd(1000), fragVide(), minf);
  const trak = cutBox('trak', fragTkhd(1), mdia);
  const mvex = cutBox('mvex', fragTrex(1, 40));
  const mvhd = cutBox('mvhd', cutU32(0, 0, 0, 1000, 0, 0));
  const moov = cutBox('moov', mvhd, trak, mvex);
  const file = Buffer.concat([ftyp, moov]);
  assert.equal(await detectFrameRate(new Blob([file])), null);
});

// ---------------------------------------------------------------- sidx, moof budget and field bounds (review round 3)

/** A sidx box: version 0 or 1, first_offset, and references of [reference_type, referenced_size]. */
const fragSidx = (version: number, firstOffset: number, refs: [number, number][], reserved = 0) => {
  const head = version === 1
    ? cutU32(0x01000000, 1, 1000, 0, 0, Math.floor(firstOffset / 2 ** 32), firstOffset >>> 0, (reserved << 16) | refs.length)
    : cutU32(0, 1, 1000, 0, firstOffset, (reserved << 16) | refs.length);
  const body = refs.map(([type, size]) => cutU32(((type << 31) | size) >>> 0, 1000, 0));
  return cutBox('sidx', head, ...body);
};

/** The top level boxes of an MP4 file, with their byte ranges. */
function topLevelBoxes(b: Buffer): { type: string; start: number; end: number }[] {
  const out: { type: string; start: number; end: number }[] = [];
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

test('fragmented MP4: a sidx that lists segments past the end of the file proves a cut', async () => {
  // One moof after the sidx. A reference that covers exactly the moof reaches the end of the file
  // and proves nothing; one byte more reaches past it, and the file itself declares bytes missing.
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const whole = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 0, [[0, moof.length]])] });
  assert.equal(await cutShort(new Blob([whole])), null);
  const short = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 0, [[0, moof.length + 1]])] });
  assert.equal(await cutShort(new Blob([short])), 'cut');
  // Version 1 (64-bit earliest time and first_offset) says the same.
  const short1 = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(1, 0, [[0, moof.length + 1]])] });
  assert.equal(await cutShort(new Blob([short1])), 'cut');
  // A nested sidx reference (type 1) counts the same way, by size.
  const nested = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 0, [[1, moof.length + 1]])] });
  assert.equal(await cutShort(new Blob([nested])), 'cut');
  // first_offset counts from the end of the sidx box too.
  const offset = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 100, [[0, moof.length]])] });
  assert.equal(await cutShort(new Blob([offset])), 'cut');
});

test('fragmented MP4: an odd sidx box says nothing, even when a lenient read would reach past the end', async () => {
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const huge = moof.length + 1000;
  // The count names two references but the box holds one: not read at all.
  const truncated = cutBox('sidx', cutU32(0, 1, 1000, 0, 0, 2), cutU32((0 << 31) | huge, 1000, 0));
  assert.equal(await cutShort(new Blob([fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [truncated] })])), null);
  // A nonzero reserved field.
  const reserved = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 0, [[0, huge]], 1)] });
  assert.equal(await cutShort(new Blob([reserved])), null);
  // A version above 1.
  const v2 = cutBox('sidx', Buffer.from([2, 0, 0, 0]), cutU32(1, 1000, 0, 0, 1), cutU32(huge, 1000, 0));
  assert.equal(await cutShort(new Blob([fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [v2] })])), null);
  // Extra bytes after the references.
  const padded = Buffer.concat([fragSidx(0, 0, [[0, huge]]), Buffer.alloc(4)]);
  const paddedBox = cutBox('sidx', padded.subarray(8));
  assert.equal(await cutShort(new Blob([fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [paddedBox] })])), null);
});

test('fragmented MP4: a sidx without references says nothing, whatever its first_offset', async () => {
  // reference_count 0: the box indexes no material, and first_offset is the distance to the first
  // byte of the indexed material, so it points at nothing. A nonzero first_offset must not reach
  // past the end of a whole file and call it cut.
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  for (const sidx of [fragSidx(0, 1000, []), fragSidx(1, 1000, [])]) {
    const whole = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [sidx] });
    assert.equal(await cutShort(new Blob([whole])), null);
  }
  // A sidx that does list a segment past the end still proves a cut: the check stays as loud.
  const listed = fragFile({ trexDur: 40, moofs: [moof], extraTopLevel: [fragSidx(0, 0, [[0, moof.length + 1]])] });
  assert.equal(await cutShort(new Blob([listed])), 'cut');
});

test('fragmented MP4: more than 100,000 moof boxes give no rate, keeping the old behaviour', async () => {
  // A degenerate file with a fragment per sample: 100,001 moof boxes, one sample each at the trex
  // default duration. Reading them all would serialize hundreds of thousands of small reads before
  // any frame is screened, so the budget stops the walk before any fragment is read.
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTrun(0, 0, 1)));
  const head = fragFile({ trexDur: 40, moofs: [] });
  const file = Buffer.alloc(head.length + moof.length * 100_001);
  head.copy(file, 0);
  for (let i = 0; i < 100_001; i++) moof.copy(file, head.length + i * moof.length);
  assert.equal(await detectFrameRate(new Blob([file])), null);
  // One moof fewer is under the budget and read as before.
  const under = Buffer.alloc(head.length + moof.length * 100_000);
  head.copy(under, 0);
  for (let i = 0; i < 100_000; i++) moof.copy(under, head.length + i * moof.length);
  const rate = await detectFrameRate(new Blob([under]));
  assert.ok(rate, '100,000 moof boxes are within the budget');
  assert.equal(rate!.frames?.at.length, 100_000);
});

test('fragmented MP4: a tfhd whose skipped optional fields run past the box end gives no rate', async () => {
  // tfhd declares a base_data_offset (flag 0x000001) but the box ends after the track ID: the
  // cursor would advance past the end unchecked and the fragment would be read with defaults.
  const noBase = cutBox('moof', cutBox('traf', fragTfhd(0x000001, 1), fragTrun(0, 0, 5)));
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [noBase] })])), null);
  // The same with a sample_description_index (flag 0x000002) declared and absent.
  const noIndex = cutBox('moof', cutBox('traf', fragTfhd(0x000002, 1), fragTrun(0, 0, 5)));
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [noIndex] })])), null);
  // Both fields present and inside the box are read as before.
  const full = cutBox('moof', cutBox('traf', fragTfhd(0x000003, 1, 0, 0, 1), fragTrun(0, 0, 5)));
  const rate = await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [full] })]));
  assert.ok(rate);
  assert.equal(rate!.frames?.at.length, 5);
});

test('fragmented MP4: a trun whose skipped sample fields run past the box end gives no rate', async () => {
  // trun carries per-sample sizes and flags (fields the reader only skips) for 2 samples, but the
  // box holds one sample's fields. Every field, skipped or read, is checked against the box end.
  const truncated = cutBox('trun',
    Buffer.from([0, 0, 0x06, 0x00]), // version 0, sample-size and sample-flags present
    cutU32(2), // claims 2 samples
    cutU32(100, 0x01010000), // only one sample's size and flags
  );
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), truncated));
  assert.equal(await detectFrameRate(new Blob([fragFile({ trexDur: 40, moofs: [moof] })])), null);
});

test('a real fragmented MP4 with a sidx is not called cut when whole, and is called cut when a listed segment is missing', async () => {
  // Several segments, made with ffmpeg on the CI runner. dash writes a sidx before each segment;
  // global_sidx writes one sidx at the start listing every segment.
  for (const flags of ['dash+frag_keyframe', 'frag_keyframe+empty_moov+global_sidx']) {
    const file = make(`rate-sidx-${flags.replace(/\+/g, '_')}.mp4`, '30', [
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-movflags', flags,
    ]);
    const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
    const boxes = topLevelBoxes(data);
    assert.ok(boxes.filter((b) => b.type === 'sidx').length >= 1, `${flags}: no sidx box`);
    assert.ok(boxes.filter((b) => b.type === 'moof').length >= 3, `${flags}: not several segments`);
    // Whole: every segment the sidx lists is inside the file.
    assert.equal(await cutShort(new Blob([data])), null, `${flags}: a whole file must not be called cut`);
    // The last segment removed at a box border (its moof and mdat gone): the sidx still lists it.
    const lastMoof = boxes.map((b) => b.type).lastIndexOf('moof');
    const cut = data.subarray(0, boxes[lastMoof].start);
    assert.equal(await cutShort(new Blob([cut])), 'cut', `${flags}: a listed segment missing must be called cut`);
  }
});

test('a dash recording stopped exactly between two segments is not provably cut', async () => {
  // dash writes a sidx before each segment. Removing the last whole segment, sidx included, leaves
  // every remaining sidx satisfied: a clean box border proves nothing missing, so the file may pass.
  const file = make('rate-sidx-clean-stop.mp4', '30', [
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-movflags', 'dash+frag_keyframe',
  ]);
  const data = Buffer.from(await (await openAsBlob(file)).arrayBuffer());
  const boxes = topLevelBoxes(data);
  const lastSidx = boxes.map((b) => b.type).lastIndexOf('sidx');
  assert.ok(lastSidx > 0, 'no sidx box');
  const stopped = data.subarray(0, boxes[lastSidx].start);
  assert.equal(await cutShort(new Blob([stopped])), null);
  // But stopping after the last sidx, before the segment it lists, is provably cut.
  const lastMoof = boxes.map((b) => b.type).lastIndexOf('moof');
  const cut = data.subarray(0, boxes[lastMoof].start);
  assert.equal(await cutShort(new Blob([cut])), 'cut');
});

test('healthy ordinary MP4 box layouts stay whole in the web cut check', async () => {
  const input = make('web-layout-moov-end.mp4', '24', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  const ordinary = readFileSync(input);
  assert.equal(topLevelBoxes(ordinary).at(-1)?.type, 'moov', 'this ordinary MP4 should have its moov at the end');
  assert.equal(await cutShort(await openAsBlob(input)), 'whole');

  const fast = make('web-layout-faststart.mp4', '24', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']);
  const fastbuf = readFileSync(fast);
  const boxes = topLevelBoxes(fastbuf);
  const media = boxes.at(-1);
  assert.equal(media?.type, 'mdat', 'the faststart file should end in its media box');
  assert.equal(await cutShort(await openAsBlob(fast)), 'whole');

  const spacer = (type: string) => {
    const b = Buffer.alloc(8);
    b.writeUInt32BE(8, 0);
    b.write(type, 4, 4, 'latin1');
    return b;
  };
  assert.equal(await cutShort(new Blob([fastbuf, spacer('free'), spacer('skip')])), 'whole', 'free and skip boxes are healthy filler');

  const zeroEnd = Buffer.from(fastbuf);
  assert.ok(media && zeroEnd.readUInt32BE(media.start) === media.end - media.start, 'the media box should use a 32 bit size');
  zeroEnd.writeUInt32BE(0, media!.start);
  assert.equal(await cutShort(new Blob([zeroEnd])), 'whole', 'an mdat of size 0 reaches exactly the end of the file');
});

test('WebM uses the VP9 key frame profile and bit depth when the track has no CodecPrivate', async () => {
  const file = make('vp9-10.webm', '8', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p10le']);
  const rate = await detectFrameRate(await openAsBlob(file), true);
  assert.match(rate?.samples?.config.codec ?? '', /^vp09\.02\.\d\d\.10$/);
});

test('an MP4 cover picture is not counted as a second video track', () => {
  const tkhd = (id: number) => cutBox('tkhd', cutU32(1, 0, 0, id));
  const vide = () => cutBox('hdlr', cutU32(0, 0), Buffer.from('vide'), cutU32(0, 0, 0));
  const mdhd = () => cutBox('mdhd', cutU32(0, 0, 0, 1000, 0, 0));
  const timing = (samples: number) => [
    cutBox('stts', cutU32(0, samples, ...Array.from({ length: samples }, () => [1, 40]).flat())),
    cutBox('stsz', cutU32(0, 1, samples)),
  ];
  const track = (id: number, samples: number, entryType = 'avc1', extra: Buffer[] = []) => {
    const stsd = cutFull('stsd', cutU32(1), cutBox(entryType, Buffer.alloc(78)));
    const stbl = cutBox('stbl', stsd, ...timing(samples));
    return cutBox('trak', tkhd(id), ...extra, cutBox('mdia', mdhd(), vide(), cutBox('minf', stbl)));
  };
  const main = track(1, 4);
  const rateOf = (...tracks: Buffer[]) => mp4Rate(Buffer.concat(tracks));
  assert.equal(rateOf(main)?.fps, 25, 'the synthetic main video track should be readable');

  for (const type of ['jpeg', 'png ']) {
    const rate = rateOf(main, track(2, 1, type));
    assert.equal(rate?.fps, 25, `${type}: the ordinary video should still be timed`);
    assert.equal(rate?.videoTracks, undefined, `${type}: one still picture is cover art, not a second video track`);
    const preferredCover = mp4Rate(Buffer.concat([main, track(2, 1, type)]), false, '2');
    assert.equal(preferredCover?.fps, 25, `${type}: the fallback is still the ordinary video`);
    assert.equal(preferredCover?.videoTracks, 1, `${type}: the one playable track is named with the uncertainty`);
    assert.equal(preferredCover?.trackCertain, false, `${type}: cover art cannot confirm the shown track`);
    const preferredMain = mp4Rate(Buffer.concat([main, track(2, 1, type)]), false, '1');
    assert.equal(preferredMain?.videoTracks, undefined, `${type}: the real track id confirms the choice`);
  }

  const chaptered = cutBox('tref', cutBox('chap', cutU32(2)));
  const thumbnail = cutBox('tref', cutBox('thmb', cutU32(1)));
  const mainChap = track(1, 4, 'avc1', [chaptered]);
  const chapterRate = rateOf(mainChap, track(2, 4, 'avc1'));
  assert.equal(chapterRate?.fps, 25, 'the ordinary video beside a chapter thumbnail should still be timed');
  assert.equal(chapterRate?.videoTracks, undefined, 'a chapter video track is attached art, not a second programme');
  const thumbRate = rateOf(main, track(2, 4, 'avc1', [thumbnail]));
  assert.equal(thumbRate?.fps, 25, 'the ordinary video beside a thumbnail should still be timed');
  assert.equal(thumbRate?.videoTracks, undefined, 'a thmb reference marks its own track as a thumbnail');

  const wrongWay = rateOf(track(1, 4, 'avc1', [cutBox('tref', cutBox('thmb', cutU32(2)))]), track(2, 2, 'avc1'));
  assert.equal(wrongWay?.frames?.at.length, 4, 'a film that names its thumbnails is not the thumbnail');
  assert.equal(wrongWay?.trackCertain, false);

  const first = track(1, 4);
  const second = track(2, 4);
  const pair = rateOf(first, second);
  assert.equal(pair?.fps, 25, 'two real video tracks should still be readable');
  assert.equal(pair?.videoTracks, 2, 'two real video tracks still count as two');
  assert.equal(pair?.trackCertain, false, 'two real video tracks still warn as uncertain');
});

test('a JPEG or PNG cover that ffmpeg stores as a track of its own is not a second video', async () => {
  const film = make('cover-film.mp4', '30', ['-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p']);
  const run = (out: string, ...args: string[]) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, join(OUT, out)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return join(OUT, out);
  };
  for (const kind of ['jpg', 'png']) {
    const cover = run(`cover.${kind}`, '-i', film, '-frames:v', '1');
    for (const ext of ['mp4', 'mov']) {
      for (const [name, inputs] of [['after', [film, cover]], ['before', [cover, film]]] as const) {
        const both = run(`cover-${kind}-${name}.${ext}`, '-i', inputs[0], '-i', inputs[1], '-map', '0:v', '-map', '1:v', '-c', 'copy');
        const rate = await detectFrameRate(await openAsBlob(both));
        assert.ok(rate && Math.abs(rate.fps - 30) < 0.02, `${ext}, ${kind} ${name} the film: the film is timed, got ${rate?.fps}`);
        assert.equal(rate.videoTracks, undefined, `${ext}, ${kind} ${name} the film: a cover is not a second video`);
      }
    }
  }
  // A real MPEG-4 Part 2 video is an mp4v entry too. It stays a video, also with one picture.
  const old = make('cover-mpeg4.mp4', '30', ['-c:v', 'mpeg4']);
  const one = run('cover-one.mp4', '-i', old, '-frames:v', '1', '-c', 'copy');
  for (const other of [old, one]) {
    const pair = run('cover-two-films.mp4', '-i', film, '-i', other, '-map', '0:v', '-map', '1:v', '-c', 'copy');
    const rate = await detectFrameRate(await openAsBlob(pair));
    assert.equal(rate?.videoTracks, 2);
    assert.equal(rate?.trackCertain, false);
  }
});

test('an MP4 with several video tracks times the enabled track and marks the choice uncertain', async () => {
  const slow = make('multi-track-slow.mp4', '30', ['-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p']);
  const fast = make('multi-track-fast.mp4', '90', ['-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p']);
  const pair = join(OUT, 'multi-track-pair.mp4');
  const merged = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', slow, '-i', fast,
    '-map', '0:v', '-map', '1:v', '-disposition:v:0', '0', '-disposition:v:1', 'default', '-c', 'copy', pair], { encoding: 'utf8' });
  assert.equal(merged.status, 0, merged.stderr);
  const rate = await detectFrameRate(await openAsBlob(pair));
  assert.ok(rate, 'the pair should have a frame rate');
  assert.ok(Math.abs(rate.fps - 90) < 0.02, `the enabled 90 fps track should be timed, got ${rate.fps}`);
  assert.equal(rate.videoTracks, 2);
  assert.equal(rate.trackCertain, false, 'without a browser track ID the shown track is not certain');
});

test('only one selected track names the track a browser shows', () => {
  assert.equal(shownTrackId(), undefined, 'a browser without a list');
  assert.equal(shownTrackId([]), undefined);
  assert.equal(shownTrackId([{ id: '2', selected: false }]), '2', 'the only track');
  assert.equal(shownTrackId([{ id: '1', selected: false }, { id: '2', selected: true }]), '2');
  assert.equal(shownTrackId([{ id: '1', selected: false }, { id: '2', selected: false }]), undefined);
  assert.equal(shownTrackId([{ id: '1', selected: true }, { id: '2', selected: true }]), undefined, 'WebKit marks every switched-on track');
});

class CountedBlob extends Blob {
  reads = 0;
  slice(start?: number, end?: number, contentType?: string): Blob {
    this.reads++;
    return super.slice(start, end, contentType);
  }
}

test('fragmented MP4 padding boxes are walked in block reads by the rate and cut checks', async () => {
  const empty = cutBox('free');
  const count = 400_000;
  const padding = Buffer.alloc(empty.length * count);
  for (let i = 0; i < count; i++) empty.copy(padding, i * empty.length);
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const file = Buffer.concat([fragFile({ trexDur: 40, moofs: [moof] }), padding]);

  const rateBlob = new CountedBlob([file]);
  const rate = await detectFrameRate(rateBlob);
  assert.ok(rate, 'the fragment before the padding should still be read');
  assert.equal(rate.frames?.at.length, 5);
  assert.ok(rateBlob.reads < 150, `${rateBlob.reads} reads for ${count} padding boxes`);

  const cutBlob = new CountedBlob([file]);
  assert.equal(await cutShort(cutBlob), null);
  assert.ok(cutBlob.reads < 150, `${cutBlob.reads} reads for ${count} padding boxes`);
});

test('fragmented MP4 top level headers can cross a read block, including a 64 bit box size', async () => {
  const moof = cutBox('moof', cutBox('traf', fragTfhd(0, 1), fragTfdt(0, 0), fragTrun(0, 0, 5)));
  const base = fragFile({ trexDur: 40, moofs: [moof] });
  const ftypLength = base.readUInt32BE(0);
  const ftyp = base.subarray(0, ftypLength);
  const rest = base.subarray(ftypLength);
  const fillerSize = (64 << 10) - 8 - ftyp.length;
  const filler = Buffer.alloc(fillerSize);
  filler.writeUInt32BE(fillerSize, 0);
  filler.write('free', 4, 4, 'latin1');
  const wideFree = Buffer.alloc(24);
  wideFree.writeUInt32BE(1, 0);
  wideFree.write('free', 4, 4, 'latin1');
  wideFree.writeBigUInt64BE(24n, 8);
  const file = Buffer.concat([ftyp, filler, wideFree, rest]);

  const counted = new CountedBlob([file]);
  const rate = await detectFrameRate(counted);
  assert.ok(rate, 'the fragmented file should still be read');
  assert.equal(rate.frames?.at.length, 5);
  assert.ok(counted.reads < 30, `${counted.reads} reads`);
  assert.equal(await cutShort(new Blob([file])), null);
});
