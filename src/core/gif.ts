// GIF decoding with frame disposal. omggif (MIT) reads the blocks; the pictures are decoded here, so that damaged
// data is noticed. Works in Node and the browser.
import omggif from 'omggif';

export interface GifFrames {
  width: number;
  height: number;
  /** Composited RGBA frames (straight alpha already flattened onto `background`). */
  frames: Uint8Array[];
  /** Display duration of each frame in seconds, after browser style clamping. */
  delays: number[];
  /** Loop count: null means play once, 0 means loop forever, n means n extra loops. */
  loopCount: number | null;
  /** True when at least one delay of 0 or 0.01 s was raised to 0.1 s. */
  delayClamped: boolean;
  /** True when any shown pixel was transparent (and so took the background colour). */
  transparent: boolean;
  /**
   * True when the block structure stops before the GIF trailer (0x3B): the file was probably cut short, possibly
   * at a frame boundary, so frames may be missing. Bytes after the trailer are ignored, as GIF readers do.
   */
  truncated: boolean;
  /** Frames whose picture data stops before the frame is full; the pixels that are missing were left as they were. */
  damagedFrames: number;
}

/** What one decoding pass learns from the pictures themselves. */
export interface GifDecodeState {
  /** True when any shown pixel was transparent (and so took the background colour). */
  transparent: boolean;
  /** Frames whose picture data stopped before the frame was full. */
  damagedFrames: number;
}

/** Pixels of one GIF logical screen or composited picture, a little above the 33,177,600 of a 7680 x 4320 frame. */
const MAX_GIF_PIXELS = 33_554_432;
const MAX_GIF_PIXELS_TEXT = '33,554,432';

/**
 * The pixels of all frames together (512 MB) that a picture may have which grows for its first frame. A few bytes can
 * ask for any size. Browsers refuse the largest ones as well.
 */
const MAX_GROWN_PIXELS = 1 << 27;

/**
 * Decoded RGBA bytes of every picture in a GIF below which screening keeps the pictures instead of replaying the
 * compressed data. This is a fixed memory budget for the pictures themselves, not for the compressed input or analyzer.
 */
export const GIF_FRAME_CACHE_BYTES = 256 * 1024 * 1024;

/** Scratch tables and frame-sized buffers used while decoding one GIF pass. */
export interface GifDecodeWorkspace {
  canvas: Uint8Array;
  scratch: {
    prefix: Uint16Array;
    suffix: Uint8Array;
    stack: Uint8Array;
  };
  reused: Uint8Array | null;
  saved: Uint8Array | null;
}

/**
 * Reads a GIF's structure once and decodes its pictures one at a time. `frames()` can be started again for another
 * loop; each pass starts from an empty picture, just as the first decoded pass did. The decoder does not retain the
 * composited RGBA pictures. It still holds the compressed bytes and block metadata while they are replayed.
 */
export class GifDecoder {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  /** Bytes of all composited RGBA pictures together, before any cache decision. */
  readonly decodedPictureBytes: number;
  /** Display duration of each frame in seconds, after browser style clamping. */
  readonly delays: number[];
  /** Loop count: null means play once, 0 means loop forever, n means n extra loops. */
  readonly loopCount: number | null;
  /** True when at least one delay of 0 or 0.01 s was raised to 0.1 s. */
  readonly delayClamped: boolean;
  /** True when the block structure stops before the GIF trailer. */
  readonly truncated: boolean;
  /** True when every image and extension block is complete and only the trailer byte is absent. */
  readonly missingOnlyTrailer: boolean;
  private readonly data: Uint8Array;
  private readonly reader: omggif.GifReader;
  private readonly blocks: GifBlocks;
  private readonly background: [number, number, number];
  private readonly needsRestore: boolean;

  constructor(
    bytes: Uint8Array,
    opts: { background?: [number, number, number]; clampDelays?: boolean } = {},
  ) {
    this.background = opts.background ?? [255, 255, 255];
    const clamp = opts.clampDelays ?? true;
    const gifSignature = bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;
    const logicalWidth = gifSignature && bytes.length >= 10 ? bytes[6] | (bytes[7] << 8) : 0;
    const logicalHeight = gifSignature && bytes.length >= 10 ? bytes[8] | (bytes[9] << 8) : 0;
    if (logicalWidth * logicalHeight > MAX_GIF_PIXELS) {
      throw new Error(`the GIF logical screen is ${logicalWidth} x ${logicalHeight} pixels, above the ${MAX_GIF_PIXELS_TEXT} pixel limit`);
    }
    this.blocks = readBlocks(bytes);
    if (!this.blocks.trailer && this.blocks.completeEnd === 0) {
      throw new Error('the GIF is cut short in its header or colour table');
    }
    // omggif throws on plain text blocks. Browsers do not show them, so they are cut out first.
    const wholeBlocks = bytes.subarray(0, this.blocks.completeEnd);
    const withoutText = withoutRanges(wholeBlocks, this.blocks.plainText);
    this.data = this.blocks.trailer ? withoutText : withTrailer(withoutText);
    this.reader = new omggif.GifReader(this.data as unknown as ConstructorParameters<typeof omggif.GifReader>[0]);
    const n = this.reader.numFrames();
    if (n === 0) {
      throw new Error(this.blocks.trailer ? 'the GIF has no image frames' : 'the GIF is cut short before its first complete image');
    }
    this.frameCount = n;
    // Browsers make the picture as large as its first frame needs, whatever size the file states.
    const first = n > 0 ? this.reader.frameInfo(0) : { x: 0, y: 0, width: 0, height: 0 };
    this.width = Math.max(this.reader.width, first.x + first.width);
    this.height = Math.max(this.reader.height, first.y + first.height);
    if (this.width * this.height > MAX_GIF_PIXELS) {
      throw new Error(`the GIF picture is ${this.width} x ${this.height} pixels, above the ${MAX_GIF_PIXELS_TEXT} pixel limit`);
    }
    const grown = this.width * this.height > this.reader.width * this.reader.height;
    if (grown && this.width * this.height * n > MAX_GROWN_PIXELS) {
      throw new Error(`the first frame of this GIF needs ${this.width} x ${this.height} pixels, but the file states ${this.reader.width} x ${this.reader.height}. That is too much for ${n} frames`);
    }
    this.decodedPictureBytes = this.width * this.height * 4 * n;
    this.truncated = !this.blocks.trailer;
    this.missingOnlyTrailer = this.truncated && this.blocks.completeEnd === bytes.length;
    this.loopCount = this.blocks.loopCount;
    this.delays = [];
    let delayClamped = false;
    let needsRestore = false;
    for (let i = 0; i < n; i++) {
      const info = this.reader.frameInfo(i);
      const disposal = this.blocks.control[i] ? info.disposal : 0;
      if (disposal === 3 || disposal === 4) needsRestore = true;
      let cs = this.blocks.control[i] ? info.delay : 0;
      if (cs <= 1 && (clamp || cs === 0)) {
        if (clamp) delayClamped = true;
        cs = 10;
      }
      this.delays.push(cs / 100);
    }
    this.delayClamped = delayClamped;
    this.needsRestore = needsRestore;
  }

  /** Allocates the buffers for one pass. A workspace may be reused only by passes that do not overlap. */
  makeWorkspace(reuse: boolean): GifDecodeWorkspace {
    const bytes = this.width * this.height * 4;
    return {
      canvas: new Uint8Array(bytes),
      scratch: {
        prefix: new Uint16Array(4096),
        suffix: new Uint8Array(4096),
        stack: new Uint8Array(4097),
      },
      reused: reuse ? new Uint8Array(bytes) : null,
      saved: this.needsRestore ? new Uint8Array(bytes) : null,
    };
  }

  /**
   * Decodes one full pass through the pictures. The returned frames are flattened onto the background. They are
   * independent copies unless `reuse` is true; then the same buffer is rewritten for the next picture and the caller
   * must not keep it. `state` is restarted for this pass and filled in as the pictures are decoded.
   */
  *frames(
    state: GifDecodeState = { transparent: false, damagedFrames: 0 },
    opts: { reuse?: boolean; workspace?: GifDecodeWorkspace } = {},
  ): Generator<Uint8Array, void, undefined> {
    state.transparent = false;
    state.damagedFrames = 0;
    const [bg0, bg1, bg2] = this.background;
    const width = this.width;
    const height = this.height;
    // Without a caller supplied workspace every buffer is local to this generator invocation, so overlapping passes
    // never share decode state. A workspace is only shared by callers that already know the passes do not overlap.
    const canvas = opts.workspace?.canvas ?? new Uint8Array(width * height * 4);
    canvas.fill(0); // transparent black at the start of every pass
    // whole pixels at a time; canvas and output both start at the beginning of a buffer of their own
    const pixels = new Uint32Array(canvas.buffer);
    const backdrop = new Uint32Array(new Uint8Array([Math.round(bg0), Math.round(bg1), Math.round(bg2), 255]).buffer)[0];
    const scratch = opts.workspace?.scratch ?? {
      prefix: new Uint16Array(4096),
      suffix: new Uint8Array(4096),
      stack: new Uint8Array(4097),
    };
    const reused = opts.reuse ? (opts.workspace?.reused ?? new Uint8Array(width * height * 4)) : null;
    // At most one disposal copy exists in a pass. Copying into it avoids a new allocation for every restored picture.
    const saved = this.needsRestore ? (opts.workspace?.saved ?? new Uint8Array(width * height * 4)) : null;
    for (let i = 0; i < this.frameCount; i++) {
      const info = this.reader.frameInfo(i);
      if (!this.blocks.control[i]) {
        // omggif repeats the previous image's control block here; it holds for one image only
        info.delay = info.disposal = 0;
        info.transparent_index = null;
      }
      // 4 is not in the standard; browsers treat it as 3
      const restore = info.disposal === 3 || info.disposal === 4;
      if (restore) saved!.set(canvas);
      if (!drawImage(this.data, info, canvas, width, height, scratch)) state.damagedFrames++;
      // flatten onto the background
      const out = reused ?? new Uint8Array(width * height * 4);
      const shown = new Uint32Array(out.buffer);
      let clear = 0;
      for (let p = 0; p < pixels.length; p++) {
        // drawn pixels are opaque, and the others are all zero
        const pixel = pixels[p];
        if (pixel === 0) clear = 1;
        shown[p] = pixel === 0 ? backdrop : pixel;
      }
      if (clear) state.transparent = true;
      yield out;
      if (info.disposal === 2) {
        for (let y = info.y; y < info.y + info.height && y < height; y++) {
          for (let x = info.x; x < info.x + info.width && x < width; x++) {
            const p = (y * width + x) * 4;
            canvas[p] = canvas[p + 1] = canvas[p + 2] = canvas[p + 3] = 0;
          }
        }
      } else if (restore) {
        canvas.set(saved!);
      }
    }
  }
}

/** How a GIF is played: cached decoded pictures, or repeated decoding from the compressed input. */
export type GifPlaybackMode = 'cache' | 'replay';

/**
 * Plays a GIF either from decoded pictures kept in memory or by decoding each pass again. Production chooses the
 * mode once, from `GIF_FRAME_CACHE_BYTES`; tests can pass a mode explicitly to compare the two paths on one file.
 */
export class GifPlayback {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly decodedPictureBytes: number;
  readonly delays: number[];
  readonly loopCount: number | null;
  readonly delayClamped: boolean;
  readonly truncated: boolean;
  readonly usesCache: boolean;
  /** What the one materializing decode learned, present only in cache mode. */
  readonly cacheState: GifDecodeState | null;
  private readonly decoder: GifDecoder | null;
  private readonly cachedFrames: Uint8Array[] | null;
  private replayWorkspace: GifDecodeWorkspace | null = null;
  private replayWorkspaceBusy = false;

  constructor(decoder: GifDecoder, mode?: GifPlaybackMode) {
    this.width = decoder.width;
    this.height = decoder.height;
    this.frameCount = decoder.frameCount;
    this.decodedPictureBytes = decoder.decodedPictureBytes;
    this.delays = decoder.delays;
    this.loopCount = decoder.loopCount;
    this.delayClamped = decoder.delayClamped;
    this.truncated = decoder.truncated;
    this.usesCache = (mode ?? (decoder.decodedPictureBytes <= GIF_FRAME_CACHE_BYTES ? 'cache' : 'replay')) === 'cache';
    if (!this.usesCache) {
      this.decoder = decoder;
      this.cacheState = null;
      this.cachedFrames = null;
      return;
    }
    const state: GifDecodeState = { transparent: false, damagedFrames: 0 };
    const frames: Uint8Array[] = [];
    for (const frame of decoder.frames(state)) frames.push(frame);
    // Cache mode must not retain the compressed input or reader through the decoder: that would make small GIFs
    // use more memory than materializing them did before.
    this.decoder = null;
    this.cacheState = state;
    this.cachedFrames = frames;
  }

  /**
   * Yields one pass. Cache mode yields the stored pictures; replay mode decodes the compressed input again.
   * The state is restarted for every pass in both modes.
   */
  *frames(
    state: GifDecodeState = { transparent: false, damagedFrames: 0 },
    opts: { reuse?: boolean } = {},
  ): Generator<Uint8Array, void, undefined> {
    if (this.cachedFrames) {
      state.transparent = this.cacheState!.transparent;
      state.damagedFrames = this.cacheState!.damagedFrames;
      yield* this.cachedFrames;
    } else if (!opts.reuse || this.replayWorkspaceBusy) {
      // Independent output pictures, and any pass overlapping one already underway, always get their own buffers.
      yield* this.decoder!.frames(state, opts);
    } else {
      // Screening passes are sequential, so they can share one workspace. The busy bit makes an overlapping pass
      // allocate its own instead of corrupting the pass already underway.
      this.replayWorkspaceBusy = true;
      try {
        this.replayWorkspace ??= this.decoder!.makeWorkspace(true);
        yield* this.decoder!.frames(state, { ...opts, workspace: this.replayWorkspace });
      } finally {
        this.replayWorkspaceBusy = false;
      }
    }
  }
}

/**
 * Decodes every frame of a GIF. Transparent pixels are composited onto `background` (sRGB, default white, the
 * usual page colour). Frame delays of 0 or 1 hundredth of a second are played at 100 ms by common browsers, so they
 * are raised to 0.1 s; pass `clampDelays: false` to keep the encoded values (0 becomes 0.1 s regardless).
 *
 * This materialises every frame for library callers that ask for them. Node screening uses `GifPlayback`: small
 * enough pictures are kept in a fixed-size cache, and larger ones are decoded again for each pass.
 */
export function decodeGif(
  bytes: Uint8Array,
  opts: { background?: [number, number, number]; clampDelays?: boolean } = {},
): GifFrames {
  const decoder = new GifDecoder(bytes, opts);
  const state: GifDecodeState = { transparent: false, damagedFrames: 0 };
  const frames: Uint8Array[] = [];
  for (const frame of decoder.frames(state)) frames.push(frame);
  return {
    width: decoder.width,
    height: decoder.height,
    frames,
    delays: decoder.delays,
    loopCount: decoder.loopCount,
    delayClamped: decoder.delayClamped,
    transparent: state.transparent,
    truncated: decoder.truncated,
    damagedFrames: state.damagedFrames,
  };
}

/** The warning for a number of damaged GIF frames. */
export function damagedGifCountMessage(damagedFrames: number, frameCount: number): string {
  return `The picture data of ${damagedFrames} of ${frameCount} frames stops early, so the file is damaged and those frames were only partly screened.`;
}

/** The warning for a GIF with damaged frames, in the command line and on the web page. */
export function damagedGifMessage(gif: GifFrames): string {
  return damagedGifCountMessage(gif.damagedFrames, gif.frames.length);
}

/** First row and row step of the four passes of an interlaced image. */
const PASSES = [[0, 8], [4, 8], [2, 4], [1, 2]] as const;

/**
 * Decodes one image (LZW) onto the RGBA canvas. Pixels outside the canvas and transparent ones are not drawn.
 * An index that is not in the colour table is black, as in browsers.
 * Returns false when the data ends before the image is full.
 */
function drawImage(
  b: Uint8Array,
  f: omggif.Frame,
  canvas: Uint8Array,
  width: number,
  height: number,
  scratch?: { prefix: Uint16Array; suffix: Uint8Array; stack: Uint8Array },
): boolean {
  const total = f.width * f.height;
  const palette = f.palette_offset;
  let col = 0;
  let pass = 0;
  let row = 0;
  let done = 0;
  const put = (index: number): void => {
    const x = f.x + col;
    const y = f.y + row;
    if (index !== f.transparent_index && x < width && y < height) {
      const p = (y * width + x) * 4;
      const known = palette !== null && index < f.palette_size!;
      const c = known ? palette + index * 3 : 0;
      canvas[p] = known ? b[c] : 0;
      canvas[p + 1] = known ? b[c + 1] : 0;
      canvas[p + 2] = known ? b[c + 2] : 0;
      canvas[p + 3] = 255;
    }
    done++;
    if (++col < f.width) return;
    col = 0;
    row += f.interlaced ? PASSES[pass][1] : 1;
    while (f.interlaced && row >= f.height && pass < 3) row = PASSES[++pass][0];
  };

  let p = f.data_offset;
  const minBits = b[p++];
  if (minBits > 11) return total === 0;
  const clear = 1 << minBits;
  const prefix = scratch?.prefix ?? new Uint16Array(4096);
  const suffix = scratch?.suffix ?? new Uint8Array(4096);
  const stack = scratch?.stack ?? new Uint8Array(4097);
  let next = clear + 2;
  let size = minBits + 1;
  let prev = -1;
  let first = 0;
  let bits = 0;
  let nBits = 0;
  let left = b[p++]; // bytes left in the sub-block
  while (done < total) {
    while (nBits < size) {
      if (left === 0) return false;
      bits |= b[p++] << nBits;
      nBits += 8;
      if (--left === 0) left = b[p++];
    }
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    nBits -= size;
    if (code === clear) {
      next = clear + 2;
      size = minBits + 1;
      prev = -1;
      continue;
    }
    // the end code, or a code that cannot occur here
    if (code === clear + 1 || code > next || (prev < 0 && code > clear) || (code === next && next === 4096)) return false;
    let top = 0;
    let c = code;
    if (code === next) {
      stack[top++] = first;
      c = prev;
    }
    while (c > clear) {
      stack[top++] = suffix[c];
      c = prefix[c];
    }
    first = c;
    stack[top++] = c;
    while (top > 0 && done < total) put(stack[--top]);
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next++] = first;
      if (next === 1 << size && size < 12) size++;
    }
    prev = code;
  }
  return true;
}

/**
 * The number of full loops analysed for a GIF. A looping GIF is played for at least `minLoops` full loops and at
 * least `minSeconds`, so the last to first frame wrap is included. A GIF that plays once is played once.
 */
export function gifPlaybackLoops(frameCount: number, total: number, loopCount: number | null, minSeconds = 6, minLoops = 2): number {
  return loopCount === null || frameCount < 2
    ? 1
    : loopCount === 0
      ? Math.max(minLoops, Math.ceil(minSeconds / Math.max(total, 1e-3)))
      : Math.min(loopCount + 1, Math.max(minLoops, Math.ceil(minSeconds / Math.max(total, 1e-3))));
}

/**
 * Timestamps for analysing a GIF while looping (Understanding 2.3.1). A looping GIF is played for at least
 * `minLoops` full loops and at least `minSeconds`, so the last to first frame wrap is included. A GIF that plays
 * once is played once.
 */
export function loopGifFrames(
  gif: GifFrames,
  minSeconds = 6,
  minLoops = 2,
): { frame: number; t: number }[] {
  const total = gif.delays.reduce((a, b) => a + b, 0);
  const loops = gifPlaybackLoops(gif.frames.length, total, gif.loopCount, minSeconds, minLoops);
  const out: { frame: number; t: number }[] = [];
  let t = 0;
  for (let l = 0; l < loops; l++) {
    for (let i = 0; i < gif.frames.length; i++) {
      out.push({ frame: i, t });
      t += gif.delays[i];
    }
  }
  // a final sample at the end of the last frame, so the last frame's display time is counted
  if (gif.frames.length > 1) out.push({ frame: gif.frames.length - 1, t: t - 1e-3 });
  return out;
}

/** What omggif does not tell, read from the block structure. */
interface GifBlocks {
  /** Whether the blocks reach the trailer. Anything after the trailer is not looked at. */
  trailer: boolean;
  /** Loop count: null when no loop marker was found, 0 for ever, n for n extra loops. */
  loopCount: number | null;
  /** Per image: whether a graphic control block (delay, transparency, disposal) belongs to it. */
  control: boolean[];
  /** Start and end (exclusive) of every plain text block. */
  plainText: [number, number][];
  /** End of the last whole block that the bytes hold. */
  completeEnd: number;
}

/** A copy of the bytes without the given ranges, which are in order and do not overlap. */
function withoutRanges(b: Uint8Array, ranges: [number, number][]): Uint8Array {
  if (ranges.length === 0) return b;
  const out = new Uint8Array(b.length);
  let from = 0;
  let to = 0;
  for (const [start, end] of ranges) {
    out.set(b.subarray(from, start), to);
    to += start - from;
    from = end;
  }
  out.set(b.subarray(from), to);
  return out.subarray(0, to + b.length - from);
}

function withTrailer(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length + 1);
  out.set(b);
  out[b.length] = 0x3b;
  return out;
}

/** Walks the GIF block structure (header, colour tables, extensions, images). */
function readBlocks(b: Uint8Array): GifBlocks {
  const out: GifBlocks = { trailer: false, loopCount: null, control: [], plainText: [], completeEnd: 0 };
  let control = false;
  if (b.length < 13) return out;
  let p = 13;
  if (b[10] & 0x80) {
    const tableBytes = 3 * (1 << ((b[10] & 0x07) + 1));
    if (p + tableBytes > b.length) return out;
    p += tableBytes;
  }
  out.completeEnd = p;
  const subBlocks = (at: number, each?: (start: number, length: number) => void): [number, boolean] => {
    let q = at;
    while (q < b.length) {
      const n = b[q++];
      if (n === 0) return [q, true];
      if (q + n > b.length) return [q, false];
      each?.(q, n);
      q += n;
    }
    return [q, false];
  };
  while (p < b.length) {
    const start = p;
    const id = b[p++];
    if (id === 0x3b) {
      out.trailer = true;
      out.completeEnd = p;
      return out;
    }
    if (id === 0x21) {
      if (p >= b.length) return out;
      const label = b[p++];
      // Browsers read the loop count from both names, in any sub-block whose id is 1 (2 is a buffer size).
      let loops = false;
      const [end, closed] = subBlocks(p, (at, n) => {
        if (label === 0xff && n === 11) loops = /^(NETSCAPE2|ANIMEXTS1)\.0$/.test(String.fromCharCode(...b.subarray(at, at + n)));
        else if (loops && n >= 3 && (b[at] & 7) === 1) out.loopCount = b[at + 1] | (b[at + 2] << 8);
      });
      if (!closed) return out;
      p = end;
      if (label === 0xf9) control = true;
      if (label === 0x01) {
        // By the standard, a control block in front of it belongs to the text. Browsers use it for the next image.
        out.plainText.push([start, end]);
      }
      out.completeEnd = p;
    } else if (id === 0x2c) {
      if (p + 9 > b.length) return out;
      const flags = b[p + 8];
      let q = p + 9;
      if (flags & 0x80) {
        const tableBytes = 3 * (1 << ((flags & 0x07) + 1));
        if (q + tableBytes > b.length) return out;
        q += tableBytes;
      }
      if (q >= b.length) return out;
      q++; // LZW minimum code size
      const [end, closed] = subBlocks(q);
      if (!closed) return out;
      p = end;
      out.control.push(control);
      control = false;
      out.completeEnd = p;
    } else {
      return out;
    }
  }
  return out;
}
