// Plain text rendering of a report, for terminals and logs.
import type { Report } from './types.ts';

export function fmtTime(s: number): string {
  // Rounded before it is split, so 59.996 s is a full minute and not 60.00 seconds.
  const hundredths = Math.round(s * 100);
  const m = Math.floor(hundredths / 6000);
  return `${m}:${((hundredths - m * 6000) / 100).toFixed(2).padStart(5, '0')}`;
}

const LABEL: Record<Report['verdict'], string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };

/** Smallest first-picture delay carried in a report; smaller encoder delays are ordinary and invisible. */
export const PRESENTATION_OFFSET_MIN_SECONDS = 0.1;

/** The one plain timing note a report carries when its screening clock starts after the file does. */
export function presentationOffsetNote(report: Report): string | null {
  if (report.presentationOffset === undefined || report.presentationOffset < PRESENTATION_OFFSET_MIN_SECONDS) return null;
  return `The picture starts ${report.presentationOffset.toFixed(2)} s into the file. Add that to this report's times to find them in a player.`;
}

export function formatText(report: Report, opts: { color?: boolean } = {}): string {
  const c = opts.color
    ? { fail: '\x1b[31m', warn: '\x1b[33m', pass: '\x1b[32m', dim: '\x1b[2m', off: '\x1b[0m' }
    : { fail: '', warn: '', pass: '', dim: '', off: '' };
  const m = report.media;
  const s = report.settings;
  const lines: string[] = [];
  lines.push(
    `${m.source}: ${m.width} x ${m.height}, ${m.duration.toFixed(2)} s, ${m.frames} frames at ${m.fps.toFixed(2)} fps`,
  );
  lines.push(
    `${c.dim}screened at ${s.display.width} x ${s.display.height} CSS px; area rule "${s.areaRule}": more than ` +
      `${s.areaLimit.toLocaleString('en-US')} CSS px flashing together in ${s.areaRule === 'frame' ? 'the frame' : `any 341 x 256 CSS px field (searched with a ${s.window.width} x ${s.window.height} window)`}${c.off}`,
  );
  if (s.crop) {
    lines.push(
      `${c.warn}crop only: the ${s.crop.width} x ${s.crop.height} rectangle at ${s.crop.x},${s.crop.y} of the ` +
        `${s.crop.frameWidth} x ${s.crop.frameHeight} shown picture was screened as the whole picture; a pass says nothing about the rest${c.off}`,
    );
  }
  const offsetNote = report.reasons.some((x) => x.start !== undefined) ? presentationOffsetNote(report) : null;
  if (offsetNote) lines.push(offsetNote);
  const partial = report.complete === false;
  lines.push(
    `${c[report.verdict]}${LABEL[report.verdict]}${c.off}  WCAG 2.2 SC 2.3.1 screen: ${report.wcag231 === 'fail' ? 'fails' : partial ? 'no failure in the part screened' : 'passes'}`,
  );
  if (partial) lines.push(`  ${c.warn}Not fully screened: part of the content was not read or was sampled too slowly (see the warnings).${c.off}`);
  const chan = (label: string, x: Report['general']) => {
    const rate = `${x.maxFlashesPerSecond}${x.rateIsMinimum ? ' or more' : ''}`;
    const area = x.maxAreaOverRate
      ? `; largest area flashing more than 3 times a second: ${x.maxAreaOverRate.toLocaleString('en-US')} CSS px (${Math.round(x.maxAreaRatio * 100)}% of the limit)`
      : '';
    const head = x.maxFlashesPerSecond > 0 ? `up to ${rate} a second over an area above the limit` : 'none over an area above the limit';
    return `  ${label}${head}${area}`;
  };
  lines.push(chan('general flashes: ', report.general));
  lines.push(chan('red flashes:     ', report.red));
  for (const x of report.reasons) {
    const when = x.start !== undefined && x.end !== undefined ? `${fmtTime(x.start)} to ${fmtTime(x.end)}  ` : '';
    const col = x.level === 'fail' ? c.fail : x.level === 'warn' ? c.warn : c.dim;
    lines.push(`  ${col}${x.level.padEnd(4)}${c.off}  ${when}${x.message}`);
  }
  for (const n of m.notes) lines.push(`  ${c.dim}note  ${n}${c.off}`);
  lines.push(`${c.dim}${report.disclaimer}${c.off}`);
  return lines.join('\n');
}
