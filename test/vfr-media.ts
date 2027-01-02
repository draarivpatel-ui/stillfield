// Build a tiny H.264 MP4 whose sample table has the invented holds used by the VFR regression.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeVariableRateClip(root: string, durations = [50, 80, 50, 20, 40, 150, 30, 90], name = 'variable'): string {
  const totalMs = durations.reduce((a, b) => a + b, 0);
  const width = 32;
  const height = 32;
  const raw = join(root, `${name}-frames.rgb`);
  const original = join(root, `${name}-original.mp4`);
  const file = join(root, `${name}.mp4`);
  const frames: Buffer[] = [];
  for (let i = 0; i < durations.length; i++) {
    const data = Buffer.alloc(width * height * 3);
    if (i % 2) data.fill(255);
    frames.push(data);
  }
  writeFileSync(raw, Buffer.concat(frames));
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', '20', '-i', raw,
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '1000', '-use_editlist', '0', original], { encoding: 'utf8' });
  if (encoded.status !== 0) throw new Error(encoded.stderr);

  const makeBox = (type: string, payload: Buffer): Buffer => {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, 'latin1');
    payload.copy(out, 8);
    return out;
  };
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
  function editPayload(type: string, payload: Buffer, movieTimescale: number): Buffer {
    if (type === 'stts') {
      const out = Buffer.alloc(8 + durations.length * 8);
      out.writeUInt32BE(durations.length, 4);
      durations.forEach((duration, i) => {
        out.writeUInt32BE(1, 8 + i * 8);
        out.writeUInt32BE(duration, 12 + i * 8);
      });
      return makeBox(type, out);
    }
    if (type === 'mdhd' || type === 'mvhd') {
      const out = Buffer.from(payload);
      const timescale = out.readUInt32BE(12);
      out.writeUInt32BE(Math.round(totalMs * timescale / 1000), 16);
      return makeBox(type, out);
    }
    if (type === 'tkhd') {
      const out = Buffer.from(payload);
      out.writeUInt32BE(Math.round(totalMs * movieTimescale / 1000), 20);
      return makeBox(type, out);
    }
    if (containers.has(type)) {
      const parts: Buffer[] = [];
      for (let p = 0; p < payload.length;) {
        const size = payload.readUInt32BE(p);
        const childType = payload.toString('latin1', p + 4, p + 8);
        if (size < 8 || p + size > payload.length) throw new Error(`bad ${type} child ${childType}`);
        const child = payload.subarray(p + 8, p + size);
        parts.push(containers.has(childType) || ['stts', 'mdhd', 'mvhd', 'tkhd'].includes(childType)
          ? editPayload(childType, child, movieTimescale)
          : payload.subarray(p, p + size));
        p += size;
      }
      return makeBox(type, Buffer.concat(parts));
    }
    return makeBox(type, payload);
  }

  const bytes = readFileSync(original);
  let moovStart = -1;
  let moovSize = 0;
  let previousType = '';
  for (let p = 0; p < bytes.length;) {
    const size = bytes.readUInt32BE(p);
    const type = bytes.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > bytes.length) throw new Error(`bad top-level box ${type}`);
    if (type === 'moov') {
      moovStart = p;
      moovSize = size;
      break;
    }
    previousType = type;
    p += size;
  }
  if (moovStart < 0 || previousType !== 'mdat') throw new Error(`expected mdat before moov, got ${previousType}`);
  const moovPayload = bytes.subarray(moovStart + 8, moovStart + moovSize);
  const mvhdAt = moovPayload.indexOf('mvhd');
  if (mvhdAt < 0) throw new Error('no mvhd');
  const movieTimescale = moovPayload.readUInt32BE(mvhdAt + 16);
  const newMoov = editPayload('moov', moovPayload, movieTimescale);
  writeFileSync(file, Buffer.concat([bytes.subarray(0, moovStart), newMoov, bytes.subarray(moovStart + moovSize)]));
  return file;
}


interface Mp4BoxPart {
  type: string;
  start: number;
  end: number;
}

function mp4Parts(b: Buffer, start: number, end: number): Mp4BoxPart[] {
  const out: Mp4BoxPart[] = [];
  for (let p = start; p + 8 <= end;) {
    const size = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > end) throw new Error(`bad MP4 box ${type}`);
    out.push({ type, start: p, end: p + size });
    p += size;
  }
  return out;
}

function mp4Part(b: Buffer, type: string, start: number, end: number): Mp4BoxPart {
  const found = mp4Parts(b, start, end).find((x) => x.type === type);
  if (!found) throw new Error(`no ${type} box`);
  return found;
}

/**
 * Give the last sample of a small nonfragmented MP4 the intended hold, then make the media,
 * track, movie and edit-list durations agree with the sample table. ffmpeg 7.1 can write zero
 * for that last duration even when its setts input asked for a hold; depending on that would
 * make these tests measure the muxer instead of Stillfield.
 */
export function patchMp4FinalHold(file: string, holdSeconds: number): void {
  const b = readFileSync(file);
  const top = mp4Parts(b, 0, b.length);
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) throw new Error('no moov box');
  const mvhd = mp4Part(b, 'mvhd', moov.start + 8, moov.end);
  const trak = mp4Part(b, 'trak', moov.start + 8, moov.end);
  const tkhd = mp4Part(b, 'tkhd', trak.start + 8, trak.end);
  const edts = mp4Parts(b, trak.start + 8, trak.end).find((x) => x.type === 'edts');
  const elst = edts ? mp4Parts(b, edts.start + 8, edts.end).find((x) => x.type === 'elst') : undefined;
  const mdia = mp4Part(b, 'mdia', trak.start + 8, trak.end);
  const mdhd = mp4Part(b, 'mdhd', mdia.start + 8, mdia.end);
  const minf = mp4Part(b, 'minf', mdia.start + 8, mdia.end);
  const stbl = mp4Part(b, 'stbl', minf.start + 8, minf.end);
  const stts = mp4Part(b, 'stts', stbl.start + 8, stbl.end);
  for (const box of [mvhd, tkhd, mdhd]) {
    if (b[box.start + 8] !== 0) throw new Error(`${box.type} version ${b[box.start + 8]} is not patched`);
  }

  const mediaClock = b.readUInt32BE(mdhd.start + 20);
  const movieClock = b.readUInt32BE(mvhd.start + 20);
  const holdTicks = Math.round(holdSeconds * mediaClock);
  const count = b.readUInt32BE(stts.start + 12);
  if (!count || stts.start + 16 + count * 8 > stts.end) throw new Error('bad stts entries');
  let mediaTicks = 0;
  for (let i = 0; i < count; i++) {
    const at = stts.start + 16 + i * 8;
    const samples = b.readUInt32BE(at);
    if (i + 1 === count) {
      if (samples !== 1) throw new Error('last stts entry covers more than one sample');
      b.writeUInt32BE(holdTicks, at + 4);
      mediaTicks += holdTicks;
    } else {
      mediaTicks += samples * b.readUInt32BE(at + 4);
    }
  }
  b.writeUInt32BE(mediaTicks, mdhd.start + 24);

  const mediaMovieTicks = Math.ceil((mediaTicks * movieClock) / mediaClock);
  let leadingEmpty = 0;
  if (elst) {
    if (b[elst.start + 8] !== 0) throw new Error(`elst version ${b[elst.start + 8]} is not patched`);
    const edits = b.readUInt32BE(elst.start + 12);
    if (elst.start + 16 + edits * 12 > elst.end) throw new Error('bad elst entries');
    for (let i = 0; i < edits; i++) {
      const at = elst.start + 16 + i * 12;
      const mediaTime = b.readInt32BE(at + 4);
      if (mediaTime < 0) leadingEmpty += b.readUInt32BE(at);
      else b.writeUInt32BE(mediaMovieTicks, at);
    }
  }
  const movieTicks = leadingEmpty + mediaMovieTicks;
  b.writeUInt32BE(movieTicks, mvhd.start + 24);
  b.writeUInt32BE(movieTicks, tkhd.start + 28);
  writeFileSync(file, b);
}

/** A steady gray 30 fps clip with one 133 ms hold and no shorter hold. */
export function writeLongFreezeClip(root: string): string {
  const file = join(root, 'freeze.mp4');
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=gray:s=32x32:r=30',
    '-vf', 'setpts=PTS+if(gte(N\\,4)\\,0.1/TB\\,0)', '-frames:v', '8', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '1000', '-use_editlist', '0', file], { encoding: 'utf8' });
  if (encoded.status !== 0) throw new Error(encoded.stderr);
  return file;
}

const webmEncoder = ['-c:v', 'libvpx-vp9', '-b:v', '200k', '-deadline', 'realtime', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p'];

function encode(args: string[]): void {
  const encoded = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (encoded.status !== 0) throw new Error(encoded.stderr);
}

/** A real, steady gray clip. MP4 uses a coarse 1 kHz track clock by default; WebM uses its normal millisecond clock. */
export function writeSteadyClip(root: string, rate: string, ext: 'webm' | 'mp4', timescale = 1000): string {
  const suffix = ext === 'mp4' && timescale !== 1000 ? `-${timescale}` : '';
  const file = join(root, `steady-${rate.replace(/[^a-z0-9]+/gi, '_')}${suffix}.${ext}`);
  const output = ext === 'webm' ? webmEncoder : ['-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', String(timescale), '-use_editlist', '0'];
  encode(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=gray:s=32x32:r=${rate}`, '-frames:v', '31', '-fps_mode', 'passthrough', ...output, file]);
  return file;
}

/** A real 30 fps clip with one 20 ms hold between its fourth and fifth pictures. */
export function writeShortHoldClip(root: string, ext: 'webm' | 'mp4'): string {
  const base = writeSteadyClip(root, '30', ext);
  const file = join(root, `short-hold.${ext}`);
  // Change packet timestamps after encoding, so the encoder cannot quantize the invented hold back to 30 fps.
  const output = ext === 'mp4' ? ['-fps_mode', 'passthrough', '-video_track_timescale', '1000', '-use_editlist', '0'] : [];
  encode(['-v', 'error', '-y', '-i', base, '-c', 'copy', '-bsf:v', "setts=ts='if(eq(N\\,4)\\,120\\,TS)'", ...output, file]);
  return file;
}

/** Four one-frame flashes a second on even frames at 120 fps. Automated tests read verdicts only, never display them. */
export function writeFastFlashClip(root: string, ext: 'webm' | 'mp4'): string {
  const width = 32;
  const height = 32;
  const frames = 240;
  const raw = join(root, `fast-flash-${ext}.rgb`);
  const file = join(root, `fast-flash.${ext}`);
  const bytes = Buffer.alloc(width * height * 3 * frames);
  const frameBytes = width * height * 3;
  // At 60 fps the page aims at odd frames, which stay dark; reading every frame sees four flashes a second.
  for (let i = 2; i < frames; i += 30) bytes.fill(255, i * frameBytes, (i + 1) * frameBytes);
  writeFileSync(raw, bytes);
  const output = ext === 'webm' ? webmEncoder : ['-c:v', 'libx264', '-bf', '0', '-g', '1', '-pix_fmt', 'yuv420p', '-video_track_timescale', '120', '-use_editlist', '0'];
  encode(['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', '120', '-i', raw,
    '-frames:v', String(frames), '-fps_mode', 'passthrough', ...output, file]);
  return file;
}

/**
 * Pictures that each carry their own number, as 16 dark or light columns. `pts` is an ffmpeg expression in 1/`clock` s.
 * `size` 2 makes them twice as wide and high as 256 x 64, and `first` is the number of the first one.
 */
export function writeNumberedClip(file: string, frames: number, pts: string, clock: number, output: string[], size = 1, first = 0): string {
  const raw = `${file}.gray`;
  const width = 256 * size, height = 64 * size;
  const pictures = Buffer.alloc(width * height * frames);
  for (let i = 0; i < frames; i++) {
    const row = Buffer.alloc(width);
    for (let x = 0; x < width; x++) row[x] = ((first + i) >> (15 - Math.floor((x * 16) / width))) & 1 ? 200 : 40;
    for (let y = 0; y < height; y++) row.copy(pictures, (i * height + y) * width);
  }
  writeFileSync(raw, pictures);
  encode(['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${width}x${height}`, '-r', '1000', '-i', raw,
    '-vf', `settb=1/${clock},setpts='${pts}'`, '-fps_mode', 'passthrough', '-enc_time_base', `1:${clock}`, ...output, file]);
  return file;
}

/** 60 numbered pictures of 40 ms. From the 31st on they are twice as wide and high. */
export function writeResizedClip(root: string, output: string[]): string {
  const file = join(root, 'resized.webm');
  const parts = [0, 1].map((i) => writeNumberedClip(join(root, `part${i}.webm`), 30, 'N*40', 1000, output, i + 1, i * 30));
  const list = join(root, 'parts.txt');
  writeFileSync(list, parts.map((part) => `file '${part}'\nduration 1.2\n`).join(''));
  encode(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', file]);
  return file;
}

/** The same video with a note to show it turned by 90 degrees. */
export function writeTurnedClip(file: string, source: string): string {
  encode(['-v', 'error', '-y', '-display_rotation', '90', '-i', source, '-c', 'copy', file]);
  return file;
}
