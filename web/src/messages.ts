// Messages the page shows about a video's frame rate, shared with the tests.

export interface RateInfo {
  /** Typical frame rate (from the median frame duration), or 0 when the file gives frame times but no positive frame duration. */
  fps: number;
  /** Fastest rate held for 3 frames in a row, or by 3 short frames within a second. */
  maxFps: number;
}

/**
 * How the page names the video's own frame rate in the sampling warning. A maxFps far above the
 * typical rate is often a join of two clips and not a rate anybody sees, but it can be a real fast
 * part. The text is true for both, without a number such as 12288.
 */
export function ownRateText(rate: RateInfo): string {
  if (rate.maxFps > rate.fps * 8) return `a changing frame rate, mostly ${rate.fps.toFixed(2)} frames a second with some far shorter frames,`;
  if (rate.maxFps > rate.fps * 1.001) return `up to ${rate.maxFps.toFixed(2)} frames a second (its frame rate)`;
  return `${rate.fps.toFixed(2)} frames a second (its frame rate)`;
}
