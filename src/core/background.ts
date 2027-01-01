// Choosing between the two screens of a transparent animation.
import type { Report } from './types.ts';

const verdictRank = { pass: 0, warn: 1, fail: 2 } as const;

function darkBackgroundMessage(label: 'GIF' | 'APNG' | 'animated image', whiteOutcome: string, darkOutcome: string): string {
  return `This transparent ${label} ${whiteOutcome} over white but ${darkOutcome} over a dark background (#000000).`;
}

export const DARK_BACKGROUND_RULE_TEXT = darkBackgroundMessage('animated image', 'passes or does not fail', 'warns or fails');

/**
 * Returns the worse of the white and black-background reports, fail before warning before pass.
 * The report kept is annotated in one place so the command line and page make the same choice.
 */
export function selectBackgroundReport(white: Report, dark: Report, label: 'GIF' | 'APNG', commandLine = false): Report {
  const whiteWarnings = white.reasons.filter((x) => x.level === 'warn');
  const substantiveDarkWarning = dark.reasons.some((x) => x.level === 'warn' && x.code !== 'incomplete');
  const incompleteTie = dark.verdict === 'warn' && white.verdict === 'warn' &&
    whiteWarnings.length > 0 && whiteWarnings.every((x) => x.code === 'incomplete') && substantiveDarkWarning;
  if (verdictRank[dark.verdict] <= verdictRank[white.verdict] && !incompleteTie) {
    white.media.notes = white.media.notes.map((n) =>
      n.replace('were screened over white.', 'were screened over white and over #000000.'),
    );
    return white;
  }

  const level = dark.verdict === 'fail' ? 'fail' : 'warn';
  const index = dark.reasons.findIndex((x) => x.level === level);
  const basis = dark.reasons[index];
  const whiteOutcome = white.verdict === 'pass' ? 'passes' : 'does not fail';
  const darkOutcome = dark.verdict === 'fail' ? 'fails' : 'warns';
  dark.reasons.splice(index + 1, 0, {
    code: 'flash-on-dark-background',
    level,
    message:
      darkBackgroundMessage(label, whiteOutcome, darkOutcome) +
      (commandLine && dark.verdict === 'fail' ? ' If it is only ever shown on white, screen it on the command line with --background ffffff.' : ''),
    ...(basis && {
      start: basis.start,
      end: basis.end,
      peakFlashesPerSecond: basis.peakFlashesPerSecond,
      peakArea: basis.peakArea,
    }),
  });
  dark.media.notes.push(
    `Over white the ${label} ${white.verdict === 'pass' ? 'passed' : 'did not fail'}. This report is about the second screen, over #000000.`,
  );
  return dark;
}
