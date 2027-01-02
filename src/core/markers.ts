// Failure marker files for players and editors. Pure formatting, shared by the CLI and the web page.
import type { Reason, Report } from './types.ts';

export type MarkerFormat = 'srt' | 'edl';

/** The format comes only from the filename ending, so a mistyped output is refused before screening starts. */
export function markerFormatForPath(path: string): MarkerFormat {
  const lower = path.toLowerCase();
  if (lower.endsWith('.srt')) return 'srt';
  if (lower.endsWith('.edl')) return 'edl';
  throw new Error('--markers needs a filename ending in .srt or .edl');
}

interface Cue {
  start: number;
  end: number;
  text: string;
  note?: boolean;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function failures(report: Report): Reason[] {
  return report.reasons
    .filter((r) => r.level === 'fail' && typeof r.start === 'number' && typeof r.end === 'number')
    .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
}

function cues(reports: Report[]): Cue[] {
  const many = reports.length > 1;
  const out: Cue[] = [];
  for (const report of reports) {
    const prefix = many ? `${oneLine(report.media.source)}: ` : '';
    if (!report.complete) {
      const end = report.media.duration > 0 ? Math.min(1, report.media.duration) : 1;
      out.push({
        start: 0,
        end: Math.max(0.001, end),
        text: `${prefix}Stillfield note: this screening is not complete; markers cover only the part screened.`,
        note: true,
      });
    }
    for (const reason of failures(report)) {
      const end = report.media.duration > 0 ? Math.min(reason.end!, report.media.duration) : reason.end!;
      out.push({ start: Math.max(0, reason.start!), end: Math.max(0, end), text: `${prefix}${oneLine(reason.message)}` });
    }
  }
  return out;
}

function srtStamp(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(total / 3600000);
  const minutes = Math.floor((total - hours * 3600000) / 60000);
  const sec = Math.floor((total - hours * 3600000 - minutes * 60000) / 1000);
  const ms = total % 1000;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(hours)}:${two(minutes)}:${two(sec)},${String(ms).padStart(3, '0')}`;
}

function srtCues(items: Cue[]): string {
  if (!items.length) return '';
  return items
    .map((cue, index) => {
      let start = Math.max(0, Math.round(cue.start * 1000));
      let end = Math.max(0, Math.round(cue.end * 1000));
      if (end <= start) end = start + 1;
      return `${index + 1}\n${srtStamp(start / 1000)} --> ${srtStamp(end / 1000)}\n${cue.text}`;
    })
    .join('\n\n') + '\n\n';
}

interface EdlRate {
  /** Real frames a second used to turn seconds into a frame count. */
  real: number;
  /** Number labels counted in one nominal second of timecode. */
  nominal: number;
  drop: boolean;
  label: string;
  approximate: boolean;
}

function edlRate(fps: number): EdlRate {
  const ntsc = [
    { real: 24000 / 1001, nominal: 24, label: '23.976' },
    { real: 30000 / 1001, nominal: 30, label: '29.97' },
    { real: 60000 / 1001, nominal: 60, label: '59.94' },
  ];
  for (const rate of ntsc) {
    if (Math.abs(fps - rate.real) < 0.01) {
      return { ...rate, drop: rate.nominal !== 24, approximate: false };
    }
  }
  const nominal = Math.max(1, Math.min(120, Math.round(fps || 30)));
  const label = String(nominal);
  return { real: nominal, nominal, drop: false, label, approximate: Math.abs(fps - nominal) >= 0.001 };
}

function frameNumber(seconds: number, rate: EdlRate): number {
  return seconds * rate.real;
}

/** Report times are milliseconds, so a true frame boundary can land a few hundredths of a frame away. */
function nearWholeFrame(x: number): number | null {
  const nearest = Math.round(x);
  return Math.abs(x - nearest) < 0.1 ? nearest : null;
}

function frameFloor(seconds: number, rate: EdlRate): number {
  const x = frameNumber(seconds, rate);
  return Math.max(0, nearWholeFrame(x) ?? Math.floor(x));
}

function frameCeil(seconds: number, rate: EdlRate): number {
  const x = frameNumber(seconds, rate);
  return Math.max(0, nearWholeFrame(x) ?? Math.ceil(x));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Convert a real frame count into the displayed label. Drop frame skips labels; no picture is skipped. */
function dropAdjusted(frame: number, nominal: number): number {
  const drop = nominal === 60 ? 4 : 2;
  const perTenMinutes = nominal === 60 ? 35964 : 17982;
  const tens = Math.floor(frame / perTenMinutes);
  const rest = frame % perTenMinutes;
  const perMinute = Math.floor(perTenMinutes / 10);
  return frame + 9 * drop * tens + drop * Math.trunc((rest - drop) / perMinute);
}

function timecode(frame: number, rate: EdlRate): string {
  const labelled = rate.drop ? dropAdjusted(frame, rate.nominal) : frame;
  const ff = labelled % rate.nominal;
  const ss = Math.floor(labelled / rate.nominal) % 60;
  const mm = Math.floor(labelled / (rate.nominal * 60)) % 60;
  const hh = Math.floor(labelled / (rate.nominal * 3600));
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}${rate.drop ? ';' : ':'}${pad2(ff)}`;
}

function edlText(text: string): string {
  // Resolve's marker comment fields are separated by pipe characters, so pipes in file names or text cannot be kept.
  return oneLine(text).replace(/\|/g, '/');
}

function markerName(reasonText: string): string {
  if (/red flashes/i.test(reasonText)) return 'Red flash failure';
  if (/general \(luminance\) flashes/i.test(reasonText)) return 'General flash failure';
  return 'Flash failure';
}

function edlEvents(items: Cue[], rate: EdlRate): string {
  const zero = timecode(0, rate);
  const approx = rate.approximate ? ` (the nearest whole frame rate to the media's rate)` : '';
  const lines = [
    'TITLE: Stillfield failure markers',
    `FCM: ${rate.drop ? 'DROP FRAME' : 'NON-DROP FRAME'}`,
    `* Frame rate: ${rate.label} fps${approx}. Import into a ${rate.label} fps${rate.drop ? ' drop frame' : ''} timeline whose start timecode is ${zero}.`,
  ];
  const itemsWithNotes = items.filter((x) => x.note);
  if (itemsWithNotes.length) {
    for (const note of itemsWithNotes) {
      const text = edlText(note.text).replace(
        'Stillfield note: this screening is not complete; markers cover only the part screened.',
        'Incomplete screening: markers cover only the part screened.',
      );
      lines.push(`* ${text}`);
    }
  }
  const failuresOnly = items.filter((x) => !x.note);
  if (!failuresOnly.length) lines.push('* No failure markers.');
  lines.push('');
  failuresOnly.forEach((cue, index) => {
    const start = frameFloor(cue.start, rate);
    const end = Math.max(start + 1, frameCeil(cue.end, rate));
    const duration = Math.max(1, end - start);
    const event = String(index + 1).padStart(3, '0');
    const inPoint = timecode(start, rate);
    const outPoint = timecode(start + 1, rate);
    lines.push(`${event}  001      V     C        ${inPoint} ${outPoint} ${inPoint} ${outPoint}`);
    lines.push(`${edlText(cue.text)} |C:ResolveColorRed |M:${markerName(cue.text)} |D:${duration}`);
    lines.push('');
  });
  return lines.join('\n');
}

/** Render one or more reports as a marker file. Reports are kept in input order; several inputs prefix text with the source. */
export function formatMarkers(reports: Report[], format: MarkerFormat): string {
  const items = cues(reports);
  if (format === 'srt') return srtCues(items);
  return edlEvents(items, edlRate(reports[0]?.media.fps ?? 30));
}
