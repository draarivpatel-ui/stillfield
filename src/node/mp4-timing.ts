// Reads the video track's sample count and final sample duration directly from ISO BMFF (MP4/MOV) boxes.
// Skips mdat payloads with positional reads so large files take constant memory, and rejects any truncated box.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { MAX_SIDX, sidxReach } from '../core/sidx.ts';

export interface Mp4SampleTiming {
  samples: number;
  lastDuration: number;
}

interface Box {
  type: string;
  start: number;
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

export interface Mp4Structure {
  fragmented: boolean;
  complete: boolean;
}

interface TopBoxScan {
  kind: 'box' | 'truncated' | 'unknown';
  box?: Box;
  type?: string;
}

const TRUNCATED_FRAGMENT_BOXES = new Set(['moof', 'mdat']);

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
  return { kind: 'box', box: { type, start: pos, dataStart: pos + headerSize, end } };
}

function readBox(fd: number, pos: number, limit: number): Box | null {
  const scan = scanTopBox(fd, pos, limit);
  return scan.kind === 'box' ? scan.box ?? null : null;
}

interface TrexMediaDefault {
  size: number;
}

interface TfhdMediaInfo {
  trackId: number;
  baseDataOffset?: number;
  defaultBaseIsMoof: boolean;
  defaultSampleSize?: number;
}

/** A tfhd box's media placement fields. Unknown optional flags make the layout unproven rather than guessed. */
function parseTfhdMedia(buf: Buffer): TfhdMediaInfo | null {
  if (buf.length < 8) return null;
  const flags = (buf[1] << 16) | (buf[2] << 8) | buf[3];
  if (flags & ~(0x000001 | 0x000002 | 0x000008 | 0x000010 | 0x000020 | 0x020000)) return null;
  const trackId = buf.readUInt32BE(4);
  let pos = 8;
  let baseDataOffset: number | undefined;
  if (flags & 0x000001) {
    const base = readU64(buf, pos);
    if (base === null) return null;
    baseDataOffset = base;
    pos += 8;
  }
  if (flags & 0x000002) pos += 4;
  if (flags & 0x000008) pos += 4;
  let defaultSampleSize: number | undefined;
  if (flags & 0x000010) {
    if (pos + 4 > buf.length) return null;
    defaultSampleSize = buf.readUInt32BE(pos);
    pos += 4;
  }
  if (flags & 0x000020) pos += 4;
  if (pos > buf.length) return null;
  return { trackId, baseDataOffset, defaultBaseIsMoof: (flags & 0x020000) !== 0, defaultSampleSize };
}

interface TrunMediaInfo {
  dataOffset?: number;
  dataSize: number;
}

/** The bytes one trun names. Sample sizes can come from each entry, from tfhd, or from trex. */
function parseTrunMedia(buf: Buffer, defaultSampleSize: number | undefined): TrunMediaInfo | null {
  if (buf.length < 8) return null;
  const version = buf[0];
  if (version !== 0 && version !== 1) return null;
  const flags = (buf[1] << 16) | (buf[2] << 8) | buf[3];
  if (flags & ~(0x000001 | 0x000004 | 0x000100 | 0x000200 | 0x000400 | 0x000800)) return null;
  const sampleCount = buf.readUInt32BE(4);
  let pos = 8;
  let dataOffset: number | undefined;
  if (flags & 0x000001) {
    if (pos + 4 > buf.length) return null;
    dataOffset = buf.readInt32BE(pos);
    pos += 4;
  }
  if (flags & 0x000004) pos += 4;
  if (pos > buf.length) return null;
  const hasDuration = (flags & 0x000100) !== 0;
  const hasSize = (flags & 0x000200) !== 0;
  const hasFlags = (flags & 0x000400) !== 0;
  const hasCto = (flags & 0x000800) !== 0;
  const stride = (hasDuration ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
  if (stride && sampleCount > Math.floor((buf.length - pos) / stride)) return null;
  if (sampleCount === 0) return { dataOffset, dataSize: 0 };
  if (!hasSize) {
    if (defaultSampleSize === undefined) return null;
    if (defaultSampleSize !== 0 && sampleCount > Math.floor(Number.MAX_SAFE_INTEGER / defaultSampleSize)) return null;
    return { dataOffset, dataSize: sampleCount * defaultSampleSize };
  }
  // A damaged count can demand millions of entries. The box is small enough to be read, but proving a cut is not
  // worth a long synchronous loop; files that large still get the ordinary box completeness checks.
  if (sampleCount > 1_000_000) return null;
  let dataSize = 0;
  for (let i = 0; i < sampleCount; i++) {
    let entry = pos + i * stride;
    if (hasDuration) entry += 4;
    dataSize += buf.readUInt32BE(entry);
  }
  return { dataOffset, dataSize };
}

interface MoofMediaUse {
  end: number;
  namesMedia: boolean;
}

type ChildrenReader = (start: number, end: number) => Box[] | null;
type PayloadReader = (box: Box) => Buffer | null;

/**
 * The highest byte end named by the media samples of one movie fragment. Data offsets are signed positions relative
 * to the fragment base; when a run has none, its data follows the run before it in the same track fragment.
 */
function moofMediaUseParts(moof: Box, trexSizes: Map<number, TrexMediaDefault>, childBoxes: ChildrenReader, payloadBytes: PayloadReader): MoofMediaUse | null {
  const children = childBoxes(moof.dataStart, moof.end);
  if (!children) return null;
  let previousEnd: number | undefined = moof.start;
  let end = 0;
  let namesMedia = false;
  for (const child of children) {
    if (child.type !== 'traf') continue;
    const traf = childBoxes(child.dataStart, child.end);
    if (!traf) return null;
    const tfhdBox = traf.find((b) => b.type === 'tfhd');
    if (!tfhdBox) return null;
    const tfhdBuf = payloadBytes(tfhdBox);
    const tfhd = tfhdBuf ? parseTfhdMedia(tfhdBuf) : null;
    if (!tfhd) return null;
    const base: number | undefined = tfhd.baseDataOffset ?? (tfhd.defaultBaseIsMoof ? moof.start : previousEnd);
    const defaultSize = tfhd.defaultSampleSize ?? trexSizes.get(tfhd.trackId)?.size;
    let dataEnd: number | undefined = base;
    for (const trunBox of traf) {
      if (trunBox.type !== 'trun') continue;
      const trunBuf = payloadBytes(trunBox);
      const trun = trunBuf ? parseTrunMedia(trunBuf, defaultSize) : null;
      if (!trun || base === undefined || dataEnd === undefined) return null;
      const start: number = trun.dataOffset !== undefined ? base + trun.dataOffset : dataEnd;
      if (!Number.isSafeInteger(start) || start < 0) return null;
      const runEnd: number = start + trun.dataSize;
      if (!Number.isSafeInteger(runEnd)) return null;
      if (trun.dataSize > 0) {
        namesMedia = true;
        end = Math.max(end, runEnd);
      }
      dataEnd = runEnd;
    }
    previousEnd = dataEnd;
  }
  return { end, namesMedia };
}

/** Read a child box header from a buffer. Positions are relative to the buffer, not the file. */
function scanBufferBox(buf: Buffer, pos: number, limit: number): Box | null {
  if (limit - pos < 8) return null;
  const size32 = buf.readUInt32BE(pos);
  const type = buf.toString('latin1', pos + 4, pos + 8);
  let headerSize = 8;
  let size: number;
  if (size32 === 1) {
    if (limit - pos < 16) return null;
    const big = buf.readBigUInt64BE(pos + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - pos;
  } else {
    size = size32;
  }
  if (size < headerSize) return null;
  const end = pos + size;
  if (end > limit) return null;
  return { type, start: pos, dataStart: pos + headerSize, end };
}

function bufferChildren(buf: Buffer, start: number, end: number): Box[] | null {
  const boxes: Box[] = [];
  let pos = start;
  while (pos < end) {
    const box = scanBufferBox(buf, pos, end);
    if (!box) return null;
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
}

function bufferPayload(buf: Buffer, box: Box): Buffer | null {
  const len = box.end - box.dataStart;
  if (len < 0 || len > MAX_LEAF_BYTES || box.dataStart < 0 || box.end > buf.length) return null;
  return buf.subarray(box.dataStart, box.end);
}

/**
 * The media bytes of one fragment, with the whole fragment table read at once when it is small enough. A larger
 * one still uses the leaf reads below; no fragment is skipped.
 */
function moofMediaUse(fd: number, moof: Box, trexSizes: Map<number, TrexMediaDefault>): MoofMediaUse | null {
  const len = moof.end - moof.dataStart;
  if (len >= 0 && len <= MAX_LEAF_BYTES) {
    const buf = Buffer.allocUnsafe(len);
    if (!readExact(fd, buf, moof.dataStart, len)) return null;
    const memoryMoof: Box = { type: moof.type, start: moof.start, dataStart: 0, end: len };
    return moofMediaUseParts(
      memoryMoof,
      trexSizes,
      (start, end) => bufferChildren(buf, start, end),
      (box) => bufferPayload(buf, box),
    );
  }
  return moofMediaUseParts(moof, trexSizes, (start, end) => readChildren(fd, start, end), (box) => readPayload(fd, box));
}

/** True when a url or urn data reference entry points outside this file. Other entry types prove nothing. */
function drefPayloadExternal(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const count = buf.readUInt32BE(4);
  let pos = 8;
  for (let i = 0; i < count; i++) {
    if (pos + 12 > buf.length) return false;
    const size32 = buf.readUInt32BE(pos);
    let headerSize = 8;
    let size: number;
    if (size32 === 1) {
      if (pos + 20 > buf.length) return false;
      const big = buf.readBigUInt64BE(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      size = Number(big);
      headerSize = 16;
    } else if (size32 === 0) {
      size = buf.length - pos;
    } else {
      size = size32;
    }
    if (size < headerSize + 4 || pos + size > buf.length) return false;
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (type === 'url ' || type === 'urn ') {
      const full = pos + headerSize;
      const flags = (buf[full + 1] << 16) | (buf[full + 2] << 8) | buf[full + 3];
      if ((flags & 1) === 0) return true;
    }
    pos += size;
  }
  return false;
}

/** Looks for a dref box in the moov/trak/mdia/minf/dinf chain without reading media data. */
function externalDataReferenceBelow(fd: number, box: Box, depth: number): boolean {
  if (box.type === 'dref') {
    const payload = readPayload(fd, box);
    return payload !== null && drefPayloadExternal(payload);
  }
  if (depth >= 5 || !['moov', 'trak', 'mdia', 'minf', 'dinf'].includes(box.type)) return false;
  const children = readChildren(fd, box.dataStart, box.end);
  if (!children) return false;
  return children.some((child) => externalDataReferenceBelow(fd, child, depth + 1));
}

/** True when any track says its media data is outside this file. */
function hasExternalDataReference(fd: number, moov: Box | null): boolean {
  return moov !== null && externalDataReferenceBelow(fd, moov, 0);
}

function readTrexMediaDefaults(fd: number, moov: Box | null): Map<number, TrexMediaDefault> {
  const out = new Map<number, TrexMediaDefault>();
  if (!moov) return out;
  const moovChildren = readChildren(fd, moov.dataStart, moov.end);
  const mvexBox = moovChildren?.find((b) => b.type === 'mvex');
  if (!mvexBox) return out;
  const mvex = readChildren(fd, mvexBox.dataStart, mvexBox.end);
  if (!mvex) return out;
  for (const box of mvex) {
    if (box.type !== 'trex') continue;
    const trex = readPayload(fd, box);
    if (!trex || trex.length < 20) continue;
    out.set(trex.readUInt32BE(4), { size: trex.readUInt32BE(16) });
  }
  return out;
}

/**
 * Firm proof that a fragment table names media bytes outside the file. Returning false means no proof; it never
 * means the file is known to be whole.
 */
function fragmentMediaPastEnd(fd: number, moofBoxes: Box[], moovBox: Box | null, fileSize: number): boolean {
  if (!moofBoxes.length) return false;
  const trexSizes = readTrexMediaDefaults(fd, moovBox);
  if (hasExternalDataReference(fd, moovBox)) return false;
  for (const moof of moofBoxes) {
    const use = moofMediaUse(fd, moof, trexSizes);
    if (use?.namesMedia && use.end > fileSize) return true;
  }
  return false;
}

/** True when a direct child box of `box` has `type`, without requiring every other child to be well formed. */
function hasDirectChild(fd: number, box: Box, type: string): boolean {
  let pos = box.dataStart;
  while (pos + 8 <= box.end) {
    const scan = scanTopBox(fd, pos, box.end);
    if (scan.kind !== 'box' || !scan.box) return false;
    if (scan.box.type === type) return true;
    pos = scan.box.end;
  }
  return false;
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
    let moovBox: Box | null = null;
    const moofBoxes: Box[] = [];
    while (pos < fileSize) {
      const scan = scanTopBox(fd, pos, fileSize);
      if (scan.kind === 'unknown') break;
      if (scan.kind === 'truncated') {
        // A truncated moof or mdat header is proof only in a file that independently says it is
        // fragmented. Otherwise the same few bytes can be harmless data a camera or editor appended.
        const cut = fragmented && TRUNCATED_FRAGMENT_BOXES.has(scan.type ?? '');
        return { fragmented, complete: !cut };
      }
      const box = scan.box;
      if (!box) break;
      if (box.type === 'moof') {
        fragmented = true;
        moofBoxes.push(box);
      } else if (box.type === 'moov') {
        moovBox = box;
        // Movie extends mean the media continues in fragments. This evidence is independent of
        // whatever box header happens to be cut off later.
        if (hasDirectChild(fd, box, 'mvex')) fragmented = true;
      } else if (box.type === 'sidx') {
        // A segment index is not by itself proof that the whole file uses fragments. Its references
        // are consecutive bytes after the box, whether they are media segments or nested indexes.
        // When their own sizes reach past the end of the file, the file proves that bytes are missing
        // even when the download stopped exactly at a box boundary.
        const len = box.end - box.dataStart;
        if (len <= MAX_SIDX) {
          const sidx = Buffer.allocUnsafe(len);
          if (readExact(fd, sidx, box.dataStart, len)) {
            const reach = sidxReach(sidx, 0, len);
            if (reach !== null && reach > fileSize - box.end) return { fragmented, complete: false };
          }
        }
      }
      pos = box.end;
    }
    const missingMedia = fragmentMediaPastEnd(fd, moofBoxes, moovBox, fileSize);
    return { fragmented, complete: !missingMedia };
  } catch {
    return { fragmented, complete: true };
  } finally {
    closeSync(fd);
  }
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
  /** Duration of the last sample in decode order, even when that duration is zero. */
  decodeLastDur: number;
  /** Samples whose presentation start is inside a simple edit list; null when the edit list is too complex to prove. */
  visibleSamples: number | null;
  hasCto: boolean;
  /** First sample's decode time in media ticks when the file states it firmly. */
  firstDecodeTime: number | null;
  /** Whether the first fragment that holds this track still has to state its tfdt. */
  firstDecodeTimeOpen: boolean;
  /** The first fragment for this track did not state one readable tfdt. */
  firstDecodeTimeUnproven: boolean;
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

interface EditRange {
  start: number;
  end: number;
}

/** How many equally spaced presentation starts fall inside [start, end). All times are in media ticks. */
function countVisible(dts: number, duration: number, offset: number, count: number, edit: EditRange | null): number {
  if (!edit || count <= 0) return 0;
  if (duration === 0) {
    const pts = dts + offset;
    return pts >= edit.start && pts < edit.end ? count : 0;
  }
  const first = dts + offset;
  const from = Math.max(0, Math.ceil((edit.start - first) / duration));
  const to = Math.min(count, Math.ceil((edit.end - first) / duration));
  return Math.max(0, to - from);
}

function readU64(buf: Buffer, pos: number): number | null {
  if (pos + 8 > buf.length) return null;
  const v = buf.readBigUInt64BE(pos);
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
}

function readI64(buf: Buffer, pos: number): number | null {
  if (pos + 8 > buf.length) return null;
  const v = buf.readBigInt64BE(pos);
  return v >= BigInt(-Number.MAX_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
}

/**
 * The media range shown by a simple edit list: empty lead-in entries may come first, then exactly one normal speed
 * entry. Anything else (multiple media entries, reverse or paused edits) returns null, which disables count based
 * proof rather than guessing.
 */
function readSimpleEditRange(fd: number, trakChildren: Box[], timescale: number, movieClock: number): EditRange | null {
  const edtsBox = trakChildren.find((b) => b.type === 'edts');
  if (!edtsBox) return { start: 0, end: Infinity };
  const edts = readChildren(fd, edtsBox.dataStart, edtsBox.end);
  if (!edts) return null;
  const elstBox = edts.find((b) => b.type === 'elst');
  if (!elstBox) return { start: 0, end: Infinity };
  const elst = readPayload(fd, elstBox);
  if (!elst || elst.length < 8 || movieClock <= 0) return null;
  const version = elst[0];
  if (version !== 0 && version !== 1) return null;
  const count = elst.readUInt32BE(4);
  let pos = 8;
  let mediaStart: number | null = null;
  let mediaLength = 0;
  for (let i = 0; i < count; i++) {
    const segmentDuration = version === 1 ? readU64(elst, pos) : pos + 4 <= elst.length ? elst.readUInt32BE(pos) : null;
    if (segmentDuration === null) return null;
    pos += version === 1 ? 8 : 4;
    const mediaTime = version === 1 ? readI64(elst, pos) : pos + 4 <= elst.length ? elst.readInt32BE(pos) : null;
    if (mediaTime === null) return null;
    pos += version === 1 ? 8 : 4;
    if (pos + 4 > elst.length) return null;
    const rate = elst.readUInt32BE(pos);
    pos += 4;
    if (mediaTime === -1) {
      if (mediaStart !== null) return null;
      continue;
    }
    if (mediaStart !== null || rate !== 0x00010000 || mediaTime < 0) return null;
    mediaStart = mediaTime;
    mediaLength = segmentDuration === 0 ? Infinity : ((segmentDuration + 1) / movieClock) * timescale;
  }
  if (mediaStart === null) return null;
  return { start: mediaStart, end: mediaStart + mediaLength };
}

function applyStblTiming(
  stts: { count: number; duration: number }[],
  ctts: { count: number; offset: number }[] | null,
  state: TrackSampleState,
  edit: EditRange | null,
): void {
  if (!ctts || ctts.length === 0) {
    for (const e of stts) {
      if (e.count === 0) continue;
      const lastPts = state.dts + (e.count - 1) * e.duration;
      if (lastPts >= state.maxPts) {
        state.maxPts = lastPts;
        state.maxPtsDur = e.duration;
      }
      state.visibleSamples = state.visibleSamples === null ? null : state.visibleSamples + countVisible(state.dts, e.duration, 0, e.count, edit);
      state.dts += e.count * e.duration;
      state.samples += e.count;
      state.decodeLastDur = e.duration;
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
    state.visibleSamples = state.visibleSamples === null ? null : state.visibleSamples + countVisible(state.dts, dur, offset, step, edit);
    state.dts += step * dur;
    state.samples += step;
    state.decodeLastDur = dur;
    sRem -= step;
    if (ci < ctts.length) cRem -= step;
  }
}

/** Duration in a version 0 or 1 header box. All ones means unknown (ISO/IEC 14496-12), and so does zero here. */
function headerDuration(buf: Buffer, version: number, at: number): number | null {
  const ticks = version === 1 ? readU64(buf, at) : buf.readUInt32BE(at);
  return ticks === null || ticks === 0 || (version !== 1 && ticks === 0xffffffff) ? null : ticks;
}

interface ParsedTrack {
  trackId: number;
  timescale: number;
  /** Duration declared by mdhd in media ticks, or null when it is zero or unknown. */
  mediaDuration: number | null;
  state: TrackSampleState;
}

function parseVideoTrack(fd: number, trak: Box, targetTrackId: number | undefined, movieClock: number): ParsedTrack | null | 'skip' {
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
  const durOff = tsOff + 4;
  if (mdhd.length < durOff + (mdhdVer === 1 ? 8 : 4)) return null;
  const timescale = mdhd.readUInt32BE(tsOff);
  if (timescale <= 0) return null;
  const mediaDuration = headerDuration(mdhd, mdhdVer, durOff);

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

  const edit = readSimpleEditRange(fd, children, timescale, movieClock);
  const state: TrackSampleState = {
    samples: 0,
    dts: 0,
    maxPts: -Infinity,
    maxPtsDur: 0,
    decodeLastDur: 0,
    visibleSamples: edit ? 0 : null,
    hasCto: false,
    firstDecodeTime: null,
    firstDecodeTimeOpen: true,
    firstDecodeTimeUnproven: false,
  };
  applyStblTiming(stts, ctts, state, edit);
  if (state.samples > 0) {
    state.firstDecodeTime = 0;
    state.firstDecodeTimeOpen = false;
  }
  return { trackId, timescale, mediaDuration, state };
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

    if (state.firstDecodeTimeOpen) {
      state.firstDecodeTimeOpen = false;
      const tfdtBoxes = traf.filter((b) => b.type === 'tfdt');
      if (tfdtBoxes.length !== 1) {
        state.firstDecodeTimeUnproven = true;
      } else {
        const tfdt = readPayload(fd, tfdtBoxes[0]);
        const time = !tfdt || tfdt.length < 8
          ? null
          : tfdt[0] === 0
            ? tfdt.readUInt32BE(4)
            : tfdt[0] === 1
              ? readU64(tfdt, 4)
              : null;
        if (time === null) state.firstDecodeTimeUnproven = true;
        else state.firstDecodeTime = time;
      }
    }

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
        state.decodeLastDur = defaultDur;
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
        state.decodeLastDur = dur;
      }
    }
  }
  return true;
}

interface ParsedMp4Track {
  track: ParsedTrack;
  fragmented: boolean;
  /** End of media promised by mehd or mdhd in seconds from the zero of the media timeline. */
  promisedEnd: number | null;
}

function readMp4Track(file: string, targetTrackId?: number): ParsedMp4Track | null {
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

    let movieClock = 0;
    const mvhdBox = moovChildren.find((b) => b.type === 'mvhd');
    if (mvhdBox) {
      const mvhd = readPayload(fd, mvhdBox);
      if (mvhd && mvhd.length >= 16) {
        const mvhdVer = mvhd[0];
        const clockOff = mvhdVer === 1 ? 20 : 12;
        if (mvhd.length >= clockOff + 4) movieClock = mvhd.readUInt32BE(clockOff);
      }
    }

    const trexDefaults = new Map<number, number>();
    let mehdDuration: number | null = null;
    const mvexBox = moovChildren.find((b) => b.type === 'mvex');
    if (mvexBox) {
      const mvex = readChildren(fd, mvexBox.dataStart, mvexBox.end);
      if (!mvex) return null;
      let mehdSeen = false;
      for (const b of mvex) {
        if (b.type === 'mehd') {
          if (mehdSeen) return null;
          mehdSeen = true;
          const mehd = readPayload(fd, b);
          if (!mehd || mehd.length < (mehd[0] === 1 ? 12 : 8)) return null;
          const duration = headerDuration(mehd, mehd[0], 4);
          if (duration !== null && movieClock > 0) mehdDuration = duration / movieClock;
          continue;
        }
        if (b.type !== 'trex') continue;
        const trex = readPayload(fd, b);
        if (!trex || trex.length < 16) return null;
        trexDefaults.set(trex.readUInt32BE(4), trex.readUInt32BE(12));
      }
    }

    let track: ParsedTrack | null = null;
    for (const child of moovChildren) {
      if (child.type !== 'trak') continue;
      const parsed = parseVideoTrack(fd, child, targetTrackId, movieClock);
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
    const trackDuration = track.mediaDuration !== null ? track.mediaDuration / track.timescale : null;
    const trackCount = moovChildren.filter((b) => b.type === 'trak').length;
    const promises = [trackCount === 1 ? mehdDuration : null, trackDuration].filter((v): v is number => v !== null);
    return { track, fragmented: moofBoxes.length > 0, promisedEnd: promises.length ? Math.max(...promises) : null };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function mp4LastSampleTiming(file: string, targetTrackId?: number): Mp4SampleTiming | null {
  const parsed = readMp4Track(file, targetTrackId);
  if (!parsed || parsed.track.state.samples <= 0 || parsed.track.state.maxPtsDur <= 0) return null;
  return {
    samples: parsed.track.state.samples,
    lastDuration: parsed.track.state.maxPtsDur / parsed.track.timescale,
  };
}

export interface Mp4SampleCoverage {
  samples: number;
  /** Samples shown after a simple edit list, or null when edits or fragments make that count unproven. */
  visibleSamples: number | null;
  /** Sum of every declared sample duration in decode order. */
  sampleDuration: number;
  /** Decode time of the first sample in seconds, or null when the file does not state it firmly. */
  firstDecodeTime: number | null;
  /** End of media promised by mehd or mdhd in seconds from the zero of the media timeline. */
  promisedEnd: number | null;
  /** Duration of the sample with the latest presentation time. */
  lastDuration: number;
  /** Duration of the final sample in decode order. ffmpeg 7.1 writes zero here when it does not know it. */
  decodeLastDuration: number;
  fragmented: boolean;
}

export function mp4VideoSampleCoverage(file: string, targetTrackId?: number): Mp4SampleCoverage | null {
  const parsed = readMp4Track(file, targetTrackId);
  if (!parsed || parsed.track.state.samples <= 0) return null;
  const firstDecodeTime = parsed.track.state.firstDecodeTimeUnproven || parsed.track.state.firstDecodeTime === null
    ? null
    : parsed.track.state.firstDecodeTime / parsed.track.timescale;
  return {
    samples: parsed.track.state.samples,
    visibleSamples: parsed.fragmented ? null : parsed.track.state.visibleSamples,
    sampleDuration: parsed.track.state.dts / parsed.track.timescale,
    firstDecodeTime,
    promisedEnd: parsed.promisedEnd,
    lastDuration: parsed.track.state.maxPtsDur / parsed.track.timescale,
    decodeLastDuration: parsed.track.state.decodeLastDur / parsed.track.timescale,
    fragmented: parsed.fragmented,
  };
}
