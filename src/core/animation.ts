// Loop sequencing shared by GIF and APNG screening in the command line and on the web page. No Node APIs are used.

/** The number of full plays screened. `plays` is 0 for ever, otherwise a finite number of whole plays. */
export function animationPlaybackLoops(frameCount: number, total: number, plays: number, minSeconds = 6, minLoops = 2): number {
  if (frameCount < 2) return 1;
  const wanted = Math.max(minLoops, Math.ceil(minSeconds / Math.max(total, 1e-3)));
  return plays === 0 ? wanted : Math.min(plays, wanted);
}

/**
 * Timestamps for analysing an animated image while looping (Understanding 2.3.1). A looping image is played for at
 * least `minLoops` full loops and at least `minSeconds`, so the last to first frame wrap is included. One that plays
 * once is played once. The final marker holds the last frame just before its end, so its display time is counted.
 */
export function animationLoopTimestamps(
  frameCount: number,
  delays: number[],
  plays: number,
  minSeconds = 6,
  minLoops = 2,
): { frame: number; t: number }[] {
  const total = delays.reduce((a, b) => a + b, 0);
  const loops = animationPlaybackLoops(frameCount, total, plays, minSeconds, minLoops);
  const out: { frame: number; t: number }[] = [];
  let t = 0;
  for (let l = 0; l < loops; l++) {
    for (let i = 0; i < frameCount; i++) {
      out.push({ frame: i, t });
      t += delays[i];
    }
  }
  if (frameCount > 1) out.push({ frame: frameCount - 1, t: t - 1e-3 });
  return out;
}
