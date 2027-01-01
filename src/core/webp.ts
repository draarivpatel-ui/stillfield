// RIFF WebP animation structure. This reads container metadata only; it never decodes a picture.
export type WebpAnimationState = 'not-webp' | 'still' | 'animated' | 'uncertain';

export const ANIMATED_WEBP_NOT_CHECKED = 'Animated WebP is not checked yet, so this file was not checked.';
export const UNCERTAIN_WEBP_NOT_CHECKED = 'This WebP is cut short or its animation header is inconsistent, so this file was not checked.';

export function webpNotCheckedMessage(state: WebpAnimationState): string {
  return state === 'animated' ? ANIMATED_WEBP_NOT_CHECKED : UNCERTAIN_WEBP_NOT_CHECKED;
}

export function isWebp(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP';
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * Classifies the animation structure of whole WebP bytes. `uncertain` is the cautious answer for a cut file or one
 * whose extended header and animation chunks disagree; it makes no claim that the picture is still.
 */
export function webpAnimationState(bytes: Uint8Array): WebpAnimationState {
  if (!isWebp(bytes)) return 'not-webp';
  const riffEnd = 8 + u32(bytes, 4);
  const end = Math.min(bytes.length, riffEnd);
  let truncated = bytes.length < riffEnd;
  let inconsistent = riffEnd < 20;
  let vp8x = false;
  let animationFlag = false;
  let anim = false;
  let anmf = false;
  let p = 12;
  while (p + 8 <= end) {
    const type = ascii(bytes, p, 4);
    const size = u32(bytes, p + 4);
    const payload = p + 8;
    const payloadEnd = payload + size;
    const paddedEnd = payloadEnd + (size & 1);
    if (type === 'VP8X') {
      vp8x = true;
      if (payload < bytes.length) animationFlag = (bytes[payload] & 0x02) !== 0;
      if (size !== 10 || payload + Math.min(size, 10) > bytes.length) inconsistent = true;
    } else if (type === 'ANIM') {
      anim = true;
      if (size !== 6) inconsistent = true;
    } else if (type === 'ANMF') {
      anmf = true;
      if (size < 16) inconsistent = true;
    }
    if (payloadEnd > end || paddedEnd > end) {
      // Some writers leave the one padding byte after a final odd-sized chunk out of the RIFF size. The byte is
      // physically there and dwebp accepts the picture, so tolerate exactly that off-by-one end.
      const onlyFinalPaddingUncounted = payloadEnd === end && paddedEnd === end + 1 && bytes.length > end;
      if (!onlyFinalPaddingUncounted) truncated = true;
      break;
    }
    p = paddedEnd;
  }
  if (animationFlag !== anim) inconsistent = true;
  if (anim && !vp8x) inconsistent = true;
  if (anmf && !anim) inconsistent = true;
  if (truncated || inconsistent) return 'uncertain';
  return animationFlag && anim ? 'animated' : 'still';
}
