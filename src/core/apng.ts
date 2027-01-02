// Animated PNG decoding with disposal and blending. The PNG and APNG structure is read here, so that damaged
// data is noticed. Works in Node and the browser through DecompressionStream; no Node APIs are used.
import { animationLoopTimestamps, animationPlaybackLoops as sharedAnimationPlaybackLoops } from './animation.ts';
import { MAX_IMAGE_PIXELS } from './image-pixels.ts';

export const MISNAMED_APNG_NOT_CHECKED = 'This is an animated PNG with another name. Rename it to .png and check it again.';

export interface ApngFrames {
  width: number;
  height: number;
  /** Composited RGBA frames (straight alpha already flattened onto `background`). */
  frames: Uint8Array[];
  /** Display duration of each frame in seconds, after browser style clamping. */
  delays: number[];
  /** Number of times the animation plays: 0 means loop forever, n means n times in all. */
  numPlays: number;
  /** True when at least one delay of at most 0.01 s was raised to 0.1 s. */
  delayClamped: boolean;
  /** True when any shown pixel was transparent or partly transparent (and so took the background colour). */
  transparent: boolean;
  /** True when the chunk structure stops before IEND or the declared frames are not all present. */
  truncated: boolean;
  /** Frames whose picture data is damaged. Fully inflated checksum-damaged pictures are screened; unreadable frames use a transparent rectangle. */
  damagedFrames: number;
  /** Leniently accepted structure that is worth telling the person about. */
  notes: string[];
  /** True when the decoded-picture memory limit stopped materialisation before every frame. */
  memoryLimited: boolean;
}

/** What one decoding pass learns from the pictures themselves. */
export interface ApngDecodeState {
  transparent: boolean;
  damagedFrames: number;
}

/**
 * Pixels of the whole canvas above which a few compressed bytes can ask for too much RGBA and scanline memory.
 * This cap bounds one frame's RGBA and scanline memory, independent of the animation's frame count. It is not a
 * cap on a whole decoding pass; retained pictures have their own budget below.
 */
const MAX_CANVAS_PIXELS = MAX_IMAGE_PIXELS;

/**
 * Decoded RGBA bytes of every picture in an APNG below which screening keeps the pictures instead of replaying the
 * compressed data. The same fixed memory budget as GIF uses.
 */
export const APNG_FRAME_CACHE_BYTES = 256 * 1024 * 1024;

/** Scratch and frame-sized buffers used while decoding one APNG pass. */
export interface ApngDecodeWorkspace {
  canvas: Uint8Array;
  reused: Uint8Array | null;
  saved: Uint8Array | null;
}

interface FrameControl {
  width: number;
  height: number;
  x: number;
  y: number;
  delayNum: number;
  delayDen: number;
  disposeOp: number;
  blendOp: number;
}

interface EncodedFrame {
  ctl: FrameControl;
  parts: Uint8Array[];
  dataKind: 'idat' | 'fdat' | null;
  interrupted: boolean;
}

interface PngChunk {
  type: string;
  data: Uint8Array;
  crcOk: boolean;
}

interface Ihdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const u16 = (b: Uint8Array, p: number) => (b[p] << 8) | b[p + 1];
const u32 = (b: Uint8Array, p: number) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function ascii(b: Uint8Array, p: number): string {
  return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
}

/** Reads the whole PNG chunks. `truncated` means a declared chunk or its CRC reaches past the end of the bytes. */
function readChunks(bytes: Uint8Array): { chunks: PngChunk[]; truncated: boolean; bytesAfterIend: number } {
  const chunks: PngChunk[] = [];
  let p = 8;
  let truncated = false;
  let bytesAfterIend = 0;
  while (p < bytes.length) {
    if (p + 8 > bytes.length) {
      truncated = true;
      break;
    }
    const len = u32(bytes, p);
    const type = ascii(bytes, p + 4);
    if (len > 0x7fffffff || p + 12 + len > bytes.length) {
      truncated = true;
      break;
    }
    const data = bytes.subarray(p + 8, p + 8 + len);
    const crcAt = p + 8 + len;
    const expected = u32(bytes, crcAt);
    let crcOk = true;
    // The type bytes are part of the CRC. They are always there, so compare in two steps without allocating.
    const head = bytes.subarray(p + 4, p + 8);
    let c = 0xffffffff;
    for (let i = 0; i < head.length; i++) c = CRC_TABLE[(c ^ head[i]) & 255] ^ (c >>> 8);
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
    crcOk = ((c ^ 0xffffffff) >>> 0) === expected;
    chunks.push({ type, data, crcOk });
    p += 12 + len;
    if (type === 'IEND') {
      bytesAfterIend = bytes.length - p;
      break;
    }
  }
  return { chunks, truncated, bytesAfterIend };
}

function chunkIsCritical(type: string): boolean {
  return type[0] >= 'A' && type[0] <= 'Z';
}

/** Animation chunks are ancillary by PNG's name bits, but losing one changes the animation rather than metadata. */
function chunkIsAnimationStructure(type: string): boolean {
  return type === 'acTL' || type === 'fcTL' || type === 'fdAT';
}

/** Ancillary chunks named by the PNG specification or common registered extensions. Others are still ignored, but said. */
const KNOWN_ANCILLARY_CHUNKS = new Set([
  'acTL', 'fcTL', 'fdAT',
  'bKGD', 'cHRM', 'cICP', 'cLLI', 'dSIG', 'eXIf', 'gAMA', 'hIST', 'iCCP', 'iTXt', 'mDCV', 'oFFs', 'pCAL',
  'pHYs', 'sBIT', 'sPLT', 'sRGB', 'sTER', 'tEXt', 'tIME', 'tRNS', 'zTXt',
]);

function parseControl(data: Uint8Array): FrameControl {
  if (data.length !== 26) throw new Error('an APNG frame control chunk has the wrong length');
  return {
    width: u32(data, 4),
    height: u32(data, 8),
    x: u32(data, 12),
    y: u32(data, 16),
    delayNum: u16(data, 20),
    delayDen: u16(data, 22),
    disposeOp: data[24],
    blendOp: data[25],
  };
}

function validateIhdr(data: Uint8Array): Ihdr {
  if (data.length !== 13) throw new Error('the PNG header has the wrong length');
  const out = {
    width: u32(data, 0),
    height: u32(data, 4),
    bitDepth: data[8],
    colorType: data[9],
    interlace: data[12],
  };
  if (!out.width || !out.height) throw new Error('the PNG has a zero width or height');
  if (data[10] !== 0 || data[11] !== 0 || ![0, 1].includes(out.interlace)) throw new Error('the PNG uses an unknown compression, filter or interlace method');
  const allowed: Record<number, number[]> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  if (!allowed[out.colorType]?.includes(out.bitDepth)) throw new Error(`the PNG colour type ${out.colorType} cannot have bit depth ${out.bitDepth}`);
  if (out.width * out.height > MAX_CANVAS_PIXELS) {
    throw new Error(`the PNG canvas is ${out.width} x ${out.height}; that is too much memory for one picture`);
  }
  return out;
}

function samplesPerPixel(colorType: number): number {
  return colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
}

function scanlineBytes(width: number, bitsPerPixel: number): number {
  return Math.ceil((width * bitsPerPixel) / 8);
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function passSize(width: number, height: number, pass: readonly [number, number, number, number] | number[]): [number, number] {
  const [x0, y0, xs, ys] = pass;
  const w = width > x0 ? Math.ceil((width - x0) / xs) : 0;
  const h = height > y0 ? Math.ceil((height - y0) / ys) : 0;
  return [w, h];
}

function inflatedSize(width: number, height: number, bitDepth: number, colorType: number, interlace: number): number {
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]] as const;
  let total = 0;
  for (const pass of passes) {
    const [pw, ph] = passSize(width, height, pass);
    if (pw && ph) total += ph * (1 + scanlineBytes(pw, samplesPerPixel(colorType) * bitDepth));
  }
  return total;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Reverses one PNG filter row in place. False means an unknown filter type. */
function unfilter(filter: number, row: Uint8Array, prev: Uint8Array | null, bpp: number): boolean {
  if (filter === 0) return true;
  if (filter > 4) return false;
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let add = 0;
    if (filter === 1) add = left;
    else if (filter === 2) add = up;
    else if (filter === 3) add = Math.floor((left + up) / 2);
    else add = paeth(left, up, upLeft);
    row[i] = (row[i] + add) & 255;
  }
  return true;
}

function packedSample(row: Uint8Array, index: number, bitDepth: number): number {
  const bit = index * bitDepth;
  const byte = row[bit >> 3];
  const shift = 8 - bitDepth - (bit & 7);
  return (byte >> shift) & ((1 << bitDepth) - 1);
}

function sample(row: Uint8Array, index: number, bitDepth: number): number {
  if (bitDepth < 8) return packedSample(row, index, bitDepth);
  if (bitDepth === 8) return row[index];
  return (row[index * 2] << 8) | row[index * 2 + 1];
}

function scaleSample(v: number, bitDepth: number): number {
  // Chromium's PNG decoder and WebKit reduce a 16 bit sample to its high byte. Firefox scales accurately instead;
  // the two browser-majority behaviour is used so the analysed pixels are what most browsers show.
  if (bitDepth === 16) return v >> 8;
  if (bitDepth === 8) return v;
  return Math.round((v * 255) / ((1 << bitDepth) - 1));
}

interface PngColourState {
  palette: Uint8Array | null;
  paletteAlpha: Uint8Array | null;
  transparentGray: number | null;
  transparentRgb: [number, number, number] | null;
}

/** Converts one unfiltered row of one pass to RGBA at its final positions. */
function convertRow(
  row: Uint8Array,
  out: Uint8Array,
  width: number,
  y: number,
  x0: number,
  xStep: number,
  count: number,
  bitDepth: number,
  colorType: number,
  colour: PngColourState,
): boolean {
  for (let i = 0; i < count; i++) {
    const x = x0 + i * xStep;
    const p = (y * width + x) * 4;
    if (colorType === 0) {
      const g0 = sample(row, i, bitDepth);
      const g = scaleSample(g0, bitDepth);
      out[p] = out[p + 1] = out[p + 2] = g;
      out[p + 3] = colour.transparentGray === g0 ? 0 : 255;
    } else if (colorType === 2) {
      const r0 = sample(row, i * 3, bitDepth);
      const g0 = sample(row, i * 3 + 1, bitDepth);
      const b0 = sample(row, i * 3 + 2, bitDepth);
      out[p] = scaleSample(r0, bitDepth);
      out[p + 1] = scaleSample(g0, bitDepth);
      out[p + 2] = scaleSample(b0, bitDepth);
      const t = colour.transparentRgb;
      out[p + 3] = t && t[0] === r0 && t[1] === g0 && t[2] === b0 ? 0 : 255;
    } else if (colorType === 3) {
      const index = sample(row, i, bitDepth);
      const c = index * 3;
      if (!colour.palette || c + 2 >= colour.palette.length) return false;
      out[p] = colour.palette[c];
      out[p + 1] = colour.palette[c + 1];
      out[p + 2] = colour.palette[c + 2];
      out[p + 3] = colour.paletteAlpha && index < colour.paletteAlpha.length ? colour.paletteAlpha[index] : 255;
    } else if (colorType === 4) {
      const g = sample(row, i * 2, bitDepth);
      const a = sample(row, i * 2 + 1, bitDepth);
      out[p] = out[p + 1] = out[p + 2] = scaleSample(g, bitDepth);
      out[p + 3] = scaleSample(a, bitDepth);
    } else {
      const r = sample(row, i * 4, bitDepth);
      const g = sample(row, i * 4 + 1, bitDepth);
      const b = sample(row, i * 4 + 2, bitDepth);
      const a = sample(row, i * 4 + 3, bitDepth);
      out[p] = scaleSample(r, bitDepth);
      out[p + 1] = scaleSample(g, bitDepth);
      out[p + 2] = scaleSample(b, bitDepth);
      out[p + 3] = scaleSample(a, bitDepth);
    }
  }
  return true;
}

/** Turns the inflated PNG datastream of one frame into straight alpha RGBA, or null when it ends early or is invalid. */
function rasterise(
  inflated: Uint8Array,
  width: number,
  height: number,
  ihdr: Ihdr,
  colour: PngColourState,
): Uint8Array | null {
  const out = new Uint8Array(width * height * 4);
  const bitsPerPixel = samplesPerPixel(ihdr.colorType) * ihdr.bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const passes = ihdr.interlace ? ADAM7 : [[0, 0, 1, 1]] as const;
  let at = 0;
  for (const pass of passes) {
    const [pw, ph] = passSize(width, height, pass);
    if (!pw || !ph) continue;
    const rowBytes = scanlineBytes(pw, bitsPerPixel);
    let prev: Uint8Array | null = null;
    for (let py = 0; py < ph; py++) {
      if (at + 1 + rowBytes > inflated.length) return null;
      const filter = inflated[at++];
      const row = inflated.slice(at, at + rowBytes);
      at += rowBytes;
      if (!unfilter(filter, row, prev, bpp)) return null;
      if (!convertRow(row, out, width, pass[1] + py * pass[3], pass[0], pass[2], pw, ihdr.bitDepth, ihdr.colorType, colour)) return null;
      prev = row;
    }
  }
  return out;
}


/** Bit reader for the deflate bit order: bits of each byte are read least significant first. */
class DeflateBitReader {
  private readonly bytes: Uint8Array;
  bitPos: number;
  constructor(bytes: Uint8Array, bytePos: number) {
    this.bytes = bytes;
    this.bitPos = bytePos * 8;
  }
  bit(): number {
    const byte = this.bitPos >> 3;
    if (byte >= this.bytes.length) throw new Error('deflate data ends early');
    const bit = (this.bytes[byte] >> (this.bitPos & 7)) & 1;
    this.bitPos++;
    return bit;
  }
  bits(n: number): number {
    let out = 0;
    for (let i = 0; i < n; i++) out |= this.bit() << i;
    return out;
  }
  align(): void {
    this.bitPos = (this.bitPos + 7) & ~7;
  }
  bytePos(): number {
    return this.bitPos >> 3;
  }
}

type InflateHuffman = (reader: DeflateBitReader) => number;

/** Canonical Huffman decoding for deflate. Code bits are read in their transmitted most significant first order. */
function inflateHuffman(lengths: ArrayLike<number>): InflateHuffman {
  let maxLength = 0;
  for (let i = 0; i < lengths.length; i++) maxLength = Math.max(maxLength, lengths[i]);
  if (!maxLength) return () => { throw new Error('deflate Huffman table is empty'); };
  const count = new Array<number>(maxLength + 1).fill(0);
  for (let i = 0; i < lengths.length; i++) count[lengths[i]]++;
  count[0] = 0;
  const next = new Array<number>(maxLength + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLength; bits++) {
    code = (code + count[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Map<number, number>();
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length) codes.set((length << 16) | next[length]++, symbol);
  }
  return (reader) => {
    let bits = 0;
    for (let length = 1; length <= maxLength; length++) {
      bits = (bits << 1) | reader.bit();
      const symbol = codes.get((length << 16) | bits);
      if (symbol !== undefined) return symbol;
    }
    throw new Error('deflate Huffman code is invalid');
  };
}

const INFLATE_LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const INFLATE_DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/**
 * Byte position just after the Adler-32 checksum of a zlib stream, or null when its deflate structure cannot be
 * read. This is not a second decompressor: it follows only the block and Huffman structure so bytes after the end
 * of the zlib stream can be ignored exactly as the PNG specification asks.
 */
function zlibStreamEnd(data: Uint8Array): number | null {
  try {
    if (data.length < 6) return null;
    const cmf = data[0];
    const flg = data[1];
    if ((cmf & 15) !== 8 || cmf >> 4 > 7 || ((cmf << 8) + flg) % 31 !== 0) return null;
    let start = 2;
    if (flg & 0x20) start += 4; // preset dictionary identifier
    const reader = new DeflateBitReader(data, start);
    const fixedLiteral = inflateHuffman(Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
    const fixedDistance = inflateHuffman(new Array<number>(32).fill(5));
    for (;;) {
      const finalBlock = reader.bit();
      const type = reader.bits(2);
      if (type === 0) {
        reader.align();
        if (reader.bytePos() + 4 > data.length) return null;
        const length = data[reader.bytePos()] | (data[reader.bytePos() + 1] << 8);
        const inverted = data[reader.bytePos() + 2] | (data[reader.bytePos() + 3] << 8);
        if ((length ^ 0xffff) !== inverted) return null;
        reader.bits(32);
        reader.bitPos += length * 8;
        if (reader.bytePos() > data.length) return null;
      } else {
        let literal: InflateHuffman;
        let distance: InflateHuffman;
        if (type === 1) {
          literal = fixedLiteral;
          distance = fixedDistance;
        } else if (type === 2) {
          const literalCount = reader.bits(5) + 257;
          const distanceCount = reader.bits(5) + 1;
          const codeLengthCount = reader.bits(4) + 4;
          const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
          const lengthLengths = new Array<number>(19).fill(0);
          for (let i = 0; i < codeLengthCount; i++) lengthLengths[order[i]] = reader.bits(3);
          const lengthHuffman = inflateHuffman(lengthLengths);
          const lengths = new Array<number>(literalCount + distanceCount).fill(0);
          let at = 0;
          while (at < lengths.length) {
            const symbol = lengthHuffman(reader);
            if (symbol <= 15) {
              lengths[at++] = symbol;
            } else if (symbol === 16) {
              if (!at) return null;
              const repeat = 3 + reader.bits(2);
              if (at + repeat > lengths.length) return null;
              lengths.fill(lengths[at - 1], at, at + repeat);
              at += repeat;
            } else if (symbol === 17) {
              const repeat = 3 + reader.bits(3);
              if (at + repeat > lengths.length) return null;
              at += repeat;
            } else if (symbol === 18) {
              const repeat = 11 + reader.bits(7);
              if (at + repeat > lengths.length) return null;
              at += repeat;
            } else {
              return null;
            }
          }
          literal = inflateHuffman(lengths.slice(0, literalCount));
          distance = inflateHuffman(lengths.slice(literalCount));
        } else {
          return null;
        }
        for (;;) {
          const symbol = literal(reader);
          if (symbol < 256) continue;
          if (symbol === 256) break;
          if (symbol > 285) return null;
          reader.bits(INFLATE_LENGTH_EXTRA[symbol - 257]);
          const d = distance(reader);
          if (d > 29) return null;
          reader.bits(INFLATE_DISTANCE_EXTRA[d]);
        }
      }
      if (finalBlock) {
        reader.align();
        const end = reader.bytePos() + 4; // Adler-32 checksum
        return end <= data.length ? end : null;
      }
    }
  } catch {
    return null;
  }
}

function concatenateParts(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}


const INFLATE_LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const INFLATE_DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a += bytes[i];
    b += a;
    if ((i & 2047) === 2047) {
      a %= 65521;
      b %= 65521;
    }
  }
  return ((b % 65521) << 16 | (a % 65521)) >>> 0;
}

interface InflateResult {
  data: Uint8Array;
  length: number;
  ended: boolean;
  extra: boolean;
  checksumDamaged?: boolean;
}


/**
 * Inflates one complete zlib stream in JavaScript. This exists for damaged input only: DecompressionStream is the
 * normal reader, but it withholds a fully inflated picture when the final Adler bytes do not match. Measured browsers
 * show that picture, so screening it is the browser-visible choice; the frame is still counted as damaged.
 */
function inflateZlibFallback(data: Uint8Array, maxBytes: number): InflateResult | null {
  try {
    if (data.length < 6) return null;
    const cmf = data[0];
    const flg = data[1];
    if ((cmf & 15) !== 8 || cmf >> 4 > 7 || ((cmf << 8) + flg) % 31 !== 0 || (flg & 0x20)) return null;
    const reader = new DeflateBitReader(data, 2);
    const fixedLiteral = inflateHuffman(Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
    const fixedDistance = inflateHuffman(new Array<number>(32).fill(5));
    const out = new Uint8Array(maxBytes);
    let length = 0;
    let extra = false;
    const write = (byte: number): boolean => {
      if (length >= maxBytes) {
        extra = true;
        return false;
      }
      out[length++] = byte;
      return true;
    };
    for (;;) {
      const finalBlock = reader.bit();
      const type = reader.bits(2);
      if (type === 0) {
        reader.align();
        if (reader.bytePos() + 4 > data.length) return null;
        const len = data[reader.bytePos()] | (data[reader.bytePos() + 1] << 8);
        const inverted = data[reader.bytePos() + 2] | (data[reader.bytePos() + 3] << 8);
        if ((len ^ 0xffff) !== inverted) return null;
        reader.bits(32);
        for (let i = 0; i < len; i++) {
          const byte = reader.bits(8);
          if (!write(byte)) return { data: out, length, ended: false, extra, checksumDamaged: false };
        }
      } else {
        let literal: InflateHuffman;
        let distance: InflateHuffman;
        if (type === 1) {
          literal = fixedLiteral;
          distance = fixedDistance;
        } else if (type === 2) {
          const literalCount = reader.bits(5) + 257;
          const distanceCount = reader.bits(5) + 1;
          const codeLengthCount = reader.bits(4) + 4;
          const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
          const lengthLengths = new Array<number>(19).fill(0);
          for (let i = 0; i < codeLengthCount; i++) lengthLengths[order[i]] = reader.bits(3);
          const lengthHuffman = inflateHuffman(lengthLengths);
          const lengths = new Array<number>(literalCount + distanceCount).fill(0);
          let at = 0;
          while (at < lengths.length) {
            const symbol = lengthHuffman(reader);
            if (symbol <= 15) {
              lengths[at++] = symbol;
            } else if (symbol === 16) {
              if (!at) return null;
              const repeat = 3 + reader.bits(2);
              if (at + repeat > lengths.length) return null;
              lengths.fill(lengths[at - 1], at, at + repeat);
              at += repeat;
            } else if (symbol === 17) {
              const repeat = 3 + reader.bits(3);
              if (at + repeat > lengths.length) return null;
              at += repeat;
            } else if (symbol === 18) {
              const repeat = 11 + reader.bits(7);
              if (at + repeat > lengths.length) return null;
              at += repeat;
            } else {
              return null;
            }
          }
          literal = inflateHuffman(lengths.slice(0, literalCount));
          distance = inflateHuffman(lengths.slice(literalCount));
        } else {
          return null;
        }
        let blockEnded = false;
        while (!blockEnded) {
          const symbol = literal(reader);
          if (symbol < 256) {
            if (!write(symbol)) return { data: out, length, ended: false, extra, checksumDamaged: false };
          } else if (symbol === 256) {
            blockEnded = true;
          } else {
            if (symbol > 285) return null;
            const copyLength = INFLATE_LENGTH_BASE[symbol - 257] + reader.bits(INFLATE_LENGTH_EXTRA[symbol - 257]);
            const d = distance(reader);
            if (d > 29) return null;
            const copyDistance = INFLATE_DISTANCE_BASE[d] + reader.bits(INFLATE_DISTANCE_EXTRA[d]);
            if (copyDistance > length) return null;
            for (let i = 0; i < copyLength; i++) {
              if (!write(out[length - copyDistance])) return { data: out, length, ended: false, extra, checksumDamaged: false };
            }
          }
        }
      }
      if (finalBlock) {
        reader.align();
        if (reader.bytePos() + 4 > data.length) return null;
        const expected = u32(data, reader.bytePos());
        const checksumDamaged = adler32(out.subarray(0, length)) !== expected;
        return { data: out, length, ended: true, extra, checksumDamaged };
      }
    }
  } catch {
    return null;
  }
}

/** Inflates zlib data while never keeping more than maxBytes of output. Extra output means the datastream is invalid. */
async function inflateOnce(parts: Uint8Array[], maxBytes: number): Promise<InflateResult> {
  if (typeof DecompressionStream === 'undefined') throw new Error('this JavaScript runtime has no DecompressionStream for PNG data');
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const writing = (async () => {
    for (const part of parts) await writer.write(part as unknown as BufferSource);
    await writer.close();
  })().catch(() => undefined);
  const reader = stream.readable.getReader();
  const out = new Uint8Array(maxBytes);
  let length = 0;
  let ended = false;
  let extra = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      const room = maxBytes - length;
      const take = Math.min(room, value.length);
      if (take) out.set(value.subarray(0, take), length);
      length += take;
      if (take < value.length) {
        extra = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    await writing;
  }
  return { data: out, length, ended, extra };
}


/** Inflates zlib data. Bytes after the end of the zlib stream are ignored, as the PNG specification requires. */
async function inflateLimited(parts: Uint8Array[], maxBytes: number): Promise<InflateResult> {
  try {
    return await inflateOnce(parts, maxBytes);
  } catch (first) {
    // Some DecompressionStream implementations call the permitted trailing bytes junk and reject the whole stream.
    // Follow the deflate structure to the checksum and retry only the bytes that belong to the zlib stream.
    const whole = concatenateParts(parts);
    const end = zlibStreamEnd(whole);
    if (end !== null) {
      if (end < whole.length) {
        try {
          const retry = await inflateOnce([whole.subarray(0, end)], maxBytes);
          if (retry.ended) return retry;
        } catch {
          // Try the damage reader below.
        }
      }
      const damaged = inflateZlibFallback(whole.subarray(0, end), maxBytes);
      if (damaged?.ended && !damaged.extra) return damaged;
    }
    throw first;
  }
}

/**
 * Reads an APNG's structure once and decodes its pictures one at a time. `frames()` can be started again for another
 * loop; each pass starts from an empty picture, just as the first decoded pass did. The decoder does not retain the
 * composited RGBA pictures. It still holds the compressed bytes and frame metadata while they are replayed.
 */
export class ApngDecoder {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly declaredFrameCount: number;
  /** Bytes of all composited RGBA pictures together, before any cache decision. */
  readonly decodedPictureBytes: number;
  /** Display duration of each frame in seconds, after browser style clamping. */
  readonly delays: number[];
  /** Number of times the animation plays: 0 means loop forever, n means n times in all. */
  readonly numPlays: number;
  /** True when at least one delay of at most 0.01 s was raised to 0.1 s. */
  readonly delayClamped: boolean;
  /** True when the chunk structure stops before IEND or the declared frames are not all present. */
  readonly truncated: boolean;
  /** Leniently accepted structure that is worth telling the person about. */
  readonly notes: string[];
  private readonly ihdr: Ihdr;
  private readonly framesInFile: EncodedFrame[];
  private readonly colour: PngColourState;
  private readonly background: [number, number, number];
  private readonly needsRestore: boolean;
  /** IDAT bytes of a separate default image (empty when the first frame is the default image). */
  private readonly defaultImageParts: Uint8Array[] = [];
  private defaultImageInterrupted = false;
  private defaultImageChecked = false;
  private defaultImageDamaged = false;
  private defaultIsFirstFrame = false;

  constructor(
    bytes: Uint8Array,
    opts: { background?: [number, number, number]; clampDelays?: boolean } = {},
  ) {
    this.background = opts.background ?? [255, 255, 255];
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot check animated PNGs because it has no DecompressionStream. Use the Stillfield command line.');
    }
    if (bytes.length < 8 || PNG_SIG.some((v, i) => bytes[i] !== v)) throw new Error('the file is not a PNG');
    const parsed = readChunks(bytes);
    if (!parsed.chunks.length || parsed.chunks[0].type !== 'IHDR') throw new Error('the PNG is cut short before its header');
    const physicalPrevious = new Map<PngChunk, string | null>();
    let physicalType: string | null = null;
    for (const chunk of parsed.chunks) {
      physicalPrevious.set(chunk, physicalType);
      physicalType = chunk.type;
    }
    const notes: string[] = [];
    const badAncillary: string[] = [];
    const badAnimationCrc: string[] = [];
    const chunks: PngChunk[] = [];
    for (const chunk of parsed.chunks) {
      if (chunk.crcOk) {
        chunks.push(chunk);
      } else if (chunkIsCritical(chunk.type)) {
        throw new Error(`the PNG is damaged: the ${chunk.type} chunk CRC does not match its data`);
      } else if (chunkIsAnimationStructure(chunk.type)) {
        // Firefox still plays an APNG whose acTL CRC is wrong, and Chromium still shows neighbouring frames when an
        // fdAT CRC is wrong. Use the readable data so no browser-visible flash is missed; the file is incomplete below.
        chunks.push(chunk);
        badAnimationCrc.push(chunk.type);
      } else {
        badAncillary.push(chunk.type);
      }
    }
    if (badAncillary.length) {
      const names = [...new Set(badAncillary)].join(', ');
      notes.push(`The ${names} chunk${badAncillary.length === 1 ? '' : 's'} had a wrong CRC and ${badAncillary.length === 1 ? 'was' : 'were'} ignored, as browsers do.`);
    }
    if (badAnimationCrc.length) {
      const names = [...new Set(badAnimationCrc)].join(', ');
      notes.push(`The ${names} chunk${badAnimationCrc.length === 1 ? '' : 's'} had a wrong CRC; the readable animation was still checked and the file is incomplete.`);
    }
    if (parsed.bytesAfterIend) notes.push('The PNG has bytes after IEND; they were ignored, as browsers ignore them.');
    this.ihdr = validateIhdr(chunks[0].data);
    this.width = this.ihdr.width;
    this.height = this.ihdr.height;

    let palette: Uint8Array | null = null;
    let trns: Uint8Array | null = null;
    let animation: { frames: number; plays: number } | null = null;
    let sawIdat = false;
    let sawImageData = false;
    let sawAnimationControl = false;
    let current: EncodedFrame | null = null;
    const frames: EncodedFrame[] = [];
    let expectedSequence = 0;
    let sawIend = false;
    let iendNotEmpty = false;
    let droppedIdatAfterFdat = 0;
    let controlBeforeAnimation = false;
    let idatFrame: EncodedFrame | null = null;
    const unknownAncillary: string[] = [];
    const finish = () => {
      if (current) {
        frames.push(current);
        current = null;
      }
    };
    for (const chunk of chunks.slice(1)) {
      if (chunk.type === 'acTL') {
        if (sawIdat || animation || chunk.data.length !== 8) throw new Error('the APNG animation control chunk is missing or damaged');
        if (sawAnimationControl) {
          // Measured in Chromium 149, Firefox 151 and WebKit 26.5: all three still play one fcTL that precedes
          // acTL when no picture data has started. More disorder is not a browser-compatible animation.
          if (frames.length || current?.parts.length) throw new Error('the APNG animation control chunk is missing or damaged');
          controlBeforeAnimation = true;
        }
        animation = { frames: u32(chunk.data, 0), plays: u32(chunk.data, 4) };
      } else if (chunk.type === 'fcTL') {
        if (!animation && sawAnimationControl) throw new Error('an APNG frame control chunk appears before the animation control chunk');
        const sequence = u32(chunk.data, 0);
        if (sequence !== expectedSequence) throw new Error('the APNG sequence numbers are damaged or out of order');
        expectedSequence++;
        finish();
        const firstControl = !sawAnimationControl;
        const ctl = parseControl(chunk.data);
        if (!ctl.width || !ctl.height || ctl.x + ctl.width > this.width || ctl.y + ctl.height > this.height) {
          throw new Error('an APNG frame is empty or reaches outside the PNG canvas');
        }
        if (firstControl && !sawIdat && (ctl.x !== 0 || ctl.y !== 0 || ctl.width !== this.width || ctl.height !== this.height)) {
          throw new Error('the APNG default image frame does not cover the whole PNG canvas');
        }
        if (ctl.disposeOp > 2 || ctl.blendOp > 1) throw new Error('an APNG frame uses an unknown dispose or blend operation');
        current = { ctl, parts: [], dataKind: null, interrupted: false };
        if (firstControl && !sawIdat) {
          idatFrame = current;
          this.defaultIsFirstFrame = true;
        }
        sawAnimationControl = true;
      } else if (chunk.type === 'IDAT') {
        sawIdat = true;
        sawImageData = true;
        if (idatFrame && current === idatFrame && (!current.dataKind || current.dataKind === 'idat')) {
          current.dataKind = 'idat';
          if (current.parts.length && physicalPrevious.get(chunk) !== 'IDAT') current.interrupted = true;
          current.parts.push(chunk.data);
        } else if (!current && !sawAnimationControl) {
          if (this.defaultImageParts.length && physicalPrevious.get(chunk) !== 'IDAT') this.defaultImageInterrupted = true;
          this.defaultImageParts.push(chunk.data);
        } else {
          // After a separate default image, or after fdAT data, IDAT is not frame data. Browsers ignore it.
          droppedIdatAfterFdat++;
        }
      } else if (chunk.type === 'fdAT') {
        sawImageData = true;
        if (chunk.data.length < 4) throw new Error('an APNG frame data chunk is too short');
        const sequence = u32(chunk.data, 0);
        if (sequence !== expectedSequence) throw new Error('the APNG sequence numbers are damaged or out of order');
        expectedSequence++;
        if (!current) throw new Error('APNG frame data appears before its frame control chunk');
        if (current.dataKind === 'idat') throw new Error('an APNG frame mixes IDAT and fdAT data');
        // The standard lets another chunk stand between fdAT parts, but Chromium ends the picture there.
        if (current.parts.length && physicalPrevious.get(chunk) !== 'fdAT') current.interrupted = true;
        current.dataKind = 'fdat';
        current.parts.push(chunk.data.subarray(4));
      } else if (chunk.type === 'PLTE') {
        if (palette || sawImageData || !chunk.data.length || chunk.data.length % 3 || chunk.data.length > 768 || this.ihdr.colorType === 0 || this.ihdr.colorType === 4) throw new Error('the PNG palette is missing, damaged or in the wrong place');
        palette = chunk.data;
      } else if (chunk.type === 'tRNS') {
        if (trns || sawImageData) throw new Error('the PNG transparency chunk is damaged or in the wrong place');
        trns = chunk.data;
      } else if (chunk.type === 'IEND') {
        sawIend = true;
        if (chunk.data.length) iendNotEmpty = true;
        finish();
        break;
      } else if (!/^[A-Za-z]{4}$/.test(chunk.type)) {
        throw new Error('the PNG has a chunk type that is not four letters');
      } else if (chunk.type[0] >= 'A' && chunk.type[0] <= 'Z') {
        throw new Error(`the PNG has an unknown critical chunk ${chunk.type}`);
      } else if (!KNOWN_ANCILLARY_CHUNKS.has(chunk.type)) {
        unknownAncillary.push(chunk.type);
      }
    }
    finish();
    if (!animation) throw new Error('the PNG is not animated');
    // Chromium and Firefox show a broken image for an APNG whose fdAT frames have no default-image IDAT, and the
    // WebKit probe crashed its page. There is no browser animation to screen leniently.
    if (!sawIdat) throw new Error('the PNG has no IDAT image data, so browsers do not play it as an animation');
    if (!animation.frames) throw new Error('the APNG declares no animation frames');
    if (!frames.length) throw new Error(parsed.truncated ? 'the APNG is cut short before its first complete frame' : 'the APNG has no animation frame data');
    const structurallyIncomplete = parsed.truncated || !sawIend || iendNotEmpty || controlBeforeAnimation;
    let completeFrames = frames.length;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].parts.length) continue;
      const tailIsEmpty = frames.slice(i).every((frame) => !frame.parts.length);
      if (!structurallyIncomplete || !tailIsEmpty) throw new Error('an APNG frame has no picture data');
      completeFrames = i;
      break;
    }
    if (!completeFrames) throw new Error('the APNG is cut short before its first complete frame');
    const readableFrames = frames.slice(0, completeFrames);
    // Chromium, Firefox and WebKit all stop at the declared frame count when extra frames are present.
    this.framesInFile = readableFrames.slice(0, animation.frames);
    this.frameCount = this.framesInFile.length;
    this.declaredFrameCount = animation.frames;
    this.numPlays = animation.plays;
    const interruptedImageData = this.defaultImageInterrupted || readableFrames.some((frame) => frame.interrupted);
    this.truncated = parsed.truncated || !sawIend || iendNotEmpty || controlBeforeAnimation || readableFrames.length !== animation.frames || badAnimationCrc.length > 0 || interruptedImageData;
    if (interruptedImageData) {
      notes.push('PNG image data was interrupted by another chunk, where a browser can stop drawing the picture; the readable animation was checked and the file is incomplete.');
    }
    if (readableFrames.length !== animation.frames) {
      if (readableFrames.length > animation.frames) {
        notes.push(`The APNG declares ${animation.frames} frames but ${readableFrames.length} readable frames are present; the extra frames are not played by browsers and the file is incomplete.`);
      } else {
        notes.push(`The APNG declares ${animation.frames} frames but only ${this.frameCount} readable frame${this.frameCount === 1 ? ' is' : 's are'} present; the file is incomplete.`);
      }
    }
    if (controlBeforeAnimation) {
      notes.push('The first APNG frame control chunk appears before the animation control chunk. Browsers still play that order, but the file is incomplete.');
    }
    if (iendNotEmpty) {
      notes.push('The PNG IEND chunk has data though it must be empty. Browsers still play the animation, but the file is incomplete.');
    }
    if (droppedIdatAfterFdat) {
      notes.push(`The APNG has ${droppedIdatAfterFdat} IDAT chunk${droppedIdatAfterFdat === 1 ? '' : 's'} outside the default image or after fdAT data in a frame; that order is invalid, so the IDAT data was not used.`);
    }
    if (unknownAncillary.length) {
      const names = [...new Set(unknownAncillary)].join(', ');
      notes.push(`The unknown ancillary chunk${unknownAncillary.length === 1 ? '' : 's'} ${names} ${unknownAncillary.length === 1 ? 'was' : 'were'} ignored, as browsers do.`);
    }
    this.notes = notes;
    this.decodedPictureBytes = this.width * this.height * 4 * this.frameCount;
    this.delays = [];
    let delayClamped = false;
    const clamp = opts.clampDelays ?? true;
    for (const { ctl } of this.framesInFile) {
      const den = ctl.delayDen || 100;
      // Chromium, Firefox and WebKit first read whole milliseconds, then treat 0 through 10 ms as 100 ms.
      let delay = Math.floor((ctl.delayNum * 1000) / den) / 1000;
      if (delay <= 0.01 && (clamp || ctl.delayNum === 0)) {
        if (clamp) delayClamped = true;
        delay = 0.1;
      }
      this.delays.push(delay);
    }
    this.delayClamped = delayClamped;
    this.needsRestore = this.framesInFile.some(({ ctl }) => ctl.disposeOp === 2);
    if (this.ihdr.colorType === 3 && palette && palette.length / 3 > (1 << this.ihdr.bitDepth)) throw new Error('the indexed PNG palette has too many entries for its bit depth');
    if (trns) {
      if (this.ihdr.colorType === 0 && trns.length !== 2) throw new Error('the greyscale PNG transparency chunk has the wrong length');
      if (this.ihdr.colorType === 2 && trns.length !== 6) throw new Error('the RGB PNG transparency chunk has the wrong length');
      if (this.ihdr.colorType === 3 && palette && trns.length > palette.length / 3) throw new Error('the indexed PNG transparency chunk is longer than its palette');
      if (this.ihdr.colorType === 4 || this.ihdr.colorType === 6) throw new Error('this PNG colour type cannot carry a transparency chunk');
    }
    const transparentGray = this.ihdr.colorType === 0 && trns ? u16(trns, 0) : null;
    const transparentRgb = this.ihdr.colorType === 2 && trns ? [u16(trns, 0), u16(trns, 2), u16(trns, 4)] as [number, number, number] : null;
    this.colour = {
      palette,
      paletteAlpha: this.ihdr.colorType === 3 ? trns : null,
      transparentGray,
      transparentRgb,
    };
    if (this.ihdr.colorType === 3 && !palette) throw new Error('the indexed PNG has no palette');
  }

  /** Allocates the buffers for one pass. A workspace may be reused only by passes that do not overlap. */
  makeWorkspace(reuse: boolean): ApngDecodeWorkspace {
    const bytes = this.width * this.height * 4;
    return {
      canvas: new Uint8Array(bytes),
      reused: reuse ? new Uint8Array(bytes) : null,
      saved: this.needsRestore ? new Uint8Array(bytes) : null,
    };
  }

  /**
   * True when a separate default image cannot be decoded as a whole PNG picture. The first frame is already
   * validated as frame data when it is itself the default image, so there is nothing separate to check then.
   */
  async validateDefaultImage(): Promise<boolean> {
    if (this.defaultImageChecked) return this.defaultImageDamaged;
    this.defaultImageChecked = true;
    if (this.defaultIsFirstFrame) return false;
    if (!this.defaultImageParts.length) return this.defaultImageDamaged = true;
    const max = inflatedSize(this.width, this.height, this.ihdr.bitDepth, this.ihdr.colorType, this.ihdr.interlace);
    try {
      const inflated = await inflateLimited(this.defaultImageParts, max);
      this.defaultImageDamaged = !inflated.ended || inflated.extra || inflated.length < max || inflated.checksumDamaged === true ||
        rasterise(inflated.data, this.width, this.height, this.ihdr, this.colour) === null;
    } catch {
      this.defaultImageDamaged = true;
    }
    return this.defaultImageDamaged;
  }

  private async decodeFrame(frame: EncodedFrame): Promise<{ picture: Uint8Array; damaged: boolean } | null> {
    const max = inflatedSize(frame.ctl.width, frame.ctl.height, this.ihdr.bitDepth, this.ihdr.colorType, this.ihdr.interlace);
    let inflated: InflateResult;
    try {
      inflated = await inflateLimited(frame.parts, max);
    } catch {
      return null;
    }
    if (!inflated.ended || inflated.extra || inflated.length < max) return null;
    const picture = rasterise(inflated.data, frame.ctl.width, frame.ctl.height, this.ihdr, this.colour);
    return picture ? { picture, damaged: inflated.checksumDamaged === true } : null;
  }

  /** Straight alpha source-over compositing, rounded to the nearest 8 bit values. */
  private blendOver(dst: Uint8Array, src: Uint8Array, frame: FrameControl): void {
    for (let y = 0; y < frame.height; y++) {
      const dy = frame.y + y;
      for (let x = 0; x < frame.width; x++) {
        const dx = frame.x + x;
        const sp = (y * frame.width + x) * 4;
        const dp = (dy * this.width + dx) * 4;
        const sa = src[sp + 3];
        if (sa === 0) continue;
        if (sa === 255 || dst[dp + 3] === 0) {
          dst[dp] = src[sp];
          dst[dp + 1] = src[sp + 1];
          dst[dp + 2] = src[sp + 2];
          dst[dp + 3] = sa;
          continue;
        }
        const da = dst[dp + 3];
        const outA = sa + (da * (255 - sa)) / 255;
        for (let c = 0; c < 3; c++) {
          dst[dp + c] = Math.round((src[sp + c] * sa + dst[dp + c] * da * (255 - sa) / 255) / outA);
        }
        dst[dp + 3] = Math.round(outA);
      }
    }
  }

  /**
   * Decodes one full pass through the pictures. The returned frames are flattened onto the background. They are
   * independent copies unless `reuse` is true; then the same buffer is rewritten for the next picture and the caller
   * must not keep it. `state` is restarted for this pass and filled in as the pictures are decoded.
   */
  async *frames(
    state: ApngDecodeState = { transparent: false, damagedFrames: 0 },
    opts: { reuse?: boolean; workspace?: ApngDecodeWorkspace; limit?: number } = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    state.transparent = false;
    state.damagedFrames = 0;
    const [bg0, bg1, bg2] = this.background;
    const width = this.width;
    const height = this.height;
    const canvas = opts.workspace?.canvas ?? new Uint8Array(width * height * 4);
    canvas.fill(0);
    const reused = opts.reuse ? (opts.workspace?.reused ?? new Uint8Array(width * height * 4)) : null;
    const saved = this.needsRestore ? (opts.workspace?.saved ?? new Uint8Array(width * height * 4)) : null;
    let emitted = 0;
    for (const frame of this.framesInFile) {
      if (opts.limit !== undefined && emitted >= opts.limit) return;
      if (frame.ctl.disposeOp === 2) saved!.set(canvas);
      const decoded = await this.decodeFrame(frame);
      let picture: Uint8Array;
      if (!decoded) {
        state.damagedFrames++;
        // When a frame cannot produce a picture at all, Stillfield treats its rectangle as transparent. With blend
        // SOURCE that rectangle replaces the picture; with blend OVER it changes nothing, so the previous picture
        // stays. Browsers differ in the damage cases they repair, and the file is incomplete either way.
        picture = new Uint8Array(frame.ctl.width * frame.ctl.height * 4);
      } else {
        picture = decoded.picture;
        if (decoded.damaged) state.damagedFrames++;
      }
      if (frame.ctl.blendOp === 1) {
        this.blendOver(canvas, picture, frame.ctl);
      } else {
        for (let y = 0; y < frame.ctl.height; y++) {
          const src = y * frame.ctl.width * 4;
          const dst = ((frame.ctl.y + y) * width + frame.ctl.x) * 4;
          canvas.set(picture.subarray(src, src + frame.ctl.width * 4), dst);
        }
      }
      const out = reused ?? new Uint8Array(width * height * 4);
      for (let p = 0; p < canvas.length; p += 4) {
        const a = canvas[p + 3];
        if (a !== 255) state.transparent = true;
        out[p] = Math.round((canvas[p] * a + bg0 * (255 - a)) / 255);
        out[p + 1] = Math.round((canvas[p + 1] * a + bg1 * (255 - a)) / 255);
        out[p + 2] = Math.round((canvas[p + 2] * a + bg2 * (255 - a)) / 255);
        out[p + 3] = 255;
      }
      yield out;
      emitted++;
      if (frame.ctl.disposeOp === 1) {
        for (let y = frame.ctl.y; y < frame.ctl.y + frame.ctl.height; y++) {
          for (let x = frame.ctl.x; x < frame.ctl.x + frame.ctl.width; x++) {
            const p = (y * width + x) * 4;
            canvas[p] = canvas[p + 1] = canvas[p + 2] = canvas[p + 3] = 0;
          }
        }
      } else if (frame.ctl.disposeOp === 2) {
        canvas.set(saved!);
      }
    }
  }
}

/** How an APNG is played: cached decoded pictures, or repeated decoding from the compressed input. */
export type ApngPlaybackMode = 'cache' | 'replay';

/**
 * Plays an APNG either from decoded pictures kept in memory or by decoding each pass again. Production chooses the
 * mode once, from `APNG_FRAME_CACHE_BYTES`; tests can pass a mode explicitly to compare the two paths on one file.
 */
const DEFAULT_IMAGE_DAMAGED_NOTE = 'The default PNG image could not be decoded. At least one browser still plays the animation; the readable animation was checked and the file is incomplete.';

export class ApngPlayback {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly decodedPictureBytes: number;
  readonly delays: number[];
  readonly numPlays: number;
  readonly delayClamped: boolean;
  readonly truncated: boolean;
  readonly notes: string[];
  readonly usesCache: boolean;
  /** What the one materializing decode learned, present only in cache mode. */
  readonly cacheState: ApngDecodeState | null;
  private readonly decoder: ApngDecoder | null;
  private readonly cachedFrames: Uint8Array[] | null = null;
  private replayWorkspace: ApngDecodeWorkspace | null = null;
  private replayWorkspaceBusy = false;

  private constructor(decoder: ApngDecoder, mode: ApngPlaybackMode | undefined, defaultImageDamaged: boolean) {
    this.width = decoder.width;
    this.height = decoder.height;
    this.frameCount = decoder.frameCount;
    this.decodedPictureBytes = decoder.decodedPictureBytes;
    this.delays = decoder.delays;
    this.numPlays = decoder.numPlays;
    this.delayClamped = decoder.delayClamped;
    this.truncated = decoder.truncated || defaultImageDamaged;
    this.notes = defaultImageDamaged ? [...decoder.notes, DEFAULT_IMAGE_DAMAGED_NOTE] : decoder.notes;
    this.usesCache = (mode ?? (decoder.decodedPictureBytes <= APNG_FRAME_CACHE_BYTES ? 'cache' : 'replay')) === 'cache';
    this.decoder = this.usesCache ? null : decoder;
    this.cacheState = null;
  }

  /** Creates a playback. Cache mode first materialises one pass, which is asynchronous because PNG inflation is. */
  static async create(decoder: ApngDecoder, mode?: ApngPlaybackMode): Promise<ApngPlayback> {
    const defaultImageDamaged = await decoder.validateDefaultImage();
    const playback = new ApngPlayback(decoder, mode, defaultImageDamaged);
    if (!playback.usesCache) return playback;
    const state: ApngDecodeState = { transparent: false, damagedFrames: 0 };
    const frames: Uint8Array[] = [];
    for await (const frame of decoder.frames(state)) frames.push(frame);
    Object.defineProperty(playback, 'cachedFrames', { value: frames });
    Object.defineProperty(playback, 'cacheState', { value: state });
    return playback;
  }

  /**
   * Yields one pass. Cache mode yields the stored pictures; replay mode decodes the compressed input again.
   * The state is restarted for every pass in both modes.
   */
  async *frames(
    state: ApngDecodeState = { transparent: false, damagedFrames: 0 },
    opts: { reuse?: boolean } = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    if (this.cachedFrames) {
      state.transparent = this.cacheState!.transparent;
      state.damagedFrames = this.cacheState!.damagedFrames;
      yield* this.cachedFrames;
    } else if (!opts.reuse || this.replayWorkspaceBusy) {
      yield* this.decoder!.frames(state, opts);
    } else {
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
 * Decodes every frame of an APNG. Transparent pixels are composited onto `background` (sRGB, default white, the
 * usual page colour). Frame delays of 0 through 10 ms are played at 100 ms by common browsers, so they are raised
 * to 0.1 s; pass `clampDelays: false` to keep the encoded values (0 becomes 0.1 s regardless).
 *
 * This materialises every frame for library callers that ask for them. Node screening uses `ApngPlayback`: small
 * enough pictures are kept in a fixed-size cache, and larger ones are decoded again for each pass.
 */
export async function decodeApng(
  bytes: Uint8Array,
  opts: { background?: [number, number, number]; clampDelays?: boolean; maxDecodedBytes?: number } = {},
): Promise<ApngFrames> {
  const decoder = new ApngDecoder(bytes, opts);
  const defaultImageDamaged = await decoder.validateDefaultImage();
  const state: ApngDecodeState = { transparent: false, damagedFrames: 0 };
  const frames: Uint8Array[] = [];
  const maxDecodedBytes = opts.maxDecodedBytes ?? APNG_FRAME_CACHE_BYTES;
  const bytesPerFrame = decoder.width * decoder.height * 4;
  const framesToRead = Math.min(decoder.frameCount, Math.floor(maxDecodedBytes / bytesPerFrame));
  for await (const frame of decoder.frames(state, { limit: framesToRead })) frames.push(frame);
  const memoryLimited = frames.length < decoder.frameCount;
  const notes = [...decoder.notes];
  if (defaultImageDamaged) notes.push(DEFAULT_IMAGE_DAMAGED_NOTE);
  if (memoryLimited) {
    notes.push(`The animated PNG needs more than ${Math.floor(maxDecodedBytes / (1024 * 1024))} MiB of decoded picture memory. Only the first ${frames.length} of ${decoder.frameCount} frames were read, so the file is incomplete.`);
  }
  return {
    width: decoder.width,
    height: decoder.height,
    frames,
    delays: decoder.delays.slice(0, frames.length),
    numPlays: decoder.numPlays,
    delayClamped: decoder.delayClamped,
    transparent: state.transparent,
    truncated: decoder.truncated || memoryLimited || defaultImageDamaged,
    damagedFrames: state.damagedFrames,
    notes,
    memoryLimited,
  };
}

/** The warning when decoded-picture memory stops an APNG before every frame. */
export function memoryLimitedApngMessage(readFrames: number, frameCount: number): string {
  return `The animated PNG needs more than ${Math.floor(APNG_FRAME_CACHE_BYTES / (1024 * 1024))} MiB of decoded picture memory. Only the first ${readFrames} of ${frameCount} frames were read, so the file is incomplete.`;
}

/** The warning for a number of damaged APNG frames. */
export function damagedApngCountMessage(damagedFrames: number, frameCount: number): string {
  return `The picture data of ${damagedFrames} of ${frameCount} frames is damaged, so the file is incomplete.`;
}

/** The warning for an APNG with damaged frames, in the command line and on the web page. */
export function damagedApngMessage(apng: ApngFrames): string {
  return damagedApngCountMessage(apng.damagedFrames, apng.frames.length);
}

/** The number of full loops analysed for an APNG. numPlays is a count of whole plays, 0 for ever. */
export function apngPlaybackLoops(frameCount: number, total: number, numPlays: number, minSeconds = 6, minLoops = 2): number {
  return sharedAnimationPlaybackLoops(frameCount, total, numPlays, minSeconds, minLoops);
}

/**
 * Timestamps for analysing an APNG while looping (Understanding 2.3.1). A looping APNG is played for at least
 * `minLoops` full loops and at least `minSeconds`, so the last to first frame wrap is included. An APNG that plays
 * once is played once.
 */
export function loopApngFrames(
  apng: ApngFrames,
  minSeconds = 6,
  minLoops = 2,
): { frame: number; t: number }[] {
  return animationLoopTimestamps(apng.frames.length, apng.delays, apng.memoryLimited ? 1 : apng.numPlays, minSeconds, minLoops);
}
