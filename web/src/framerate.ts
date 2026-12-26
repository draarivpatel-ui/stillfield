// Reads a video's own frame timing from its container without playing it: MP4 and MOV (stts durations and ctts offsets) and
// WebM or Matroska (the video track's DefaultDuration, and the times of its blocks). Returns null when the file does not say (fragmented MP4,
// WebM from MediaRecorder, other containers); the page then warns that frames may have been missed.

export interface FrameRate {
  /** Typical frame rate (from the median frame duration). */
  fps: number;
  /** Fastest rate held for 3 frames in a row, or by 3 short frames within a second; above fps for variable frame rate. */
  maxFps: number;
  container: 'mp4' | 'webm';
}

const MAX_MOOV = 64 << 20;

async function bytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

interface Box {
  type: string;
  start: number; // payload start
  end: number;
}

function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let p = from;
  while (p + 8 <= to) {
    let size = u32(b, p);
    const type = fourcc(b, p + 4);
    let head = 8;
    if (size === 1) {
      if (p + 16 > to) break;
      size = u64(b, p + 8);
      head = 16;
    } else if (size === 0) size = to - p;
    if (size < head || p + size > to) break;
    out.push({ type, start: p + head, end: p + size });
    p += size;
  }
  return out;
}

const child = (b: Uint8Array, box: Box, type: string) => boxes(b, box.start, box.end).find((x) => x.type === type);

/** Typical and fastest frame duration, in ticks, of frames in the order they are shown (`second` ticks to a second). */
function pace(entries: { count: number; delta: number }[], second: number): { typical: number; fastest: number } {
  // Fastest rate held for at least 3 frames in a row: over every run of 3 consecutive frames, the longest of the
  // three durations, and the shortest such run. A short burst counts however rare it is; one glitch does not.
  // Cutting each entry to at most 3 frames keeps every distinct run of 3.
  const seq: number[] = [];
  for (const e of entries) for (let i = 0; i < Math.min(e.count, 3); i++) seq.push(e.delta);
  let fastest = Infinity;
  for (let i = 0; i + 3 <= seq.length; i++) fastest = Math.min(fastest, Math.max(seq[i], seq[i + 1], seq[i + 2]));
  if (!Number.isFinite(fastest)) fastest = Math.min(...seq);
  const frames = entries.reduce((n, e) => n + e.count, 0);
  const sorted = [...entries].sort((a, b) => a.delta - b.delta);
  const at = (q: number): number => {
    const k = Math.floor(q * (frames - 1));
    let seen = 0;
    for (const e of sorted) {
      seen += e.count;
      if (seen > k) return e.delta;
    }
    return sorted[sorted.length - 1].delta;
  };
  const typical = at(0.5);
  // Short flashes between long frames never make 3 short frames in a row. Three frames within one second that are
  // much shorter than the typical one count too; smaller differences are rounding.
  const short: { t: number; delta: number }[] = [];
  let t = 0;
  for (const e of entries) {
    if (e.delta < typical * 0.67) for (let i = 0; i < Math.min(e.count, 3); i++) short.push({ t: t + i * e.delta, delta: e.delta });
    t += e.count * e.delta;
  }
  // A slower short frame can sit between two faster ones. Find the smallest
  // duration cap that leaves three qualifying frames in any one second.
  if (short.length >= 3) {
    const hasThree = (cap: number): boolean => {
      let first = -Infinity, secondLast = -Infinity;
      for (const frame of short) {
        if (frame.delta > cap) continue;
        if (frame.t - first <= second) return true;
        first = secondLast;
        secondLast = frame.t;
      }
      return false;
    };
    let lo = 0, hi = sorted.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (hasThree(sorted[mid].delta)) hi = mid;
      else lo = mid + 1;
    }
    if (lo < sorted.length) fastest = Math.min(fastest, sorted[lo].delta);
  }
  return { typical, fastest };
}

/** Decode order can differ from display order. Adjacent presentation times give the actual holds. */
function presentationDurations(b: Uint8Array, ctts: Box, entries: { count: number; delta: number }[]) {
  const frames = entries.reduce((n, e) => n + e.count, 0);
  // A single run can claim billions of frames. Fall back to the unknown-rate warning before expanding it.
  if (frames > 1_000_000) return null;
  const pts = new Float64Array(frames);
  let dts = 0, index = 0, pos = ctts.start + 8, left = 0, offset = 0;
  let latest = -Infinity, finalHold = 0;
  for (const { count, delta } of entries) {
    for (let i = 0; i < count; i++) {
      while (!left) {
        const more = pos + 8 <= ctts.end;
        left = more ? u32(b, pos) : Infinity; // frames without an offset are shown at their decode time
        // Version 0 says unsigned, but QuickTime files have negative offsets in it too.
        offset = more ? u32(b, pos + 4) | 0 : 0;
        pos += 8;
      }
      const time = dts + offset;
      pts[index++] = time;
      if (time > latest) {
        latest = time;
        finalHold = delta;
      }
      dts += delta;
      left--;
    }
  }
  pts.sort();
  const shown: typeof entries = [];
  for (let i = 0; i < frames; i++) {
    const delta = i + 1 < frames ? pts[i + 1] - pts[i] : finalHold;
    if (!delta) continue; // replaced at once, never seen
    const last = shown[shown.length - 1];
    if (last?.delta === delta) last.count++;
    else shown.push({ count: 1, delta });
  }
  return shown;
}

/**
 * True when an edit list only delays, trims or shifts the video: empty entries first, then one at normal speed.
 * Several cuts can join short holds, and a speed change rescales every hold.
 */
function keepsHolds(moov: Uint8Array, elst: Box): boolean {
  if (elst.end - elst.start < 8) return false; // version, flags and entry count
  const version = moov[elst.start];
  if (version > 1) return false;
  const wide = version === 1;
  const size = wide ? 20 : 12;
  const count = u32(moov, elst.start + 4);
  if (count === 0) return true;
  let p = elst.start + 8;
  if (elst.end < p + count * size) return false;
  const last = p + (count - 1) * size;
  // A media time of -1 marks an empty entry, such as the delay of a video that starts after its sound.
  const empty = (at: number) => u32(moov, at + size - 8) === 0xffffffff && (!wide || u32(moov, at + size - 12) === 0xffffffff);
  while (p < last && empty(p)) p += size;
  return p === last && !empty(p) && u32(moov, p + size - 4) === 0x10000;
}

/** Frame durations of the first video track of an MP4 or MOV, in its timescale. */
export function mp4Rate(moov: Uint8Array): FrameRate | null {
  const top = { type: 'moov', start: 0, end: moov.length };
  // A movie-extends box marks a fragmented MP4. Its movie box can still hold an initial sample table, but that table
  // describes only the initial samples, not the frames in the fragments, so it cannot give the rate of the whole file.
  if (child(moov, top, 'mvex')) return null;
  for (const trak of boxes(moov, top.start, top.end).filter((x) => x.type === 'trak')) {
    const mdia = child(moov, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = child(moov, mdia, 'hdlr');
    if (!hdlr || fourcc(moov, hdlr.start + 8) !== 'vide') continue;
    const edts = child(moov, trak, 'edts');
    const elst = edts && child(moov, edts, 'elst');
    if (elst && !keepsHolds(moov, elst)) return null;
    const mdhd = child(moov, mdia, 'mdhd');
    if (!mdhd) return null;
    const timescale = moov[mdhd.start] === 1 ? u32(moov, mdhd.start + 20) : u32(moov, mdhd.start + 12);
    const stbl = (() => {
      const minf = child(moov, mdia, 'minf');
      return minf ? child(moov, minf, 'stbl') : undefined;
    })();
    const stts = stbl ? child(moov, stbl, 'stts') : undefined;
    if (!timescale || !stts) return null;
    const n = u32(moov, stts.start + 4);
    const entries: { count: number; delta: number }[] = [];
    let frames = 0;
    for (let i = 0; i < n && stts.start + 8 + i * 8 + 8 <= stts.end; i++) {
      const count = u32(moov, stts.start + 8 + i * 8);
      const delta = u32(moov, stts.start + 12 + i * 8);
      if (count) entries.push({ count, delta });
      if (delta) frames += count;
    }
    if (!frames) return null; // fragmented MP4: the sample table lives in the fragments
    const ctts = child(moov, stbl!, 'ctts');
    const shown = ctts ? presentationDurations(moov, ctts, entries) : entries.filter((e) => e.delta);
    if (!shown?.length) return null;
    const { typical, fastest } = pace(shown, timescale);
    const fps = timescale / typical;
    return { fps, maxFps: Math.max(fps, timescale / fastest), container: 'mp4' };
  }
  return null;
}

// ---------------------------------------------------------------- EBML (WebM, Matroska)

function vint(b: Uint8Array, p: number, keepMarker: boolean): { value: number; len: number; unknown: boolean } | null {
  const first = b[p];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || p + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = (first & (0xff >> len)) === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const DEFAULT_DURATION = 0x23e383;
const CLUSTER = 0x1f43b675;

export function webmRate(b: Uint8Array): FrameRate | null {
  const walk = (from: number, to: number): FrameRate | null | 'stop' => {
    let p = from;
    while (p < to) {
      const id = vint(b, p, true);
      if (!id) return 'stop';
      const size = vint(b, p + id.len, false);
      if (!size) return 'stop';
      const start = p + id.len + size.len;
      const end = size.unknown ? to : Math.min(to, start + size.value);
      if (id.value === CLUSTER) return 'stop';
      if (id.value === SEGMENT || id.value === TRACKS) {
        const r = walk(start, end);
        if (r) return r;
      } else if (id.value === TRACK_ENTRY) {
        let type = 0;
        let dur = 0;
        let q = start;
        while (q < end) {
          const cid = vint(b, q, true);
          const cs = cid && vint(b, q + cid.len, false);
          if (!cid || !cs || cs.unknown) break;
          const cstart = q + cid.len + cs.len;
          let v = 0;
          for (let i = 0; i < cs.value && i < 8; i++) v = v * 256 + b[cstart + i];
          if (cid.value === TRACK_TYPE) type = v;
          if (cid.value === DEFAULT_DURATION) dur = v;
          q = cstart + cs.value;
        }
        if (type === 1) return dur > 0 ? { fps: 1e9 / dur, maxFps: 1e9 / dur, container: 'webm' } : 'stop';
      }
      if (size.unknown) return 'stop';
      p = end;
    }
    return null;
  };
  const r = walk(0, b.length);
  return r === 'stop' ? null : r;
}

const TRACK_NUMBER = 0xd7;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const CLUSTER_TIME = 0xe7;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const SIMPLE_BLOCK = 0xa3;
const OPENED = new Set([SEGMENT, INFO, TRACKS, TRACK_ENTRY, CLUSTER, BLOCK_GROUP]);
const READ_STEP = 8 << 20;

/**
 * Fastest rate from the times of a WebM's own frames. DefaultDuration is only one number: in a file with a variable
 * frame rate it is the average, and short flashes between long frames are missed at that rate.
 */
async function webmFastest(blob: Blob): Promise<number> {
  let buf: Uint8Array = new Uint8Array(0);
  let at = 0; // where buf starts in the file
  let scale = 1e6; // nanoseconds in a tick
  let cluster = 0;
  let number = 0;
  let isVideo = false;
  let video = -1;
  const times: number[] = [];
  for (let p = 0; p < blob.size; ) {
    if (p < at || p + 64 > at + buf.length) {
      buf = await bytes(blob, p, p + READ_STEP);
      at = p;
    }
    const q = p - at;
    const id = vint(buf, q, true);
    const size = id && vint(buf, q + id.len, false);
    if (!id || !size) break;
    const start = q + id.len + size.len;
    let v = 0;
    if (size.value <= 8) for (let i = 0; i < size.value; i++) v = v * 256 + buf[start + i];
    if (id.value === TIMESTAMP_SCALE) scale = v;
    else if (id.value === CLUSTER_TIME) cluster = v;
    else if (id.value === TRACK_ENTRY) {
      number = 0;
      isVideo = false;
    } else if (id.value === TRACK_NUMBER || id.value === TRACK_TYPE) {
      // Either field can come first within a TrackEntry.
      if (id.value === TRACK_NUMBER) number = v;
      else isVideo = v === 1;
      if (isVideo && number && video < 0) video = number;
    } else if (id.value === SIMPLE_BLOCK || id.value === BLOCK) {
      const track = vint(buf, start, false);
      if (track && track.value === video) times.push(cluster + (((buf[start + track.len] << 24) | (buf[start + track.len + 1] << 16)) >> 16));
    }
    if (OPENED.has(id.value)) p = at + start;
    else if (size.unknown) break;
    else p = at + start + size.value;
  }
  times.sort((a, b) => a - b); // stored in decoding order
  const entries = times.slice(1).map((t, i) => ({ count: 1, delta: t - times[i] })).filter((e) => e.delta > 0);
  if (!entries.length || !(scale > 0)) return 0;
  const second = 1e9 / scale;
  const { typical, fastest } = pace(entries, second);
  // Times are usually rounded to 1 ms, so a constant rate can look that much faster than it is.
  return second / (Math.min(typical, fastest) + second / 1000);
}

export async function detectFrameRate(blob: Blob): Promise<FrameRate | null> {
  try {
    const head = await bytes(blob, 0, 16);
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const rate = webmRate(await bytes(blob, 0, 4 << 20));
      return rate && { ...rate, maxFps: Math.max(rate.fps, await webmFastest(blob)) };
    }
    if (fourcc(head, 4) !== 'ftyp' && fourcc(head, 4) !== 'moov' && fourcc(head, 4) !== 'wide' && fourcc(head, 4) !== 'mdat') return null;
    // walk the top level boxes by reading only their headers, then read moov whole
    let p = 0;
    while (p + 8 <= blob.size) {
      const h = await bytes(blob, p, p + 16);
      let size = u32(h, 0);
      const type = fourcc(h, 4);
      let head2 = 8;
      if (size === 1) {
        size = u64(h, 8);
        head2 = 16;
      } else if (size === 0) size = blob.size - p;
      if (size < head2) return null;
      if (type === 'moov') {
        if (size > MAX_MOOV) return null;
        return mp4Rate(await bytes(blob, p + head2, p + size));
      }
      p += size;
    }
    return null;
  } catch {
    return null;
  }
}
