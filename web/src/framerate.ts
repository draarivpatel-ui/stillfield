import { boxes, boxesStrict, child, fourcc, u16, u32, u64, vint, mp4Samples, webmSamples, type Box, type Samples, type Sample } from './samples.ts';
import { MAX_SIDX, sidxReach } from '../../src/core/sidx.ts';

// Reads a video's own frame timing from its container without playing it: MP4 and MOV (stts durations and ctts offsets,
// and for fragmented MP4 the mvex/trex defaults and moof/traf/tfhd/tfdt/trun sample times) and WebM or Matroska (the
// video track's DefaultDuration, and the times of its blocks). Returns null when the file does not say (other containers,
// or a fragmented MP4 whose fragments are missing, contradictory or cut off); the page then warns that frames may have been missed.

export interface FrameRate {
  /** Typical frame rate (from the median frame duration), or 0 when the file gives frame times but no positive frame duration. */
  fps: number;
  /** Fastest rate held for 3 frames in a row, or by 3 short frames within a second; above fps for variable frame rate.
   *  Infinity when the file gives no rate, only the times of its frames. */
  maxFps: number;
  /** When each frame is shown, or null when the file's list of frames is damaged or too long. */
  frames: FrameTimes | null;
  /** True when the frame list was not expanded because it holds more than 1,000,000 samples. */
  tooManySamples?: boolean;
  container: 'mp4' | 'webm';
  samples?: Samples;
  /** A WebM that ends before one of its parts does. Its frames are those that are there as a whole. */
  cut?: boolean;
  /** H.273 color metadata, when the container names it. */
  primaries?: string;
  transfer?: string;
  /** How many video tracks the container holds, when the MP4 reader counted them. */
  videoTracks?: number;
  /** False when several video tracks exist and the browser did not confirm which one it shows. */
  trackCertain?: boolean;
}

export interface FrameTimes {
  /** Start of every frame in seconds, in the order shown. The first is not 0 in every file. */
  at: Float64Array;
  /** The edit list shows only the frames from `from` up to, not including, `to`. */
  from: number;
  to: number;
  /** When the last frame shown ends after any edit-list clipping, if the file says so. */
  end?: number;
  /** When the last frame's own sample ends before edit-list clipping, if the file says so. */
  holdEnd?: number;
  /** True when the file does not say how long the last picture is held. */
  lastHoldUnknown?: boolean;
}

const MAX_MOOV = 64 << 20;
const MP4_TOP_BLOCK = 64 << 10;

async function bytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
}

class Mp4TopScan {
  private readonly blob: Blob;
  private at = 0;
  private block: Uint8Array = new Uint8Array(0);

  constructor(blob: Blob) {
    this.blob = blob;
  }

  async header(p: number): Promise<Uint8Array> {
    const need = Math.min(16, this.blob.size - p);
    if (p < this.at || p + need > this.at + this.block.length) {
      this.block = await bytes(this.blob, p, p + MP4_TOP_BLOCK);
      this.at = p;
    }
    return this.block.subarray(p - this.at, p - this.at + need);
  }
}

interface Mp4TopBox {
  start: number;
  size: number;
  type: string;
  head: number;
  header: Uint8Array;
  tooSmall: boolean;
  outside: boolean;
}

async function* mp4TopBoxes(blob: Blob): AsyncGenerator<Mp4TopBox> {
  const scan = new Mp4TopScan(blob);
  let p = 0;
  while (p + 8 <= blob.size) {
    const header = await scan.header(p);
    let size = u32(header, 0);
    const type = fourcc(header, 4);
    let head = 8;
    if (size === 1) {
      size = u64(header, 8);
      head = 16;
    } else if (size === 0) size = blob.size - p;
    const tooSmall = size < head;
    const outside = p + size > blob.size;
    yield { start: p, size, type, head, header, tooSmall, outside };
    if (tooSmall || outside) return;
    p += size;
  }
}

interface ColorInfo {
  primaries?: string;
  transfer?: string;
}

function colorInfo(primaries: number, transfer: number): ColorInfo {
  const p = ({ 9: 'bt2020', 12: 'smpte432' } as Record<number, string>)[primaries];
  const t = ({ 16: 'smpte2084', 18: 'arib-std-b67' } as Record<number, string>)[transfer];
  return { ...(p ? { primaries: p } : {}), ...(t ? { transfer: t } : {}) };
}

/** Color metadata in the first visual sample description of an MP4 sample table. */
function mp4Color(moov: Uint8Array, stbl: Box): ColorInfo {
  const stsd = child(moov, stbl, 'stsd');
  if (!stsd) return {};
  for (const entry of boxes(moov, stsd.start + 8, stsd.end)) {
    // A visual sample entry holds 78 bytes of fields before its child boxes.
    for (const box of boxes(moov, entry.start + 78, entry.end)) {
      if (box.type !== 'colr' || box.end - box.start < 8) continue;
      const kind = fourcc(moov, box.start);
      if (kind !== 'nclx' && kind !== 'nclc') continue;
      return colorInfo(u16(moov, box.start + 4), u16(moov, box.start + 6));
    }
  }
  return {};
}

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

/** When each frame is shown, in ticks. Decode order can differ from display order. */
function presentationTimes(b: Uint8Array, ctts: Box | undefined, entries: { count: number; delta: number }[], collect: boolean) {
  const frames = entries.reduce((n, e) => n + e.count, 0);
  // A single run can claim billions of frames. Give up before expanding it.
  if (frames > 1_000_000) return null;
  const pts = new Float64Array(frames);
  let dts = 0, index = 0, pos = ctts ? ctts.start + 8 : 0, left = 0, offset = 0;
  let latest = -Infinity, finalHold = 0;
  for (const { count, delta } of entries) {
    for (let i = 0; i < count; i++) {
      while (!left) {
        const more = !!ctts && pos + 8 <= ctts.end;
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
  const order = collect ? pts.slice() : undefined;
  pts.sort();
  return { pts, finalHold, order };
}

/** Adjacent presentation times give the actual holds. */
function presentationDurations({ pts, finalHold }: { pts: Float64Array; finalHold: number }) {
  const shown: { count: number; delta: number }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const delta = i + 1 < pts.length ? pts[i + 1] - pts[i] : finalHold;
    if (!delta) continue; // replaced at once, never seen
    const last = shown[shown.length - 1];
    if (last?.delta === delta) last.count++;
    else shown.push({ count: 1, delta });
  }
  return shown;
}

interface Edit {
  /** Empty time before the video, in ticks of the movie. */
  delay: number;
  /** Where the video starts, in its own ticks. */
  start: number;
  /** How much of it is shown, in ticks of the movie. */
  length: number;
}

/**
 * The edit list when it only delays, trims or shifts the video: empty entries first, then one at normal speed.
 * Several cuts can join short holds, and a speed change rescales every hold: null.
 */
function readEdit(moov: Uint8Array, elst: Box): Edit | null {
  if (elst.end - elst.start < 8) return null; // version, flags and entry count
  const version = moov[elst.start];
  if (version > 1) return null;
  const wide = version === 1;
  const size = wide ? 20 : 12;
  const count = u32(moov, elst.start + 4);
  if (count === 0) return { delay: 0, start: 0, length: Infinity };
  let p = elst.start + 8;
  if (elst.end < p + count * size) return null;
  const last = p + (count - 1) * size;
  // A media time of -1 marks an empty entry, such as the delay of a video that starts after its sound.
  const empty = (at: number) => u32(moov, at + size - 8) === 0xffffffff && (!wide || u32(moov, at + size - 12) === 0xffffffff);
  const ticks = (at: number) => (wide ? u64(moov, at) : u32(moov, at));
  let delay = 0;
  while (p < last && empty(p)) {
    delay += ticks(p);
    p += size;
  }
  if (p !== last || empty(p) || u32(moov, p + size - 4) !== 0x10000) return null;
  return { delay, start: ticks(p + (wide ? 8 : 4)), length: ticks(p) || Infinity };
}

/** The clock of a movie or media header, in ticks a second. */
const clock = (b: Uint8Array, head: Box) => u32(b, head.start + (b[head.start] === 1 ? 20 : 12));

/** Start of every frame in seconds on the clock of the movie, and which of them the edit list shows. */
function frameTimes({ pts, finalHold }: { pts: Float64Array; finalHold: number }, timescale: number, edit: Edit | null, movieClock: number): FrameTimes | null {
  if (edit && !movieClock) return null;
  const delay = edit ? edit.delay / movieClock : 0;
  const start = edit?.start ?? 0;
  // The length is rounded to the clock of the movie.
  const end = edit ? start + ((edit.length + 1) / movieClock) * timescale : Infinity;
  let from = 0;
  while (from < pts.length && pts[from] < start) from++;
  let to = pts.length;
  while (to > from && pts[to - 1] >= end) to--;
  const at = pts.map((t) => (t - start) / timescale + delay);
  const last = pts.length ? (pts[pts.length - 1] + finalHold - start) / timescale + delay : 0;
  return { at, from, to, end: edit ? Math.min(last, delay + edit.length / movieClock) : last, holdEnd: last, lastHoldUnknown: finalHold === 0 };
}

interface Mp4VideoChoice {
  traks: Box[];
  trak?: Box;
  count: number;
  certain: boolean;
}

/** The track's enabled flag in tkhd. A missing or unreadable header is not proof that it is disabled. */
function trackEnabled(moov: Uint8Array, trak: Box): boolean {
  const tkhd = child(moov, trak, 'tkhd');
  if (!tkhd || tkhd.end - tkhd.start < 4) return true;
  const flags = (moov[tkhd.start + 1] << 16) | (moov[tkhd.start + 2] << 8) | moov[tkhd.start + 3];
  return (flags & 1) !== 0;
}

function videoHandler(moov: Uint8Array, trak: Box): boolean {
  const mdia = child(moov, trak, 'mdia');
  const hdlr = mdia && child(moov, mdia, 'hdlr');
  return !!hdlr && hdlr.end - hdlr.start >= 12 && fourcc(moov, hdlr.start + 8) === 'vide';
}

/** The sample count in stsz or its compact stz2 form, or null when the table is absent or too short. */
function tableSampleCount(moov: Uint8Array, stbl: Box): number | null {
  const sizes = child(moov, stbl, 'stsz') ?? child(moov, stbl, 'stz2');
  if (!sizes || sizes.end - sizes.start < 12) return null;
  return u32(moov, sizes.start + 8);
}

/**
 * True when a sample entry holds JPEG or PNG pictures. MOV names them in the entry itself. MP4 writes mp4v and
 * names them in the object type of its esds box: 0x6c is JPEG, 0x6d is PNG.
 */
function stillEntry(moov: Uint8Array, entry: Box): boolean {
  if (entry.type === 'jpeg' || entry.type === 'png ') return true;
  if (entry.type !== 'mp4v') return false;
  const esds = boxes(moov, entry.start + 78, entry.end).find((box) => box.type === 'esds');
  if (!esds) return false;
  let p = esds.start + 4;
  // Steps over a descriptor's tag and its length of one to four bytes.
  const open = (tag: number) => {
    if (p >= esds.end || moov[p++] !== tag) return false;
    for (let i = 0; i < 4 && p < esds.end; i++) if (!(moov[p++] & 0x80)) return true;
    return false;
  };
  if (!open(0x03) || p + 3 > esds.end) return false;
  const flags = moov[p + 2];
  p += 3;
  if (flags & 0x80) p += 2; // the stream it depends on
  if (flags & 0x40) p += 1 + (moov[p] ?? 0); // an address
  if (flags & 0x20) p += 2; // the clock's stream
  if (!open(0x04) || p >= esds.end) return false;
  return moov[p] === 0x6c || moov[p] === 0x6d;
}

/** The sample table of a trak box. */
function sampleTable(moov: Uint8Array, trak: Box): Box | undefined {
  const mdia = child(moov, trak, 'mdia');
  const minf = mdia && child(moov, mdia, 'minf');
  return minf && child(moov, minf, 'stbl');
}

/** True when a video track is one still JPEG or PNG sample, the file form of cover art. */
function oneStillPicture(moov: Uint8Array, trak: Box): boolean {
  const stbl = sampleTable(moov, trak);
  const stsd = stbl && child(moov, stbl, 'stsd');
  if (!stbl || !stsd || stsd.end - stsd.start < 8) return false;
  const entry = boxes(moov, stsd.start + 8, stsd.end)[0];
  return !!entry && stillEntry(moov, entry) && tableSampleCount(moov, stbl) === 1;
}

/** The reference boxes inside a trak's tref, or none when there is no tref. */
function trackReferences(moov: Uint8Array, trak: Box): Box[] {
  const tref = child(moov, trak, 'tref');
  return tref ? boxes(moov, tref.start, tref.end) : [];
}

/**
 * Cover art is not another video programme. A thmb reference is made by the thumbnail track itself;
 * a chap reference names the chapter track, which ffmpeg exposes as attached pictures. One JPEG or
 * PNG sample is cover art even without either reference. When every video track is a cover, keep the
 * old single-track answer rather than inventing an empty video.
 */
function playableVideoTracks(moov: Uint8Array, allTraks: Box[]): Box[] {
  const videos = allTraks.filter((trak) => videoHandler(moov, trak));
  const chapterTargets = new Set<number>();
  for (const trak of allTraks) {
    for (const ref of trackReferences(moov, trak)) {
      if (ref.type !== 'chap') continue;
      for (let p = ref.start; p + 4 <= ref.end; p += 4) chapterTargets.add(u32(moov, p));
    }
  }
  // The reference can stand on the film instead and name its thumbnails. The film has more pictures than they do.
  const pictures = (trak?: Box) => {
    const stbl = trak && sampleTable(moov, trak);
    return (stbl && tableSampleCount(moov, stbl)) || 0;
  };
  const smallerCopy = (trak: Box, of: number) => {
    const count = pictures(trak);
    return count > 0 && count <= pictures(videos.find((other) => trackId(moov, other) === of));
  };
  const playable = videos.filter((trak) => {
    const id = trackId(moov, trak);
    if (id !== null && chapterTargets.has(id)) return false;
    if (trackReferences(moov, trak).some((ref) => ref.type === 'thmb' && ref.end - ref.start >= 4 && smallerCopy(trak, u32(moov, ref.start)))) return false;
    return !oneStillPicture(moov, trak);
  });
  return playable.length ? playable : videos;
}

/**
 * The ID of the track a browser says it shows, or none when it does not say. WebKit marks every switched-on
 * video track as selected and shows the first one, so several selected tracks name no single one.
 */
export function shownTrackId(tracks?: ArrayLike<{ id?: string; selected?: boolean }>): string | undefined {
  const all = Array.from(tracks ?? []);
  const selected = all.filter((track) => track.selected);
  if (selected.length) return selected.length === 1 ? selected[0].id : undefined;
  return all.length === 1 ? all[0].id : undefined;
}

/**
 * Which video track a player is expected to show. ffmpeg writes the default disposition as the only
 * enabled video track in MP4; when a browser exposes its own selected numeric track ID, that choice wins.
 * With several tracks and no browser confirmation the answer is useful but not certain.
 */
function chooseMp4VideoTrack(moov: Uint8Array, preferredTrack?: number | string): Mp4VideoChoice {
  const top = { type: 'moov', start: 0, end: moov.length };
  const allTraks = boxes(moov, top.start, top.end).filter((trak) => trak.type === 'trak');
  const allVideos = allTraks.filter((trak) => videoHandler(moov, trak));
  const traks = playableVideoTracks(moov, allTraks);
  const count = traks.length;
  if (!count) return { traks, count, certain: true };
  const wanted = typeof preferredTrack === 'number' ? preferredTrack :
    preferredTrack && /^\d+$/.test(preferredTrack) ? Number(preferredTrack) : NaN;
  let preferredIsAttachment = false;
  if (Number.isSafeInteger(wanted) && wanted > 0) {
    const chosen = traks.find((trak) => trackId(moov, trak) === wanted);
    if (chosen) return { traks, trak: chosen, count, certain: true };
    // Browser track IDs are not container IDs in every browser, so an unknown positive ID is ignored. An ID that is
    // in the file but was sorted out as cover art is real evidence that the playable fallback is not confirmed.
    preferredIsAttachment = allVideos.some((trak) => trackId(moov, trak) === wanted);
  }
  const enabled = traks.filter((trak) => trackEnabled(moov, trak));
  return { traks, trak: enabled[0] ?? traks[0], count, certain: count === 1 && !preferredIsAttachment };
}

/** Frame durations of the video track of an MP4 or MOV, in its timescale. */
export function mp4Rate(moov: Uint8Array, collect = false, preferredTrack?: number | string): FrameRate | null {
  const top = { type: 'moov', start: 0, end: moov.length };
  // A movie-extends box marks a fragmented MP4. Its movie box can still hold an initial sample table, but that table
  // describes only the initial samples, not the frames in the fragments, so it cannot give the rate of the whole file.
  if (child(moov, top, 'mvex')) return null;
  const choice = chooseMp4VideoTrack(moov, preferredTrack);
  for (const trak of choice.trak ? [choice.trak] : []) {
    const mdia = child(moov, trak, 'mdia');
    if (!mdia) return null;
    const edts = child(moov, trak, 'edts');
    const elst = edts && child(moov, edts, 'elst');
    const edit = elst ? readEdit(moov, elst) : null;
    if (elst && !edit) return null;
    const mdhd = child(moov, mdia, 'mdhd');
    if (!mdhd) return null;
    const timescale = clock(moov, mdhd);
    const stbl = (() => {
      const minf = child(moov, mdia, 'minf');
      return minf ? child(moov, minf, 'stbl') : undefined;
    })();
    const stts = stbl ? child(moov, stbl, 'stts') : undefined;
    if (!timescale || !stts) return null;
    const n = u32(moov, stts.start + 4);
    const entries: { count: number; delta: number }[] = [];
    let sampleCount = 0;
    for (let i = 0; i < n && stts.start + 8 + i * 8 + 8 <= stts.end; i++) {
      const count = u32(moov, stts.start + 8 + i * 8);
      const delta = u32(moov, stts.start + 12 + i * 8);
      if (count) {
        entries.push({ count, delta });
        sampleCount += count;
      }
    }
    if (!sampleCount) return null; // fragmented MP4: the sample table lives in the fragments
    const ctts = child(moov, stbl!, 'ctts');
    const tooManySamples = sampleCount > 1_000_000;
    const times = tooManySamples ? null : presentationTimes(moov, ctts, entries, collect);
    const shown = ctts && !tooManySamples ? times && presentationDurations(times) : entries.filter((e) => e.delta);
    if (!shown) return null;
    // Several samples with no positive duration at all cannot be separated; one still has an exact start.
    if (!shown.length && sampleCount !== 1) return null;
    // The durations must cover every picture in the file, or some frames have no known time.
    const stsz = child(moov, stbl!, 'stsz') ?? child(moov, stbl!, 'stz2');
    const listed = times && stsz && u32(moov, stsz.start + 8) === times.pts.length;
    const mvhd = child(moov, top, 'mvhd');
    const timing = shown.length ? pace(shown, timescale) : null;
    const fps = timing ? timescale / timing.typical : 0;
    const samples = listed && times.order ? mp4Samples(moov, trak, stbl!, times.order) : undefined;
    return { fps, maxFps: timing ? Math.max(fps, timescale / timing.fastest) : Infinity, ...(samples && { samples }), frames: listed ? frameTimes(times, timescale, edit, mvhd ? clock(moov, mvhd) : 0) : null, container: 'mp4', ...(tooManySamples && { tooManySamples }), ...mp4Color(moov, stbl!), ...(choice.count > 1 || !choice.certain ? { videoTracks: choice.count, trackCertain: choice.certain } : {}) };
  }
  return null;
}

// ---------------------------------------------------------------- fragmented MP4 (moof/traf/tfhd/tfdt/trun)

/** A moof box holds only fragment metadata, never media data, so it stays small; cap it like moov. */
const MAX_MOOF = 16 << 20;
/** Same per-file sample limit as presentationTimes uses for stts/ctts. */
const MAX_SAMPLES = 1_000_000;
/** More moof boxes than this make a degenerate file (a fragment per frame over hours): reading them
 *  all would serialize hundreds of thousands of small reads before any frame is screened. */
const MAX_MOOF_BOXES = 100_000;

/** Default sample values from a trex box, per track ID. */
interface TrexDefault {
  description: number;
  duration: number;
  size: number;
  flags: number;
}

function readTrex(moov: Uint8Array, mvex: Box): Map<number, TrexDefault> | null {
  const out = new Map<number, TrexDefault>();
  for (const box of boxes(moov, mvex.start, mvex.end)) {
    if (box.type !== 'trex') continue;
    if (box.end - box.start < 24) return null;
    out.set(u32(moov, box.start + 4), {
      description: u32(moov, box.start + 8),
      duration: u32(moov, box.start + 12),
      size: u32(moov, box.start + 16),
      flags: u32(moov, box.start + 20),
    });
  }
  return out;
}

/** The track ID of a trak box, from its tkhd (version 0 or 1). */
function trackId(moov: Uint8Array, trak: Box): number | null {
  const tkhd = child(moov, trak, 'tkhd');
  if (!tkhd || tkhd.end - tkhd.start < 16) return null;
  const off = moov[tkhd.start] === 1 ? 20 : 12;
  if (tkhd.end - tkhd.start < off + 4) return null;
  return u32(moov, tkhd.start + off);
}

/** Track fragment header: the track ID and any defaults that override trex. */
interface TfhdInfo {
  trackId: number;
  moofBase: boolean;
  base?: number;
  description?: number;
  duration?: number;
  size?: number;
  flags?: number;
}

function readTfhd(b: Uint8Array, box: Box): TfhdInfo | null {
  if (box.end - box.start < 8) return null;
  const flags = (b[box.start + 1] << 16) | (b[box.start + 2] << 8) | b[box.start + 3];
  const id = u32(b, box.start + 4);
  let p = box.start + 8;
  const out: TfhdInfo = { trackId: id, moofBase: !!(flags & 0x020000) };
  if (flags & 0x000001) { if (p + 8 > box.end) return null; out.base = u64(b, p); p += 8; }
  if (flags & 0x000002) { if (p + 4 > box.end) return null; out.description = u32(b, p); p += 4; }
  if (flags & 0x000008) { if (p + 4 > box.end) return null; out.duration = u32(b, p); p += 4; }
  if (flags & 0x000010) { if (p + 4 > box.end) return null; out.size = u32(b, p); p += 4; }
  if (flags & 0x000020) { if (p + 4 > box.end) return null; out.flags = u32(b, p); p += 4; }
  return out;
}

/** Track fragment decode time: base media decode time, version 0 (u32) or 1 (u64). */
function readTfdt(b: Uint8Array, box: Box): number | null {
  if (box.end - box.start < 8) return null;
  const version = b[box.start];
  if (version === 0) return u32(b, box.start + 4);
  if (version === 1) {
    if (box.end - box.start < 12) return null;
    return u64(b, box.start + 4);
  }
  return null;
}

/**
 * A trun box parsed into per-sample durations and composition time offsets. When a field is absent
 * for all samples the matching array is undefined and the caller applies the tfhd or trex default.
 * Version 1 composition offsets are signed; version 0 are unsigned.
 */
interface TrunData {
  count: number;
  offset?: number;
  firstFlags?: number;
  sizes?: number[];
  flags?: number[];
  durations?: number[];
  ctos?: number[];
}

function readTrun(b: Uint8Array, box: Box): TrunData | null {
  if (box.end - box.start < 8) return null;
  const version = b[box.start];
  if (version > 1) return null;
  const flags = (b[box.start + 1] << 16) | (b[box.start + 2] << 8) | b[box.start + 3];
  const count = u32(b, box.start + 4);
  if (count > MAX_SAMPLES) return null;
  let p = box.start + 8;
  const out: TrunData = { count };
  if (flags & 0x000001) { if (p + 4 > box.end) return null; out.offset = u32(b, p) | 0; p += 4; }
  if (flags & 0x000004) { if (p + 4 > box.end) return null; out.firstFlags = u32(b, p); p += 4; }
  const hasDur = (flags & 0x000100) !== 0;
  const hasSize = (flags & 0x000200) !== 0;
  const hasFlags = (flags & 0x000400) !== 0;
  const hasCto = (flags & 0x000800) !== 0;
  const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
  if (p + count * stride > box.end) return null;
  if (hasSize) out.sizes = [];
  if (hasFlags) out.flags = [];
  if (hasDur) out.durations = [];
  if (hasCto) out.ctos = [];
  // Sample fields are interleaved per sample: duration, size, flags, composition offset. A run without any
  // only claims a number of samples: counting to it would freeze the page in a file with many such runs.
  for (let i = 0; stride && i < count; i++) {
    if (hasDur) { if (p + 4 > box.end) return null; out.durations!.push(u32(b, p)); p += 4; }
    if (hasSize) { if (p + 4 > box.end) return null; out.sizes!.push(u32(b, p)); p += 4; }
    if (hasFlags) { if (p + 4 > box.end) return null; out.flags!.push(u32(b, p)); p += 4; }
    if (hasCto) { if (p + 4 > box.end) return null; out.ctos!.push(version === 1 ? (u32(b, p) | 0) : u32(b, p)); p += 4; }
  }
  return out;
}

/** With no base-data-offset or default-base-is-moof, the next track starts relative
 * to the end of this one. Only follow runs with known sizes in forward order. */
function trackDataEnd(b: Uint8Array, children: Box[], base: number, defaultSize: number): number | undefined {
  let end: number | undefined;
  for (const box of children) {
    if (box.type !== 'trun') continue;
    const run = readTrun(b, box);
    if (!run || !run.count) return;
    const start: number = run.offset === undefined ? end ?? base : base + run.offset;
    if (start < 0 || (end !== undefined && start < end)) return;
    if (run.sizes) {
      if (run.sizes.includes(0)) return;
      end = run.sizes.reduce((n, size) => n + size, start);
    } else {
      if (!defaultSize) return;
      end = start + run.count * defaultSize;
    }
    if (!Number.isSafeInteger(end)) return;
  }
  return end;
}

/**
 * Frame timing of a fragmented MP4: the first video track's initial samples in moov (when the file
 * was not written with empty_moov) plus every sample in the moof boxes, on the track's own clock.
 * Returns null when any fragment box is missing, contradictory or cut off, so the page keeps its
 * even sampling and its warning. Only box headers and the small metadata boxes are read, never mdat.
 */
async function mp4FragmentedRate(blob: Blob, moov: Uint8Array, moofRanges: { base: number; start: number; end: number }[], collect: boolean, preferredTrack?: number | string): Promise<FrameRate | null> {
  const top = { type: 'moov', start: 0, end: moov.length };
  const mvex = child(moov, top, 'mvex');
  if (!mvex) return null;
  const trex = readTrex(moov, mvex);
  if (!trex) return null;
  const mvhd = child(moov, top, 'mvhd');
  const movieClock = mvhd ? clock(moov, mvhd) : 0;

  const choice = chooseMp4VideoTrack(moov, preferredTrack);
  for (const trak of choice.trak ? [choice.trak] : []) {
    const mdia = child(moov, trak, 'mdia');
    if (!mdia) return null;

    const id = trackId(moov, trak);
    if (id === null) return null;
    const edts = child(moov, trak, 'edts');
    const elst = edts && child(moov, edts, 'elst');
    const edit = elst ? readEdit(moov, elst) : null;
    if (elst && !edit) return null;
    const mdhd = child(moov, mdia, 'mdhd');
    if (!mdhd) return null;
    const timescale = clock(moov, mdhd);
    if (!timescale) return null;
    const stbl = (() => {
      const minf = child(moov, mdia, 'minf');
      return minf ? child(moov, minf, 'stbl') : undefined;
    })();

    // Every sample's decode time, duration and composition offset, in the track's timescale.
    // A zero or absent duration means the length of that sample is indeterminate. Its own start can still
    // be known, but the start of every later sample is unknown until a tfdt gives the decode time again.
    const samples: { dts: number; duration: number; cto: number; known: boolean }[] = [];
    let dts = 0;
    let timeKnown = true;

    // Initial samples in the movie box, when the file was not written with empty_moov.
    if (stbl) {
      const stts = child(moov, stbl, 'stts');
      if (stts) {
        const n = u32(moov, stts.start + 4);
        const ctts = child(moov, stbl, 'ctts');
        let cttsPos = ctts ? ctts.start + 8 : 0;
        let cttsLeft = 0;
        let cttsOffset = 0;
        for (let i = 0; i < n && stts.start + 8 + i * 8 + 8 <= stts.end; i++) {
          const count = u32(moov, stts.start + 8 + i * 8);
          const delta = u32(moov, stts.start + 12 + i * 8);
          if (!count) continue;
          // A damaged count must not freeze the page: refuse before expanding the run.
          if (samples.length + count > MAX_SAMPLES) return null;
          for (let j = 0; j < count; j++) {
            while (!cttsLeft) {
              const more = !!ctts && cttsPos + 8 <= ctts.end;
              cttsLeft = more ? u32(moov, cttsPos) : Infinity;
              cttsOffset = more ? u32(moov, cttsPos + 4) | 0 : 0;
              cttsPos += 8;
            }
            samples.push({ dts, duration: delta, cto: cttsOffset, known: timeKnown });
            if (!delta) timeKnown = false;
            dts += delta;
            cttsLeft--;
          }
        }
      }
    }

    const trexDefault = trex.get(id) ?? { description: 0, duration: 0, size: 0, flags: 0 };
    let index = collect && stbl ? mp4Samples(moov, trak, stbl, Float64Array.from(samples, (s) => s.dts + s.cto)) : undefined;
    let sawVideoTraf = false;

    for (const range of moofRanges) {
      if (range.end - range.start > MAX_MOOF) return null;
      const moof = await bytes(blob, range.start, range.end);
      const moofTop = { type: 'moof', start: 0, end: moof.length };
      // Fragment boxes are read strictly: a damaged moof or traf read in part would count as complete.
      const moofChildren = boxesStrict(moof, moofTop.start, moofTop.end);
      if (!moofChildren) return null;
      const tracks = moofChildren.filter((x) => x.type === 'traf');
      let previousEnd: number | undefined = range.base;
      for (const traf of tracks) {
        const trafChildren = boxesStrict(moof, traf.start, traf.end);
        if (!trafChildren) return null;
        const tfhdBox = trafChildren.find((x) => x.type === 'tfhd');
        if (!tfhdBox) return null;
        const tfhd = readTfhd(moof, tfhdBox);
        if (!tfhd) return null;
        const dataBase: number | undefined = tfhd.base ?? (tfhd.moofBase ? range.base : previousEnd);
        if (tfhd.trackId !== id) {
          if (index && traf !== tracks.at(-1)) {
            const size = tfhd.size ?? trex.get(tfhd.trackId)?.size ?? 0;
            previousEnd = dataBase === undefined ? undefined : trackDataEnd(moof, trafChildren, dataBase, size);
          }
          continue;
        }
        sawVideoTraf = true;
        const defaultDur = tfhd.duration ?? trexDefault.duration;
        let offset: number | undefined = dataBase;
        if (dataBase === undefined || (tfhd.description ?? trexDefault.description) !== 1
          || trafChildren.some((b) => b.type === 'senc' || b.type === 'saiz')) index = undefined;
        const tfdtBox = trafChildren.find((x) => x.type === 'tfdt');
        if (tfdtBox) {
          const base = readTfdt(moof, tfdtBox);
          if (base === null) return null;
          // A decode time that goes back before a frame already read contradicts the fragments read
          // so far; the times cannot be trusted. Keep the old behaviour: no rate and a warning.
          if (samples.length && base < dts) return null;
          dts = base;
          timeKnown = true;
        }
        for (const trunBox of trafChildren.filter((x) => x.type === 'trun')) {
          const trun = readTrun(moof, trunBox);
          if (!trun) return null;
          if (samples.length + trun.count > MAX_SAMPLES) return null;
          if (trun.offset !== undefined && dataBase !== undefined) offset = dataBase + trun.offset;
          for (let i = 0; i < trun.count; i++) {
            const dur = trun.durations?.[i] ?? defaultDur ?? 0;
            const cto = trun.ctos?.[i] ?? 0;
            samples.push({ dts, duration: dur, cto, known: timeKnown });
            if (index && offset !== undefined) {
              const size = trun.sizes?.[i] ?? tfhd.size ?? trexDefault.size;
              const flags = trun.flags?.[i] ?? (i === 0 ? trun.firstFlags : undefined) ?? tfhd.flags ?? trexDefault.flags;
              index.list.push({ offset, size, key: !(flags & 0x10000), pts: dts + cto });
              offset += size;
            }
            if (!dur) timeKnown = false;
            dts += dur;
          }
        }
        previousEnd = offset;
      }
    }

    // A fragmented file whose fragments hold no video track fragment cannot be read completely:
    // keep the old behaviour of no rate and a warning.
    if (!sawVideoTraf) return null;
    if (!samples.length) return null;
    // A sample after an indeterminate zero duration has no knowable start unless a later tfdt reset the clock.
    if (samples.some((sample) => !sample.known)) return null;

    // Presentation times in display order, as presentationTimes builds them for stts/ctts.
    const pts = new Float64Array(samples.length);
    let latest = -Infinity;
    let finalHold = 0;
    for (let i = 0; i < samples.length; i++) {
      const time = samples[i].dts + samples[i].cto;
      pts[i] = time;
      if (time > latest) { latest = time; finalHold = samples[i].duration; }
    }
    pts.sort();

    const shown = presentationDurations({ pts, finalHold });
    const timing = shown.length ? pace(shown, timescale) : null;
    const fps = timing ? timescale / timing.typical : 0;
    // Every fragment was read whole and parsed; the list covers all samples the file declares.
    const frames = frameTimes({ pts, finalHold }, timescale, edit, movieClock);
    // An edit list is written before the fragments exist, so it cannot know how long the video
    // becomes. When it ends before the last frame the fragments hold, frames at the end would be
    // left out without a word (allowing the one frame that rounding the end costs). Keep the old
    // behaviour instead: no rate, even sampling and the warning.
    if (edit && Number.isFinite(edit.length) && frames && pts.length - frames.to > 1) return null;
    return {
      fps,
      maxFps: timing ? Math.max(fps, timescale / timing.fastest) : Infinity,
      frames,
      container: 'mp4',
      ...(index && { samples: index }),
      ...(stbl ? mp4Color(moov, stbl) : {}),
      ...(choice.count > 1 || !choice.certain ? { videoTracks: choice.count, trackCertain: choice.certain } : {}),
    };
  }
  return null;
}

// ---------------------------------------------------------------- EBML (WebM, Matroska)

const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const DEFAULT_DURATION = 0x23e383;
const CLUSTER = 0x1f43b675;
const VIDEO = 0xe0;
const COLOUR = 0x55b0;
const TRANSFER = 0x55ba;
const PRIMARIES = 0x55bb;

/** Color metadata in a WebM track entry. */
function webmColor(b: Uint8Array, from: number, to: number): ColorInfo {
  let primaries = 0;
  let transfer = 0;
  const walk = (start: number, end: number): void => {
    let p = start;
    while (p < end) {
      const id = vint(b, p, true);
      const size = id && vint(b, p + id.len, false);
      if (!id || !size) return;
      const payload = p + id.len + size.len;
      const next = size.unknown ? end : Math.min(end, payload + size.value);
      let value = 0;
      for (let i = 0; i < size.value && i < 8; i++) value = value * 256 + b[payload + i];
      if (id.value === PRIMARIES) primaries = value;
      else if (id.value === TRANSFER) transfer = value;
      if (id.value === VIDEO || id.value === COLOUR) walk(payload, next);
      if (size.unknown) return;
      p = next;
    }
  };
  walk(from, to);
  return colorInfo(primaries, transfer);
}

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
        const color = webmColor(b, start, end);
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
        if (type === 1) return dur > 0 ? { fps: 1e9 / dur, maxFps: 1e9 / dur, frames: null, container: 'webm', ...color } : 'stop';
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
const CODEC_ID = 0x86;
const VP8 = 0x565f565038; // the text V_VP8
const CONTENT_ENCODINGS = 0x6d80;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const CLUSTER_TIME = 0xe7;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const SIMPLE_BLOCK = 0xa3;
const OPENED = new Set([SEGMENT, INFO, TRACKS, TRACK_ENTRY, CLUSTER, BLOCK_GROUP]);
const READ_STEP = 8 << 20;

/**
 * The times of a WebM's own frames, and the fastest rate from them. DefaultDuration is only one number: in a file with
 * a variable frame rate it is the average, and short flashes between long frames are missed at that rate.
 * `cut` says that a part declares more bytes than the file has. A recording whose writer never knew the sizes, and
 * that stops between two parts, is not provably cut.
 */
async function webmFrames(blob: Blob, collect = false): Promise<{ maxFps: number; frames: FrameTimes | null; cut: boolean; samples?: Samples }> {
  let buf: Uint8Array = new Uint8Array(0);
  let at = 0; // where buf starts in the file
  let scale = 1e6; // nanoseconds in a tick
  let cluster = 0;
  let track = { number: 0, isVideo: false, vp8: false, encoded: false, start: 0, end: 0 };
  let video: typeof track | null = null;
  const list: Sample[] = [];
  let firstHeader = new Uint8Array();
  let complete = true;
  let cut = false;
  const times: number[] = [];
  const shown: number[] = [];
  let p = 0;
  while (p < blob.size) {
    if (p < at || p + 64 > at + buf.length) {
      buf = await bytes(blob, p, p + READ_STEP);
      at = p;
    }
    const q = p - at;
    const id = vint(buf, q, true);
    const size = id && vint(buf, q + id.len, false);
    if (!id || !size) {
      // The end of a cut file can fall inside the header of a part, and then that part is not there at all.
      if (cut && blob.size - p < 12) p = blob.size;
      break;
    }
    const start = q + id.len + size.len;
    if (!size.unknown && at + start + size.value > blob.size) {
      cut = true;
      if (!OPENED.has(id.value)) {
        p = blob.size; // only a piece of it is there: a picture that cannot be shown, or its time cut in half
        break;
      }
    }
    let v = 0;
    if (size.value <= 8) for (let i = 0; i < size.value; i++) v = v * 256 + buf[start + i];
    if (id.value === TIMESTAMP_SCALE) scale = v;
    else if (id.value === CLUSTER_TIME) cluster = v;
    else if (id.value === TRACK_ENTRY) {
      track = { number: 0, isVideo: false, vp8: false, encoded: false, start: at + start, end: at + start + size.value };
    } else if (id.value === TRACK_NUMBER || id.value === TRACK_TYPE) {
      // Either field can come first within a TrackEntry.
      if (id.value === TRACK_NUMBER) track.number = v;
      else track.isVideo = v === 1;
      if (track.isVideo && track.number) {
        if (video && video !== track) collect = false;
        video ??= track;
      }
    } else if (id.value === CODEC_ID) track.vp8 = v === VP8;
    else if (id.value === CONTENT_ENCODINGS) track.encoded = true;
    else if (id.value === SIMPLE_BLOCK || id.value === BLOCK) {
      const owner = vint(buf, start, false);
      if (owner && owner.value === video?.number) {
        const q = start + owner.len;
        const time = cluster + (((buf[q] << 24) | (buf[q + 1] << 16)) >> 16);
        times.push(time);
        // Block groups can carry a second (alpha) plane or a new codec state. Do not lose either.
        if (id.value !== SIMPLE_BLOCK || (buf[q + 2] & 0x0e) || list.length >= MAX_SAMPLES) collect = false;
        const offset = at + q + 3;
        if (collect) {
          const length = at + start + size.value - offset;
          if (!list.length && length >= 5) firstHeader = buf.slice(q + 3, q + 8);
          list.push({ offset, size: length, key: !!(buf[q + 2] & 0x80), pts: time });
        }
        if (buf[q + 2] & 0x06) complete = false; // several frames in one block, with one time
        // VP8 can hold reference pictures that are never shown.
        if (!video.vp8 || video.encoded || buf[q + 3] & 0x10) shown.push(time);
      }
    }
    if (OPENED.has(id.value)) p = at + start;
    else if (size.unknown) break;
    else p = at + start + size.value;
  }
  if (p < blob.size) complete = false;
  times.sort((a, b) => a - b); // stored in decoding order
  const entries = times.slice(1).map((t, i) => ({ count: 1, delta: t - times[i] })).filter((e) => e.delta > 0);
  const frames = complete && shown.length && scale > 0
    ? { at: Float64Array.from(shown, (t) => (t * scale) / 1e9).sort(), from: 0, to: shown.length }
    : null;
  let samples: Samples | undefined;
  if (collect && frames && !cut && video && !video.encoded && video.end - video.start <= 1 << 20 && list.length === shown.length) {
    const trackBytes = await bytes(blob, video.start, video.end);
    samples = webmSamples(trackBytes, list, firstHeader);
  }
  if (!entries.length || !(scale > 0)) return { maxFps: 0, frames, cut, samples };
  const second = 1e9 / scale;
  const { typical, fastest } = pace(entries, second);
  // Times are usually rounded to 1 ms, so a constant rate can look that much faster than it is.
  return { maxFps: second / (Math.min(typical, fastest) + second / 1000), frames, cut, samples };
}

export async function detectFrameRate(blob: Blob, collect = false, preferredTrack?: number | string): Promise<FrameRate | null> {
  try {
    const head = await bytes(blob, 0, 16);
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const rate = webmRate(await bytes(blob, 0, 4 << 20));
      const { maxFps, frames, cut, samples } = await webmFrames(blob, collect);
      if (rate) return { ...rate, maxFps: Math.max(rate.fps, maxFps), frames, cut, ...(samples && { samples }) };
      // A recording made in a browser gives no rate, only the time of each frame.
      const length = frames ? frames.at[frames.to - 1] - frames.at[0] : 0;
      return length > 0 ? { fps: (frames!.to - 1) / length, maxFps: Infinity, frames, container: 'webm', cut, ...(samples && { samples }) } : null;
    }
    if (fourcc(head, 4) !== 'ftyp' && fourcc(head, 4) !== 'moov' && fourcc(head, 4) !== 'wide' && fourcc(head, 4) !== 'mdat') return null;
    // Walk the top level boxes by reading only their headers. An ordinary MP4 returns its rate as
    // soon as moov is read, without looking past it, so trailing junk cannot spoil the result.
    // A fragmented MP4 (mvex in moov) keeps walking to record the moof boxes, wherever they sit.
    let fragmented: Uint8Array | null = null;
    const moofRanges: { base: number; start: number; end: number }[] = [];
    for await (const box of mp4TopBoxes(blob)) {
      if (box.tooSmall || box.outside) {
        // A broken box after a fragmented moov means the fragment list cannot be trusted.
        if (fragmented) return null;
        break;
      }
      if (box.type === 'moov') {
        if (box.size > MAX_MOOV) return null;
        const moov = await bytes(blob, box.start + box.head, box.start + box.size);
        const top = { type: 'moov', start: 0, end: moov.length };
        if (!child(moov, top, 'mvex')) return mp4Rate(moov, collect, preferredTrack);
        fragmented = moov;
      } else if (box.type === 'moof') {
        moofRanges.push({ base: box.start, start: box.start + box.head, end: box.start + box.size });
        // Counted while walking, before any fragment is read: past the budget the old behaviour
        // stays (no rate, even sampling and the warning) instead of minutes of small reads.
        if (moofRanges.length > MAX_MOOF_BOXES) return null;
      }
    }
    if (!fragmented) return null;
    // mvex marks a fragmented file but no moof box follows: the frames of the fragments are not
    // there, so there is nothing to read. Keep the old behaviour of no rate and a warning.
    if (moofRanges.length === 0) return null;
    return mp4FragmentedRate(blob, fragmented, moofRanges, collect, preferredTrack);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- cut short check

/** What a file's own metadata proves about its end, for the page's wording. */
export type CutShort = 'cut' | 'short' | 'maybe' | 'whole' | null;

/** Codecs of old QuickTime sound whose sample tables count uncompressed samples, unless the description says otherwise. */
const OLD_QUICKTIME_SOUND = new Set(['MAC3', 'MAC6', 'ima4', 'agsm', 'QDMC', 'QDM2', 'Qclp']);

/**
 * True when a sound description's table sizes are sizes in bytes. Old compressed QuickTime sound counts one
 * "byte" for every uncompressed sample instead, far more than the file holds, unless compression ID -2 says
 * that the tables were redefined to whole compressed frames.
 */
function soundSizesAreBytes(moov: Uint8Array, entry: Box, uniform: number): boolean {
  if (entry.end - entry.start < 28) return false;
  if (u16(moov, entry.start + 20) === 0xfffe) return true;
  const oneByte = u16(moov, entry.start + 16) === 1 && (u16(moov, entry.start + 18) === 8 || entry.type === 'ulaw' || entry.type === 'alaw');
  return !(uniform === 1 && !oneByte) && !OLD_QUICKTIME_SOUND.has(entry.type) && !entry.type.startsWith('ms');
}

/**
 * True when every sample description this track uses keeps its samples in this file, with sizes in bytes. A
 * reference into another file, one that cannot be resolved, or sizes in another unit prove neither a cut nor
 * a whole file. A track without any dref box counts as local.
 */
function readableHere(moov: Uint8Array, minf: Box, stbl: Box, stsc: Box, sound: boolean, uniform: number): boolean {
  const dinf = child(moov, minf, 'dinf');
  const dref = dinf && child(moov, dinf, 'dref');
  const stsd = child(moov, stbl, 'stsd');
  if (!stsd || stsd.end - stsd.start < 8 || (dref && dref.end - dref.start < 8)) return false;
  const refs = dref ? boxes(moov, dref.start + 8, dref.end) : [];
  const descriptions = boxes(moov, stsd.start + 8, stsd.end);
  const used = new Set<number>();
  const scCount = u32(moov, stsc.start + 4);
  for (let i = 0; i < scCount && stsc.start + 20 + i * 12 <= stsc.end; i++) used.add(u32(moov, stsc.start + 16 + i * 12));
  for (const index of used) {
    const entry = descriptions[index - 1];
    if (!entry || entry.end - entry.start < 8) return false;
    if (dref) {
      const ref = refs[u16(moov, entry.start + 6) - 1];
      // The self-reference flag names data inside this file. QuickTime writers set it on an alis entry, not only on url.
      if (!ref || ref.end - ref.start < 4 || !(u32(moov, ref.start) & 1)) return false;
    }
    if (sound && !soundSizesAreBytes(moov, entry, uniform)) return false;
  }
  return true;
}

/**
 * The largest file byte the sample tables reference, over every track whose tables were read and whose data
 * references are self-contained, or null when no track could be read. `unknown` marks a video or audio track
 * that could not be verified (unreadable tables, sizes that are not bytes, or data that is not known to be in
 * this file): it can prove neither a cut nor a whole file. A fragmented file keeps its samples in the fragments, and a damaged table is not guessed at.
 */
function sampleMediaEnd(moov: Uint8Array): { end: number; unknown: boolean } | null {
  const top = { type: 'moov', start: 0, end: moov.length };
  let maxEnd = 0;
  let any = false;
  let unknown = false;
  let total = 0;
  for (const trak of boxes(moov, top.start, top.end).filter((x) => x.type === 'trak')) {
    const mdia = child(moov, trak, 'mdia');
    const hdlr = mdia && child(moov, mdia, 'hdlr');
    const kind = hdlr && hdlr.end - hdlr.start >= 12 ? fourcc(moov, hdlr.start + 8) : '';
    const av = kind === 'vide' || kind === 'soun';
    const minf = mdia && child(moov, mdia, 'minf');
    const stbl = minf && child(moov, minf, 'stbl');
    // A video or audio track without readable tables cannot be verified; a track of another kind changes nothing.
    if (!stbl) {
      if (av) unknown = true;
      continue;
    }
    const stco = child(moov, stbl, 'stco');
    const co64 = child(moov, stbl, 'co64');
    const stsc = child(moov, stbl, 'stsc');
    const stsz = child(moov, stbl, 'stsz');
    const stz2 = stsz ? undefined : child(moov, stbl, 'stz2');
    if ((!stco && !co64) || !stsc || (!stsz && !stz2)) {
      if (av) unknown = true;
      continue;
    }
    const wide = !stco;
    const offsets = (wide ? co64 : stco)!;
    const chunkCount = u32(moov, offsets.start + 4);
    let sampleCount: number;
    if (stsz) sampleCount = u32(moov, stsz.start + 8);
    else {
      if (stz2!.end - stz2!.start < 12) return null;
      sampleCount = u32(moov, stz2!.start + 8);
    }
    if (!chunkCount && !sampleCount) continue; // an empty track
    const uniform = stsz ? u32(moov, stsz.start + 4) : 0;
    if (!chunkCount || !sampleCount || !readableHere(moov, minf!, stbl, stsc, kind === 'soun', uniform)) {
      if (av) unknown = true;
      continue;
    }
    total += sampleCount;
    if (total > 4_000_000) return null; // too many to sum here; the box walk still runs
    const entrySize = wide ? 8 : 4;
    if (offsets.start + 8 + chunkCount * entrySize > offsets.end) return null;
    // Cumulative sample sizes, so a chunk's bytes are one subtraction.
    const cum = new Float64Array(sampleCount + 1);
    if (uniform) {
      for (let i = 1; i <= sampleCount; i++) cum[i] = i * uniform;
    } else if (stsz) {
      if (stsz.start + 12 + sampleCount * 4 > stsz.end) return null;
      for (let i = 0; i < sampleCount; i++) cum[i + 1] = cum[i] + u32(moov, stsz.start + 12 + i * 4);
    } else {
      // stz2 holds the same sizes compactly, at 4, 8 or 16 bits each.
      const field = moov[stz2!.start + 7];
      if (field !== 4 && field !== 8 && field !== 16) return null;
      if (stz2!.start + 12 + Math.ceil((sampleCount * field) / 8) > stz2!.end) return null;
      for (let i = 0; i < sampleCount; i++) {
        const at = stz2!.start + 12 + ((i * field) >> 3);
        const size = field === 16 ? u16(moov, at) : field === 8 ? moov[at] : (moov[at] >> (i % 2 ? 0 : 4)) & 0xf;
        cum[i + 1] = cum[i] + size;
      }
    }
    const scCount = u32(moov, stsc.start + 4);
    if (!scCount || stsc.start + 8 + scCount * 12 > stsc.end) return null;
    let sc = 0;
    let sample = 0;
    for (let c = 1; c <= chunkCount; c++) {
      while (sc + 1 < scCount && u32(moov, stsc.start + 8 + (sc + 1) * 12) <= c) sc++;
      const perChunk = u32(moov, stsc.start + 8 + sc * 12 + 4);
      if (!perChunk) return null;
      const at = wide ? u64(moov, offsets.start + 8 + (c - 1) * 8) : u32(moov, offsets.start + 8 + (c - 1) * 4);
      const next = Math.min(sample + perChunk, sampleCount);
      const size = cum[next] - cum[sample];
      sample = next;
      // A zero-byte sample references no data, so its chunk offset proves nothing.
      if (!size) continue;
      const end = at + size;
      if (end > maxEnd) maxEnd = end;
      any = true;
    }
    if (sample < sampleCount) return null; // the tables disagree about how many samples there are
  }
  return any ? { end: maxEnd, unknown } : null;
}

/**
 * What an MP4 or MOV file proves about its own end, independent of the frame rate, so fragmented files and
 * files whose rate cannot be read are checked too. 'cut' when verified sample tables reference media bytes past
 * the end of the file, or a top level sidx box lists segments reaching past it; 'whole' when they show every
 * referenced byte inside it and no track was left unverified, so data a camera appended behind the video counts
 * for nothing whatever it looks like; 'maybe' when no sample table could be read but a box declares bytes past
 * the end, apart from trailing free space or an ID3v1 tag; null when the file is not a video container or
 * nothing declares missing bytes. A recording stopped at a clean box border is not provably cut and is never
 * called it. 'short' when any part of a WebM or Matroska file declares more bytes than the file has, whether
 * pictures, sound or only an index is missing.
 */
export async function cutShort(blob: Blob): Promise<CutShort> {
  try {
    const head = await bytes(blob, 0, 16);
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return (await webmFrames(blob)).cut ? 'short' : null;
    if (fourcc(head, 4) !== 'ftyp' && fourcc(head, 4) !== 'moov' && fourcc(head, 4) !== 'wide' && fourcc(head, 4) !== 'mdat') return null;
    let overflow = false;
    for await (const box of mp4TopBoxes(blob)) {
      if (box.tooSmall) break;
      if (box.outside) {
        // Only free space and an ID3v1 tail are known harmless without knowing what followed them. Every
        // other truncated box can be container structure or media metadata, so it keeps the uncertain answer.
        const id3v1 = box.header[0] === 0x54 && box.header[1] === 0x41 && box.header[2] === 0x47; // TAG
        overflow = box.type !== 'free' && box.type !== 'skip' && !id3v1;
        break;
      }
      if (box.type === 'moov') {
        if (box.size > MAX_MOOV) break;
        const moov = await bytes(blob, box.start + box.head, box.start + box.size);
        // A movie-extends box marks a fragmented file: its sample tables describe only the initial samples.
        if (!child(moov, { type: 'moov', start: 0, end: moov.length }, 'mvex')) {
          const res = sampleMediaEnd(moov);
          if (res) {
            // Only verified self-contained tables prove a cut; an unverified track forbids 'whole', and the
            // box walk below still answers 'maybe' when a box other than free space or an ID3v1 tag
            // declares bytes past the end.
            if (res.end > blob.size) return 'cut';
            if (!res.unknown) return 'whole';
          }
        }
      } else if (box.type === 'sidx' && box.size - box.head <= MAX_SIDX) {
        // A sidx box lists the segments after it with their sizes. When first_offset plus those sizes,
        // counted from the end of the box, reach past the end of the file, the file itself proves bytes
        // missing. Read strictly: anything odd in the box means no statement from it.
        const sidx = await bytes(blob, box.start + box.head, box.start + box.size);
        const reach = sidxReach(sidx, 0, sidx.length);
        if (reach !== null && box.start + box.size + reach > blob.size) return 'cut';
      }
    }
    return overflow ? 'maybe' : null;
  } catch {
    return null;
  }
}
