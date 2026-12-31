// What a screen shows for the pixels ffmpeg hands over: HDR and wide gamut colours as sRGB, transparent pixels over a
// background. SPEC.md section 6.
import { LINEAR_TO_SRGB_4096, luminance8, srgbToLinear } from '../core/color.ts';

/** Composites RGBA over a background colour; returns RGB and whether any pixel was not opaque. */
export function flatten(rgba: Uint8Array, bg: [number, number, number]): { rgb: Uint8Array; transparent: boolean } {
  const rgb = new Uint8Array((rgba.length / 4) * 3);
  let transparent = false;
  for (let p = 0, q = 0; p < rgba.length; p += 4, q += 3) {
    const a = rgba[p + 3];
    if (a === 255) {
      rgb[q] = rgba[p];
      rgb[q + 1] = rgba[p + 1];
      rgb[q + 2] = rgba[p + 2];
    } else {
      transparent = true;
      // straight alpha over the background, in sRGB values as browsers composite images
      rgb[q] = Math.round((rgba[p] * a + bg[0] * (255 - a)) / 255);
      rgb[q + 1] = Math.round((rgba[p + 1] * a + bg[1] * (255 - a)) / 255);
      rgb[q + 2] = Math.round((rgba[p + 2] * a + bg[2] * (255 - a)) / 255);
    }
  }
  return { rgb, transparent };
}

/** HDR reference white (ITU-R BT.2408): what SDR white is shown at, so it stands for relative luminance 1.0. */
export const HDR_WHITE_NITS = 203;
/** HLG is scene light; BT.2100 shows it on a 1000 cd/m2 display with a system gamma of 1.2. */
const HLG_PEAK_NITS = 1000;
const HLG_GAMMA = 1.2;

/** SMPTE ST 2084 (PQ) signal to cd/m2. */
function pqToNits(v: number): number {
  const p = Math.pow(v, 1 / 78.84375);
  return 10000 * Math.pow(Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p), 1 / 0.1593017578125);
}

/** ARIB STD-B67 (HLG) signal to scene light, 0 to 1. */
function hlgToScene(v: number): number {
  return v <= 0.5 ? (v * v) / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12;
}

/** Linear light to linear sRGB, rows for R, G and B (ITU-R BT.2087 for BT.2020; Display P3 has the same white, D65). */
const TO_SRGB = {
  bt2020: [1.6605, -0.5876, -0.0728, -0.1246, 1.1329, -0.0083, -0.0182, -0.1006, 1.1187],
  p3: [1.2249, -0.2247, 0, -0.0421, 1.0421, 0, -0.0196, -0.0786, 1.0983],
};

/**
 * Light of an HDR pixel in steps of the BT.1702 flash rule, 0.1 a step: 20 cd/m2 up to 160 cd/m2, and a Michelson
 * contrast of 1/17 (a ratio of 18 to 16) above.
 */
export function flashSteps(nits: number): number {
  return nits < 160 ? nits / 200 : 0.8 + (0.1 * Math.log(nits / 160)) / Math.log(18 / 16);
}

export interface Shown {
  /** 8 bit sRGB, in the channels handed in. */
  rgb: Uint8Array;
  /** HDR only: flashSteps of every pixel. */
  steps?: Float32Array;
}

/**
 * Turns 16 bit RGB or RGBA (`channels`) into 8 bit sRGB, or null when the video is already sRGB like. PQ and HLG are
 * decoded to the light they stand for with HDR reference white as 1.0; brighter light and colours outside sRGB are
 * clipped, as on an SDR screen; `steps` keeps the bright light for the HDR rule. Read as if they were sRGB, a saturated red would look pale and a flash of midtones flat.
 */
export function srgbConverter(transfer: string, primaries: string, background: [number, number, number] = [255, 255, 255]): ((data: Uint16Array, channels: 3 | 4) => Shown) | null {
  const hlg = transfer === 'arib-std-b67';
  const pq = transfer === 'smpte2084';
  const p3 = primaries === 'smpte432';
  if (!hlg && !pq && !p3 && primaries !== 'bt2020') return null;
  const m = p3 ? TO_SRGB.p3 : TO_SRGB.bt2020; // HDR that names no primaries is BT.2020 (BT.2100)
  const [wr, wg, wb] = p3 ? [0.229, 0.6917, 0.0793] : [0.2627, 0.678, 0.0593];
  const backgroundNits = HDR_WHITE_NITS * luminance8(background[0], background[1], background[2]);
  const linear = new Float32Array(4096);
  for (let i = 0; i < 4096; i++) {
    const v = i / 4095;
    linear[i] = pq ? pqToNits(v) / HDR_WHITE_NITS : hlg ? hlgToScene(v) : srgbToLinear(v * 255);
  }
  const encode = (l: number) => LINEAR_TO_SRGB_4096[l <= 0 ? 0 : l >= 1 ? 4096 : Math.round(l * 4096)];
  return (data, channels) => {
    const rgb = new Uint8Array(data.length);
    const steps = hlg || pq ? new Float32Array(data.length / channels) : undefined;
    for (let p = 0, i = 0; p < data.length; p += channels, i++) {
      let r = linear[data[p] >> 4];
      let g = linear[data[p + 1] >> 4];
      let b = linear[data[p + 2] >> 4];
      let y = steps ? wr * r + wg * g + wb * b : 0;
      if (hlg) {
        const k = (HLG_PEAK_NITS / HDR_WHITE_NITS) * Math.pow(y, HLG_GAMMA - 1);
        r *= k;
        g *= k;
        b *= k;
        y *= k;
      }
      if (steps) {
        const sourceNits = y * HDR_WHITE_NITS;
        // Only the light that can be seen counts. Alpha blends linear light over the same background
        // used for the sRGB pixels; an exactly opaque pixel is bit for bit the old answer.
        const a = channels === 4 ? (data[p + 3] >> 8) / 255 : 1;
        const shownNits = a === 1 ? sourceNits : a * sourceNits + (1 - a) * backgroundNits;
        steps[i] = flashSteps(shownNits);
      }
      rgb[p] = encode(m[0] * r + m[1] * g + m[2] * b);
      rgb[p + 1] = encode(m[3] * r + m[4] * g + m[5] * b);
      rgb[p + 2] = encode(m[6] * r + m[7] * g + m[8] * b);
      if (channels === 4) rgb[p + 3] = data[p + 3] >> 8;
    }
    return { rgb, steps };
  };
}
