// Small independent APNG writer for tests. It writes PNG structure directly; the decoder never reads files it wrote itself in production.
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) for (const x of part) c = CRC_TABLE[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const typeBytes = new TextEncoder().encode(type);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32([typeBytes, data]));
  return out;
}

function u32(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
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

export interface ApngFrameSpec {
  width: number;
  height: number;
  x?: number;
  y?: number;
  delayNum?: number;
  delayDen?: number;
  disposeOp?: number;
  blendOp?: number;
  /** Straight alpha RGBA, width x height x 4. */
  data: Uint8Array;
  /** Split the compressed data into two data chunks. */
  split?: boolean;
}

function rgbaScanlines(width: number, height: number, data: Uint8Array): Uint8Array {
  if (data.length !== width * height * 4) throw new Error('RGBA frame data has the wrong length');
  const out = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    out[row] = 0;
    out.set(data.subarray(y * width * 4, (y + 1) * width * 4), row + 1);
  }
  return out;
}

export function solid(width: number, height: number, rgba: [number, number, number, number]): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let p = 0; p < out.length; p += 4) out.set(rgba, p);
  return out;
}

/**
 * Writes a valid RGBA8 APNG. With `separateDefault` the default image is a separate still image and every animation
 * frame is fdAT; otherwise the first frame is the default image, as many APNG writers produce.
 */
export function makeApngRgba(
  width: number,
  height: number,
  frames: ApngFrameSpec[],
  opts: { plays?: number; separateDefault?: boolean; defaultImage?: Uint8Array } = {},
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = new Uint8Array(8);
  const av = new DataView(actl.buffer);
  av.setUint32(0, frames.length);
  av.setUint32(4, opts.plays ?? 0);
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('acTL', actl),
  ];
  if (opts.separateDefault) {
    parts.push(pngChunk('IDAT', zlib.deflateSync(rgbaScanlines(width, height, opts.defaultImage ?? new Uint8Array(width * height * 4)))));
  }
  let sequence = 0;
  for (const [i, frame] of frames.entries()) {
    const ctl = new Uint8Array(26);
    const cv = new DataView(ctl.buffer);
    cv.setUint32(0, sequence++);
    cv.setUint32(4, frame.width);
    cv.setUint32(8, frame.height);
    cv.setUint32(12, frame.x ?? 0);
    cv.setUint32(16, frame.y ?? 0);
    cv.setUint16(20, frame.delayNum ?? 100);
    cv.setUint16(22, frame.delayDen ?? 1000);
    ctl[24] = frame.disposeOp ?? 0;
    ctl[25] = frame.blendOp ?? 0;
    parts.push(pngChunk('fcTL', ctl));
    const compressed = new Uint8Array(zlib.deflateSync(rgbaScanlines(frame.width, frame.height, frame.data)));
    const pieces = frame.split && compressed.length > 1
      ? [compressed.slice(0, Math.ceil(compressed.length / 2)), compressed.slice(Math.ceil(compressed.length / 2))]
      : [compressed];
    for (const piece of pieces) {
      if (!opts.separateDefault && i === 0) {
        parts.push(pngChunk('IDAT', piece));
      } else {
        const head = new Uint8Array(4);
        new DataView(head.buffer).setUint32(0, sequence++);
        parts.push(pngChunk('fdAT', concat([head, piece])));
      }
    }
  }
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

export interface CustomPngSpec {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  /** Complete inflated datastream, filter bytes included. */
  scanlines: Uint8Array;
  palette?: Uint8Array;
  transparency?: Uint8Array;
  interlace?: number;
  delayNum?: number;
  delayDen?: number;
}

/** Writes a one frame APNG in any PNG colour format, with its still image being the animation frame. */
export function makeOneFrameApng(spec: CustomPngSpec): Uint8Array {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, spec.width);
  iv.setUint32(4, spec.height);
  ihdr[8] = spec.bitDepth;
  ihdr[9] = spec.colorType;
  ihdr[12] = spec.interlace ?? 0;
  const actl = new Uint8Array(8);
  const av = new DataView(actl.buffer);
  av.setUint32(0, 1);
  av.setUint32(4, 0);
  const ctl = new Uint8Array(26);
  const cv = new DataView(ctl.buffer);
  cv.setUint32(4, spec.width);
  cv.setUint32(8, spec.height);
  cv.setUint16(20, spec.delayNum ?? 100);
  cv.setUint16(22, spec.delayDen ?? 1000);
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (spec.palette) parts.push(pngChunk('PLTE', spec.palette));
  if (spec.transparency) parts.push(pngChunk('tRNS', spec.transparency));
  parts.push(
    pngChunk('acTL', actl),
    pngChunk('fcTL', ctl),
    pngChunk('IDAT', zlib.deflateSync(spec.scanlines)),
    pngChunk('IEND', new Uint8Array(0)),
  );
  return concat(parts);
}

/** Packs one row of sample values (not bytes for depth 16) most significant bit first, as PNG does. */
export function packSamples(samples: number[], bitDepth: number): Uint8Array {
  if (bitDepth === 8) return new Uint8Array(samples);
  if (bitDepth === 16) {
    const out = new Uint8Array(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      out[i * 2] = samples[i] >> 8;
      out[i * 2 + 1] = samples[i] & 255;
    }
    return out;
  }
  const out = new Uint8Array(Math.ceil((samples.length * bitDepth) / 8));
  for (let i = 0; i < samples.length; i++) {
    const bit = i * bitDepth;
    const shift = 8 - bitDepth - (bit & 7);
    out[bit >> 3] |= samples[i] << shift;
  }
  return out;
}

/** Inflated non-interlaced scanlines for rows packed with packSamples. */
export function scanlines(rows: Uint8Array[]): Uint8Array {
  return concat(rows.map((row) => concat([new Uint8Array([0]), row])));
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 2, 4],
  [0, 2, 1, 2],
  [1, 0, 1, 2],
  [0, 1, 1, 1],
] as const;

/** Inflated Adam7 scanlines for an RGBA8 picture. */
export function adam7Rgba(width: number, height: number, data: Uint8Array): Uint8Array {
  const rows: Uint8Array[] = [];
  for (const [x0, y0, xs, ys] of ADAM7) {
    const pw = width > x0 ? Math.ceil((width - x0) / xs) : 0;
    const ph = height > y0 ? Math.ceil((height - y0) / ys) : 0;
    for (let py = 0; py < ph; py++) {
      const row = new Uint8Array(1 + pw * 4);
      for (let px = 0; px < pw; px++) {
        const x = x0 + px * xs;
        const y = y0 + py * ys;
        row.set(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4), 1 + px * 4);
      }
      rows.push(row);
    }
  }
  return concat(rows);
}
