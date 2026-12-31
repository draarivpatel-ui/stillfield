// Reads the video track's sample count and final sample duration directly from ISO BMFF (MP4/MOV) boxes.
// Skips mdat payloads with positional reads so large files take constant memory, and rejects any truncated box.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface Mp4SampleTiming {
  samples: number;
  lastDuration: number;
}

interface Box {
  type: string;
  dataStart: number;
  end: number;
}

const MAX_LEAF_BYTES = 16 << 20;

function readExact(fd: number, buf: Buffer, pos: number, len: number): boolean {
  let off = 0;
  while (off < len) {
    const n = readSync(fd, buf, off, len - off, pos + off);
    if (n <= 0) return false;
    off += n;
  }
  return true;
}

function readBox(fd: number, pos: number, limit: number): Box | null {
  if (limit - pos < 8) return null;
  const hdr = Buffer.allocUnsafe(8);
  if (!readExact(fd, hdr, pos, 8)) return null;
  const size32 = hdr.readUInt32BE(0);
  const type = hdr.toString('latin1', 4, 8);
  let headerSize = 8;
  let size: number;
  if (size32 === 1) {
    if (limit - pos < 16) return null;
    const ext = Buffer.allocUnsafe(8);
    if (!readExact(fd, ext, pos + 8, 8)) return null;
    const big = ext.readBigUInt64BE(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - pos;
  } else {
    size = size32;
  }
  if (size < headerSize || pos + size > limit) return null;
  return { type, dataStart: pos + headerSize, end: pos + size };
}

export interface Mp4Structure {
  fragmented: boolean;
  complete: boolean;
}

interface TopBoxScan {
  kind: 'box' | 'truncated' | 'unknown';
  box?: Box;
  type?: string;
}

const TRUNCATED_FRAGMENT_BOXES = new Set(['moof', 'mdat', 'sidx', 'styp', 'emsg', 'prft', 'mfra', 'free', 'skip', 'uuid']);

/** Read a top level box header. A short, invalid or unreadable header is unknown, not proof of a cut. */
function scanTopBox(fd: number, pos: number, limit: number): TopBoxScan {
  if (limit - pos < 8) return { kind: 'unknown' };
  const hdr = Buffer.allocUnsafe(8);
  if (!readExact(fd, hdr, pos, 8)) return { kind: 'unknown' };
  const size32 = hdr.readUInt32BE(0);
  const type = hdr.toString('latin1', 4, 8);
  let headerSize = 8;
  let size: number;
  if (size32 === 1) {
    if (limit - pos < 16) return { kind: 'unknown' };
    const ext = Buffer.allocUnsafe(8);
    if (!readExact(fd, ext, pos + 8, 8)) return { kind: 'unknown' };
    const big = ext.readBigUInt64BE(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: 'unknown' };
    size = Number(big);
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - pos;
  } else {
    size = size32;
  }
  if (size < headerSize) return { kind: 'unknown' };
  const end = pos + size;
  if (end > limit) return { kind: 'truncated', type };
  return { kind: 'box', box: { type, dataStart: pos + headerSize, end } };
}

/** The top level MP4 box structure: whether fragments are present and whether a known box is cut off. */
export function mp4Structure(file: string): Mp4Structure {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { fragmented: false, complete: true };
  }
  let fragmented = false;
  try {
    const fileSize = fstatSync(fd).size;
    let pos = 0;
    while (pos < fileSize) {
      const scan = scanTopBox(fd, pos, fileSize);
      if (scan.kind === 'unknown') return { fragmented, complete: true };
      if (scan.kind === 'truncated') {
        return { fragmented, complete: !TRUNCATED_FRAGMENT_BOXES.has(scan.type ?? '') };
      }
      if (scan.box?.type === 'moof') fragmented = true;
      pos = scan.box?.end ?? fileSize;
    }
    return { fragmented, complete: true };
  } catch {
    return { fragmented, complete: true };
  } finally {
    closeSync(fd);
  }
}

/** True when a readable top level fragment box is present, even if a later box is cut off. */
export function mp4HasFragments(file: string): boolean {
  return mp4Structure(file).fragmented;
}

function readChildren(fd: number, start: number, end: number): Box[] | null {
  const boxes: Box[] = [];
  let pos = start;
  while (pos < end) {
    const box = readBox(fd, pos, end);
    if (!box) return null;
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
}

function readPayload(fd: number, box: Box): Buffer | null {
  const len = box.end - box.dataStart;
  if (len < 0 || len > MAX_LEAF_BYTES) return null;
  const buf = Buffer.allocUnsafe(len);
  return readExact(fd, buf, box.dataStart, len) ? buf : null;
}

interface TrackSampleState {
  samples: number;
  dts: number;
  maxPts: number;
  maxPtsDur: number;
  hasCto: boolean;
}

function parseStts(buf: Buffer): { count: number; duration: number }[] | null {
  if (buf.length < 8) return null;
  const n = buf.readUInt32BE(4);
  if (buf.length < 8 + n * 8) return null;
  const entries: { count: number; duration: number }[] = [];
  for (let i = 0; i < n; i++) {
    entries.push({
      count: buf.readUInt32BE(8 + i * 8),
      duration: buf.readUInt32BE(12 + i * 8),
    });
  }
  return entries;
}

function parseCtts(buf: Buffer): { count: number; offset: number }[] | null {
  if (buf.length < 8) return null;
  const version = buf[0];
  const n = buf.readUInt32BE(4);
  if (buf.length < 8 + n * 8) return null;
  const entries: { count: number; offset: number }[] = [];
  for (let i = 0; i < n; i++) {
    const count = buf.readUInt32BE(8 + i * 8);
    const offset = version === 1 ? buf.readInt32BE(12 + i * 8) : buf.readUInt32BE(12 + i * 8);
    entries.push({ count, offset });
  }
  return entries;
}

function applyStblTiming(
  stts: { count: number; duration: number }[],
  ctts: { count: number; offset: number }[] | null,
  state: TrackSampleState,
): void {
  if (!ctts || ctts.length === 0) {
    for (const e of stts) {
      if (e.count === 0) continue;
      const lastPts = state.dts + (e.count - 1) * e.duration;
      if (lastPts >= state.maxPts) {
        state.maxPts = lastPts;
        state.maxPtsDur = e.duration;
      }
      state.dts += e.count * e.duration;
      state.samples += e.count;
    }
    return;
  }
  state.hasCto = true;
  let si = 0;
  let ci = 0;
  let sRem = stts[0]?.count ?? 0;
  let cRem = ctts[0]?.count ?? 0;
  while (si < stts.length) {
    if (sRem === 0) {
      si++;
      sRem = stts[si]?.count ?? 0;
      continue;
    }
    const dur = stts[si].duration;
    while (ci < ctts.length && cRem === 0) {
      ci++;
      cRem = ctts[ci]?.count ?? 0;
    }
    const offset = ci < ctts.length ? ctts[ci].offset : 0;
    const step = ci < ctts.length ? Math.min(sRem, cRem) : sRem;
    const lastPts = state.dts + (step - 1) * dur + offset;
    if (lastPts >= state.maxPts) {
      state.maxPts = lastPts;
      state.maxPtsDur = dur;
    }
    state.dts += step * dur;
    state.samples += step;
    sRem -= step;
    if (ci < ctts.length) cRem -= step;
  }
}

interface ParsedTrack {
  trackId: number;
  timescale: number;
  state: TrackSampleState;
}

function parseVideoTrack(fd: number, trak: Box, targetTrackId?: number): ParsedTrack | null | 'skip' {
  const children = readChildren(fd, trak.dataStart, trak.end);
  if (!children) return null;
  const tkhdBox = children.find((b) => b.type === 'tkhd');
  const mdiaBox = children.find((b) => b.type === 'mdia');
  if (!tkhdBox || !mdiaBox) return 'skip';
  const tkhd = readPayload(fd, tkhdBox);
  if (!tkhd || tkhd.length < 16) return null;
  const tkhdVer = tkhd[0];
  const idOff = tkhdVer === 1 ? 20 : 12;
  if (tkhd.length < idOff + 4) return null;
  const trackId = tkhd.readUInt32BE(idOff);
  if (targetTrackId !== undefined && trackId !== targetTrackId) return 'skip';

  const mdia = readChildren(fd, mdiaBox.dataStart, mdiaBox.end);
  if (!mdia) return null;
  const hdlrBox = mdia.find((b) => b.type === 'hdlr');
  const mdhdBox = mdia.find((b) => b.type === 'mdhd');
  const minfBox = mdia.find((b) => b.type === 'minf');
  if (!hdlrBox || !mdhdBox || !minfBox) return 'skip';
  const hdlr = readPayload(fd, hdlrBox);
  if (!hdlr || hdlr.length < 12) return null;
  if (hdlr.toString('latin1', 8, 12) !== 'vide') return 'skip';

  const mdhd = readPayload(fd, mdhdBox);
  if (!mdhd || mdhd.length < 16) return null;
  const mdhdVer = mdhd[0];
  const tsOff = mdhdVer === 1 ? 20 : 12;
  if (mdhd.length < tsOff + 4) return null;
  const timescale = mdhd.readUInt32BE(tsOff);
  if (timescale <= 0) return null;

  const minf = readChildren(fd, minfBox.dataStart, minfBox.end);
  if (!minf) return null;
  const stblBox = minf.find((b) => b.type === 'stbl');
  if (!stblBox) return null;
  const stbl = readChildren(fd, stblBox.dataStart, stblBox.end);
  if (!stbl) return null;
  const sttsBox = stbl.find((b) => b.type === 'stts');
  if (!sttsBox) return null;
  const sttsBuf = readPayload(fd, sttsBox);
  if (!sttsBuf) return null;
  const stts = parseStts(sttsBuf);
  if (!stts) return null;

  let ctts: { count: number; offset: number }[] | null = null;
  const cttsBox = stbl.find((b) => b.type === 'ctts');
  if (cttsBox) {
    const cttsBuf = readPayload(fd, cttsBox);
    if (!cttsBuf) return null;
    ctts = parseCtts(cttsBuf);
    if (!ctts) return null;
  }

  const state: TrackSampleState = { samples: 0, dts: 0, maxPts: -Infinity, maxPtsDur: 0, hasCto: false };
  applyStblTiming(stts, ctts, state);
  return { trackId, timescale, state };
}

function applyMoof(
  fd: number,
  moof: Box,
  trackId: number,
  trexDefaultDur: number,
  state: TrackSampleState,
): boolean {
  const children = readChildren(fd, moof.dataStart, moof.end);
  if (!children) return false;
  for (const child of children) {
    if (child.type !== 'traf') continue;
    const traf = readChildren(fd, child.dataStart, child.end);
    if (!traf) return false;
    const tfhdBox = traf.find((b) => b.type === 'tfhd');
    if (!tfhdBox) continue;
    const tfhd = readPayload(fd, tfhdBox);
    if (!tfhd || tfhd.length < 8) return false;
    const tfhdFlags = (tfhd[1] << 16) | (tfhd[2] << 8) | tfhd[3];
    if (tfhd.readUInt32BE(4) !== trackId) continue;

    let p = 8;
    if (tfhdFlags & 0x000001) p += 8;
    if (tfhdFlags & 0x000002) p += 4;
    let defaultDur = trexDefaultDur;
    if (tfhdFlags & 0x000008) {
      if (p + 4 > tfhd.length) return false;
      defaultDur = tfhd.readUInt32BE(p);
      p += 4;
    }

    for (const trunBox of traf) {
      if (trunBox.type !== 'trun') continue;
      const trun = readPayload(fd, trunBox);
      if (!trun || trun.length < 8) return false;
      const version = trun[0];
      const flags = (trun[1] << 16) | (trun[2] << 8) | trun[3];
      const sampleCount = trun.readUInt32BE(4);
      let off = 8;
      if (flags & 0x000001) off += 4;
      if (flags & 0x000004) off += 4;
      const hasDur = (flags & 0x000100) !== 0;
      const hasSize = (flags & 0x000200) !== 0;
      const hasFlags = (flags & 0x000400) !== 0;
      const hasCto = (flags & 0x000800) !== 0;
      const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
      if (off + sampleCount * stride > trun.length) return false;
      if (hasCto) state.hasCto = true;
      if (stride === 0) {
        // Every sample has the default duration. The count comes from the file and nothing here limits it, so no loop.
        if (sampleCount === 0) continue;
        const lastPts = state.dts + (sampleCount - 1) * defaultDur;
        if (lastPts >= state.maxPts) {
          state.maxPts = lastPts;
          state.maxPtsDur = defaultDur;
        }
        state.dts += sampleCount * defaultDur;
        state.samples += sampleCount;
        continue;
      }
      for (let i = 0; i < sampleCount; i++) {
        let ep = off + i * stride;
        const dur = hasDur ? trun.readUInt32BE(ep) : defaultDur;
        if (hasDur) ep += 4;
        if (hasSize) ep += 4;
        if (hasFlags) ep += 4;
        const cto = hasCto ? (version === 1 ? trun.readInt32BE(ep) : trun.readUInt32BE(ep)) : 0;
        const pts = state.dts + cto;
        if (pts >= state.maxPts) {
          state.maxPts = pts;
          state.maxPtsDur = dur;
        }
        state.dts += dur;
        state.samples++;
      }
    }
  }
  return true;
}

export function mp4LastSampleTiming(file: string, targetTrackId?: number): Mp4SampleTiming | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const fileSize = fstatSync(fd).size;
    let pos = 0;
    let moovBox: Box | null = null;
    const moofBoxes: Box[] = [];
    while (pos < fileSize) {
      const box = readBox(fd, pos, fileSize);
      if (!box) return null;
      if (box.type === 'moov') moovBox = box;
      else if (box.type === 'moof') moofBoxes.push(box);
      pos = box.end;
    }
    if (!moovBox) return null;

    const moovChildren = readChildren(fd, moovBox.dataStart, moovBox.end);
    if (!moovChildren) return null;

    const trexDefaults = new Map<number, number>();
    const mvexBox = moovChildren.find((b) => b.type === 'mvex');
    if (mvexBox) {
      const mvex = readChildren(fd, mvexBox.dataStart, mvexBox.end);
      if (!mvex) return null;
      for (const b of mvex) {
        if (b.type !== 'trex') continue;
        const trex = readPayload(fd, b);
        if (!trex || trex.length < 16) return null;
        trexDefaults.set(trex.readUInt32BE(4), trex.readUInt32BE(12));
      }
    }

    let track: ParsedTrack | null = null;
    for (const child of moovChildren) {
      if (child.type !== 'trak') continue;
      const parsed = parseVideoTrack(fd, child, targetTrackId);
      if (parsed === null) return null;
      if (parsed === 'skip') continue;
      track = parsed;
      break;
    }
    if (!track) return null;

    const trexDefaultDur = trexDefaults.get(track.trackId) ?? 0;
    for (const moof of moofBoxes) {
      if (!applyMoof(fd, moof, track.trackId, trexDefaultDur, track.state)) return null;
    }
    if (track.state.samples <= 0 || track.state.maxPtsDur <= 0) return null;
    return {
      samples: track.state.samples,
      lastDuration: track.state.maxPtsDur / track.timescale,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
