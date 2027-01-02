// Saved parts of fragmented HLS streams: late first decode times, B-frame reordering, and cut-file proof.
// These tests use ffmpeg only through the public reader path and do not need the browser test dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeVideo, probe } from '../src/node/ffmpeg.ts';
import type { DecodeStatus } from '../src/node/ffmpeg.ts';
import { mp4Structure } from '../src/node/mp4-timing.ts';

interface Temp {
  root: string;
}

function temp(t: { after: (fn: () => void) => void }): Temp {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-frag-late-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root };
}

function runFfmpeg(args: string[], cwd: string): void {
  const r = spawnSync('ffmpeg', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

/** Concatenate the init segment and media segments 2 to 5 of a six-second one-second-fragment HLS stream. */
function writeHlsPart(root: string, name: string, fps: number, bf: number, audio = false): string {
  const init = `${name}-init.mp4`;
  const playlist = `${name}.m3u8`;
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=96x64:rate=${fps}:duration=6`];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:duration=6');
  args.push('-map', '0:v');
  if (audio) args.push('-map', '1:a');
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-bf', String(bf), '-g', String(fps),
    '-x264-params', bf ? 'scenecut=0:b-pyramid=normal' : 'scenecut=0',
    '-pix_fmt', 'yuv420p',
  );
  if (audio) args.push('-c:a', 'aac');
  args.push(
    '-f', 'hls', '-hls_time', '1', '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', init, '-hls_segment_filename', `${name}-seg%d.m4s`, playlist,
  );
  runFfmpeg(args, root);
  const parts = [readFileSync(join(root, init))];
  for (const n of [2, 3, 4, 5]) {
    const segment = join(root, `${name}-seg${n}.m4s`);
    assert.ok(existsSync(segment), `ffmpeg did not write ${segment}`);
    parts.push(readFileSync(segment));
  }
  const file = join(root, `${name}-late.mp4`);
  writeFileSync(file, Buffer.concat(parts));
  return file;
}

function packetCount(file: string): number {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').filter((line) => line && Number.isFinite(Number(line))).length;
}

async function readVideo(file: string) {
  const info = probe(file);
  const status: DecodeStatus = { frames: 0, lastT: 0, lastEnd: null, exitCode: null, errors: [] };
  for await (const frame of decodeVideo(file, 32, 32, { info, status })) {
    void frame;
  }
  return { info, status };
}

function readSeconds(result: { info: { fps: number }; status: DecodeStatus }): number {
  const own = result.status.lastEnd;
  return own !== null && own >= result.status.lastT ? own : result.status.lastT + 1 / result.info.fps;
}

function missingSeconds(result: { info: { fps: number; videoDuration: number | null }; status: DecodeStatus }): number {
  return (result.info.videoDuration ?? 0) - readSeconds(result);
}

interface TopBox {
  type: string;
  start: number;
  end: number;
}

function topBoxes(data: Buffer): TopBox[] {
  const out: TopBox[] = [];
  let pos = 0;
  while (pos + 8 <= data.length) {
    let size = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    let head = 8;
    if (size === 1) {
      if (pos + 16 > data.length) break;
      size = Number(data.readBigUInt64BE(pos + 8));
      head = 16;
    } else if (size === 0) size = data.length - pos;
    if (size < head || pos + size > data.length) break;
    out.push({ type, start: pos, end: pos + size });
    pos += size;
  }
  return out;
}

function cutInsideLastFragment(data: Buffer): Buffer {
  const mdat = topBoxes(data).filter((box) => box.type === 'mdat').at(-1);
  assert.ok(mdat, 'no mdat box');
  const at = mdat.start + 8 + Math.floor((mdat.end - mdat.start - 8) / 2);
  assert.ok(at > mdat.start + 8 && at < mdat.end, 'the cut is not inside the media data');
  return data.subarray(0, at);
}

function cutAfterLastSidx(data: Buffer): Buffer {
  const sidx = topBoxes(data).filter((box) => box.type === 'sidx').at(-1);
  assert.ok(sidx, 'no sidx box');
  return data.subarray(0, sidx.end);
}

/** Patch the first video mdhd duration, which is zero in the HLS init segment and therefore does not change box sizes. */
function patchMdhd(data: Buffer, seconds: number): Buffer {
  const out = Buffer.from(data);
  const typeAt = out.indexOf('mdhd');
  assert.ok(typeAt >= 0, 'no mdhd box');
  const payload = typeAt + 4;
  const version = out[payload];
  const timescaleAt = payload + (version === 1 ? 20 : 12);
  const timescale = out.readUInt32BE(timescaleAt);
  const duration = Math.round(seconds * timescale);
  if (version === 1) out.writeBigUInt64BE(BigInt(duration), timescaleAt + 4);
  else out.writeUInt32BE(duration, timescaleAt + 4);
  return out;
}

function mvhdTimescale(data: Buffer): number {
  const typeAt = data.indexOf('mvhd');
  assert.ok(typeAt >= 0, 'no mvhd box');
  const payload = typeAt + 4;
  const version = data[payload];
  return data.readUInt32BE(payload + (version === 1 ? 20 : 12));
}

/** Insert a version zero mehd as the first mvex child, growing mvex and moov without moving media data addresses. */
function insertMehd(data: Buffer, seconds: number): Buffer {
  assert.equal(data.indexOf('mehd'), -1, 'the file already has a mehd box');
  const moovType = data.indexOf('moov');
  const mvexType = data.indexOf('mvex');
  assert.ok(moovType >= 0 && mvexType >= 0, 'no moov or mvex box');
  const moovStart = moovType - 4;
  const mvexStart = mvexType - 4;
  const moovSize = data.readUInt32BE(moovStart);
  const mvexSize = data.readUInt32BE(mvexStart);
  const mehd = Buffer.alloc(16);
  mehd.writeUInt32BE(mehd.length, 0);
  mehd.write('mehd', 4, 'latin1');
  mehd.writeUInt32BE(Math.round(seconds * mvhdTimescale(data)), 12);
  const insertAt = mvexStart + 8;
  const out = Buffer.concat([data.subarray(0, insertAt), mehd, data.subarray(insertAt)]);
  out.writeUInt32BE(moovSize + mehd.length, moovStart);
  out.writeUInt32BE(mvexSize + mehd.length, mvexStart);
  return out;
}

async function assertWhole(file: string, fps: number): Promise<void> {
  const packets = packetCount(file);
  assert.equal(packets, fps * 4, 'the recipe should leave exactly four seconds of video');
  const result = await readVideo(file);
  assert.equal(result.status.exitCode, 0);
  assert.deepEqual(result.status.errors, []);
  assert.equal(result.status.frames, packets);
  assert.ok(Math.abs((result.info.videoDuration ?? 0) - 4) < 0.08,
    `video duration ${result.info.videoDuration}, read ${readSeconds(result)}`);
  assert.ok(Math.abs(missingSeconds(result)) < 0.08,
    `missing ${missingSeconds(result)} of ${result.info.videoDuration}`);
}

for (const fps of [24, 25, 30, 60]) {
  test(`a late fragmented HLS part with B-frames and b-pyramid reads whole at ${fps} fps`, async (t) => {
    const { root } = temp(t);
    const file = writeHlsPart(root, `bf3-${fps}`, fps, 3);
    await assertWhole(file, fps);
  });
}

test('a late fragmented HLS part with sound and B-frames reads whole', async (t) => {
  const { root } = temp(t);
  const file = writeHlsPart(root, 'sound-bf3', 30, 3, true);
  const packets = packetCount(file);
  assert.equal(packets, 120, 'the recipe should leave exactly four seconds of video');
  const result = await readVideo(file);
  assert.equal(result.info.hasAudio, true);
  assert.equal(result.status.exitCode, 0);
  assert.deepEqual(result.status.errors, []);
  assert.equal(result.status.frames, packets);
  assert.ok(Math.abs((result.info.videoDuration ?? 0) - 4) < 0.08,
    `video duration ${result.info.videoDuration}, read ${readSeconds(result)}`);
  assert.ok(Math.abs(missingSeconds(result)) < 0.08,
    `missing ${missingSeconds(result)} of ${result.info.videoDuration}`);
});

test('a length field of all ones means unknown, not a promise of more', async (t) => {
  const { root } = temp(t);
  const whole = readFileSync(writeHlsPart(root, 'unknown', 30, 3));
  const mdhd = patchMdhd(whole, 8);
  const at = mdhd.indexOf('mdhd') + 4;
  assert.equal(mdhd[at], 0, 'the recipe writes a version 0 mdhd');
  mdhd.writeUInt32BE(0xffffffff, at + 16);
  const mehd = insertMehd(whole, 8);
  mehd.writeUInt32BE(0xffffffff, mehd.indexOf('mehd') + 8);
  for (const [name, data] of [['mdhd', mdhd], ['mehd', mehd]] as const) {
    const file = join(root, `${name}-unknown.mp4`);
    writeFileSync(file, data);
    await assertWhole(file, 30);
  }
});

for (const bf of [0, 3]) {
  test(`a late fragmented part cut inside a fragment stays incomplete with bf ${bf}`, async (t) => {
    const { root } = temp(t);
    const whole = readFileSync(writeHlsPart(root, `cut-inside-${bf}`, 30, bf));
    const file = join(root, 'cut.mp4');
    writeFileSync(file, cutInsideLastFragment(whole));
    assert.equal(mp4Structure(file).complete, false);
    const result = await readVideo(file);
    assert.ok(missingSeconds(result) > 0.5 || result.status.errors.length > 0,
      `missing ${missingSeconds(result)}, errors ${result.status.errors.length}`);
  });

  test(`a late fragmented part cut after a sidx promise stays incomplete with bf ${bf}`, async (t) => {
    const { root } = temp(t);
    const whole = readFileSync(writeHlsPart(root, `cut-sidx-${bf}`, 30, bf));
    const file = join(root, 'cut.mp4');
    writeFileSync(file, cutAfterLastSidx(whole));
    assert.equal(mp4Structure(file).complete, false);
    const result = await readVideo(file);
    assert.ok(missingSeconds(result) > 0.5 || result.status.errors.length > 0,
      `missing ${missingSeconds(result)}, errors ${result.status.errors.length}`);
  });

  for (const kind of ['mdhd', 'mehd'] as const) {
    test(`a late fragmented part whose ${kind} promises more stays incomplete with bf ${bf}`, async (t) => {
      const { root } = temp(t);
      const whole = readFileSync(writeHlsPart(root, `cut-${kind}-${bf}`, 30, bf));
      const promised = kind === 'mdhd' ? patchMdhd(whole, 8) : insertMehd(whole, 8);
      const file = join(root, 'cut.mp4');
      writeFileSync(file, promised);
      const result = await readVideo(file);
      assert.ok(missingSeconds(result) > 0.5,
        `missing ${missingSeconds(result)} of ${result.info.videoDuration}`);
    });
  }
}
