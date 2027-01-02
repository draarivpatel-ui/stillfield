// Failure marker files for players and editors. Pure formatting, shared by the CLI and the web page.
import type { Reason, Report } from './types.ts';

export type MarkerFormat = 'srt' | 'edl';

/** Timing facts screening knows but the JSON report deliberately does not carry. */
export interface MarkerContext {
  /** One play of a looping GIF or APNG, seconds. */
  loopDuration?: number;
  /** True when screening really repeated that play. */
  looping?: boolean;
  /** Seconds from the file's own start to the first video picture. */
  presentationOffset?: number;
  /** False when the first decoded picture has no exact container time. */
  presentationOffsetKnown?: boolean;
}

const markerContexts = new WeakMap<Report, MarkerContext>();

export function setMarkerContext(report: Report, context: MarkerContext): void {
  markerContexts.set(report, context);
}

export function getMarkerContext(report: Report): MarkerContext | undefined {
  return markerContexts.get(report);
}

/** The format comes only from the filename ending, so a mistyped output is refused before screening starts. */
export function markerFormatForPath(path: string): MarkerFormat {
  const lower = path.toLowerCase();
  if (lower.endsWith('.srt')) return 'srt';
  if (lower.endsWith('.edl')) return 'edl';
  throw new Error('--markers needs a filename ending in .srt or .edl');
}

interface Entry {
  start: number;
  end: number;
  reasons: Reason[];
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

const INCOMPLETE_NOTE = 'Stillfield note: screen incomplete; markers cover only the part screened.';
const INCOMPLETE_SUFFIX = '; screen incomplete; markers cover only the part screened';
const TIMING_SUFFIX = ', counted from the first picture';

function timedFailures(report: Report): Reason[] {
  const timed = report.reasons
    .filter((r) => r.level === 'fail' && typeof r.start === 'number' && typeof r.end === 'number')
    .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  const direct = timed.filter((r) => r.code !== 'flash-on-dark-background');
  return direct.length ? direct : timed;
}

function sameSpanEntries(report: Report): Entry[] {
  const groups = new Map<string, Entry>();
  for (const reason of timedFailures(report)) {
    const key = `${reason.start!.toPrecision(15)}/${reason.end!.toPrecision(15)}`;
    const group = groups.get(key);
    if (group) group.reasons.push(reason);
    else groups.set(key, { start: reason.start!, end: reason.end!, reasons: [reason] });
  }
  return [...groups.values()].sort((a, b) => a.start - b.start);
}

function kindKey(entry: Entry): string {
  return [...new Set(entry.reasons.map((r) => r.code))].sort().join('\u0000');
}

/** After loop folding, join overlapping pieces only when they name the same kind or kinds of flash. */
function joinSameKindOverlaps(entries: Entry[]): Entry[] {
  const sorted = entries.map((x) => ({ ...x, reasons: [...x.reasons] })).sort((a, b) => a.start - b.start);
  const out: Entry[] = [];
  const latest = new Map<string, Entry>();
  for (const next of sorted) {
    const key = kindKey(next);
    const cur = latest.get(key);
    if (cur && next.start <= cur.end + 1e-6) {
      cur.end = Math.max(cur.end, next.end);
      for (const reason of next.reasons) if (!cur.reasons.includes(reason)) cur.reasons.push(reason);
    } else {
      out.push(next);
      latest.set(key, next);
    }
  }
  return out;
}

/** After loop folding, entries that would print the same millisecond span are one entry, whatever kind they name. */
function joinSameOutputSpans(entries: Entry[]): Entry[] {
  const groups = new Map<string, Entry>();
  for (const next of entries) {
    const key = `${Math.round(next.start * 1000)}/${Math.round(next.end * 1000)}`;
    const group = groups.get(key);
    if (group) {
      group.start = Math.min(group.start, next.start);
      group.end = Math.max(group.end, next.end);
      for (const reason of next.reasons) if (!group.reasons.includes(reason)) group.reasons.push(reason);
    } else {
      groups.set(key, { ...next, reasons: [...next.reasons] });
    }
  }
  return [...groups.values()].sort((a, b) => a.start - b.start);
}

const LOOP_EDGE_TOLERANCE = 0.002;

function foldEntry(entry: Entry, play: number): Entry[] {
  const length = Math.max(0, entry.end - entry.start);
  if (length >= play - LOOP_EDGE_TOLERANCE) return [{ ...entry, start: 0, end: play }];
  let start = ((entry.start % play) + play) % play;
  // GIF and APNG delays add up with floating point error. A start within a couple of milliseconds
  // of a seam is the same frame boundary, not a separate one millisecond cue.
  if (start < LOOP_EDGE_TOLERANCE || play - start < LOOP_EDGE_TOLERANCE) start = 0;
  const end = start + length;
  if (end <= play + LOOP_EDGE_TOLERANCE) return [{ ...entry, start, end: Math.min(play, end) }];
  return [
    { ...entry, start, end: play },
    { ...entry, start: 0, end: end - play },
  ];
}

function failureEntries(report: Report, context: MarkerContext = {}): Entry[] {
  let entries = sameSpanEntries(report);
  const play = context.loopDuration ?? 0;
  if (context.looping && play > 0) {
    entries = joinSameOutputSpans(joinSameKindOverlaps(entries.flatMap((entry) => foldEntry(entry, play))));
    entries = entries
      .map((entry) => ({ ...entry, start: Math.max(0, Math.min(entry.start, play)), end: Math.max(0, Math.min(entry.end, play)) }))
      .filter((entry) => entry.end >= entry.start);
  }
  return entries.sort((a, b) => a.start - b.start);
}

/** Entries whose starts fall in one EDL frame are one event: overlapping record times are not a valid EDL. */
function joinSameEdlStartFrames(entries: Entry[], rate: EdlRate): Entry[] {
  const groups = new Map<number, Entry>();
  for (const next of entries) {
    const frame = frameFloor(next.start, rate);
    const group = groups.get(frame);
    if (group) {
      group.end = Math.max(group.end, next.end);
      for (const reason of next.reasons) if (!group.reasons.includes(reason)) group.reasons.push(reason);
    } else {
      groups.set(frame, { ...next, reasons: [...next.reasons] });
    }
  }
  return [...groups.values()].sort((a, b) => frameFloor(a.start, rate) - frameFloor(b.start, rate));
}

function edlEntries(report: Report, context: MarkerContext): Entry[] {
  return joinSameEdlStartFrames(failureEntries(report, context), edlRate(report.media.fps));
}

/** The number of failure entries a marker file writes after same-span merging and loop folding. */
export function countFailureMarkers(report: Report, context: MarkerContext = getMarkerContext(report) ?? {}, format?: MarkerFormat): number {
  return format === 'edl' ? edlEntries(report, context).length : failureEntries(report, context).length;
}

function shortNumber(x: number): string {
  return String(Math.round(x * 100) / 100).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function peakRate(reasons: Reason[]): { rate: number; minimum: boolean } {
  const values = reasons.map((r) => r.peakFlashesPerSecond).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const rate = values.length ? Math.max(...values) : Number(/(\d+(?:\.\d+)?)/.exec(reasons[0]?.message ?? '')?.[1] ?? 3);
  const minimum = reasons.some((r) => / or more /.test(r.message));
  return { rate, minimum };
}

function rateText(rate: { rate: number; minimum: boolean }): string {
  return `${shortNumber(rate.rate)}${rate.minimum ? ' or more' : ''} a second`;
}

function failText(entry: Entry, looping: boolean, timingUncertain: boolean): string {
  const generalReasons = entry.reasons.filter((r) => r.code === 'general-flash');
  const redReasons = entry.reasons.filter((r) => r.code === 'red-flash');
  const general = generalReasons.length > 0;
  const red = redReasons.length > 0;
  let rates: string;
  if (general && red) {
    const generalRate = peakRate(generalReasons);
    const redRate = peakRate(redReasons);
    rates = generalRate.rate === redRate.rate
      ? `general and red flashes, ${rateText({ rate: generalRate.rate, minimum: generalRate.minimum || redRate.minimum })}`
      : `general flashes, ${rateText(generalRate)}; red flashes, ${rateText(redRate)}`;
  } else {
    const kind = general ? 'general flashes' : red ? 'red flashes' : 'flashes';
    const reasons = general ? generalReasons : red ? redReasons : entry.reasons;
    rates = `${kind}, ${rateText(peakRate(reasons))}`;
  }
  const loop = looping ? ' while looping' : '';
  const timing = timingUncertain ? TIMING_SUFFIX : '';
  return `Stillfield fail${loop}: ${rates} over a large area (limit 3)${timing}`;
}

function cues(report: Report, context: MarkerContext = {}, format: MarkerFormat = 'srt'): Cue[] {
  const out: Cue[] = [];
  const rate = edlRate(report.media.fps);
  const entries = format === 'edl' ? joinSameEdlStartFrames(failureEntries(report, context), rate) : failureEntries(report, context);
  const firstFrameFailure = entries.length && (format === 'edl' ? frameFloor(entries[0].start, rate) === 0 : entries[0].start < 1 / rate.real) ? 0 : -1;
  if (!report.complete && firstFrameFailure < 0) {
    const end = report.media.duration > 0 ? Math.min(1, report.media.duration) : 1;
    out.push({
      start: 0,
      end: Math.max(0.001, end),
      text: INCOMPLETE_NOTE,
      note: true,
    });
  }
  const looping = context.looping === true && (context.loopDuration ?? 0) > 0;
  const timingUncertain = format === 'srt' && report.media.kind === 'video' && context.presentationOffsetKnown === false;
  entries.forEach((entry, index) => {
    let text = failText(entry, looping, timingUncertain);
    if (!report.complete && index === firstFrameFailure) text += INCOMPLETE_SUFFIX;
    out.push({ start: Math.max(0, entry.start), end: Math.max(0, entry.end), text });
  });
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

function srtCues(items: Cue[], offset: number): string {
  if (!items.length) return '';
  return items
    .map((item, index) => {
      const cue = offset ? { ...item, start: item.start + offset, end: item.end + offset } : item;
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
  clock: boolean;
}

const EDL_RATES = [
  { real: 24000 / 1001, nominal: 24, drop: false, label: '23.976' },
  { real: 24, nominal: 24, drop: false, label: '24' },
  { real: 25, nominal: 25, drop: false, label: '25' },
  { real: 30000 / 1001, nominal: 30, drop: true, label: '29.97' },
  { real: 30, nominal: 30, drop: false, label: '30' },
  { real: 48000 / 1001, nominal: 48, drop: false, label: '47.952' },
  { real: 48, nominal: 48, drop: false, label: '48' },
  { real: 50, nominal: 50, drop: false, label: '50' },
  { real: 60000 / 1001, nominal: 60, drop: true, label: '59.94' },
  { real: 60, nominal: 60, drop: false, label: '60' },
];

function edlRate(fps: number): EdlRate {
  for (const rate of EDL_RATES) {
    if (Math.abs(fps - rate.real) < 0.01) return { ...rate, clock: false };
  }
  return { real: 30, nominal: 30, drop: false, label: '30', clock: true };
}

function frameNumber(seconds: number, rate: EdlRate): number {
  return seconds * rate.real;
}

/** Report times are whole milliseconds, so only half a millisecond of frame error can be report rounding. */
function reportedFrame(x: number, rate: EdlRate): number | null {
  const nearest = Math.round(x);
  return Math.abs(x - nearest) <= rate.real / 2000 + 1e-9 ? nearest : null;
}

function frameFloor(seconds: number, rate: EdlRate): number {
  const x = frameNumber(seconds, rate);
  return Math.max(0, reportedFrame(x, rate) ?? Math.floor(x));
}

function frameCeil(seconds: number, rate: EdlRate): number {
  const x = frameNumber(seconds, rate);
  return Math.max(0, reportedFrame(x, rate) ?? Math.ceil(x));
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

function timecode(frame: number, rate: EdlRate, hourOffset = 0): string {
  const labelled = rate.drop ? dropAdjusted(frame, rate.nominal) : frame;
  const ff = labelled % rate.nominal;
  const ss = Math.floor(labelled / rate.nominal) % 60;
  const mm = Math.floor(labelled / (rate.nominal * 60)) % 60;
  const hh = Math.floor(labelled / (rate.nominal * 3600)) + hourOffset;
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}${rate.drop ? ';' : ':'}${pad2(ff)}`;
}

function edlText(text: string): string {
  // Resolve's marker comment fields are separated by pipe characters, so pipes in file names or text cannot be kept.
  return oneLine(text).replace(/\|/g, '/');
}

function markerName(reasonText: string): string {
  const combined = /general and red flashes/i.test(reasonText);
  const general = /general flashes/i.test(reasonText);
  const red = /red flashes/i.test(reasonText);
  if (combined || (general && red)) return 'General and red flash failure';
  if (red) return 'Red flash failure';
  if (general) return 'General flash failure';
  return 'Flash failure';
}

function edlEvent(lines: string[], index: number, start: number, end: number, rate: EdlRate, text: string, color: 'Red' | 'Yellow', name: string): void {
  const duration = Math.max(1, end - start);
  const event = String(index).padStart(3, '0');
  const inPoint = timecode(start, rate, 1);
  const outPoint = timecode(start + 1, rate, 1);
  lines.push(`${event}  001      V     C        ${inPoint} ${outPoint} ${inPoint} ${outPoint}`);
  lines.push(`${edlText(text)} |C:ResolveColor${color} |M:${name} |D:${duration}`);
  lines.push('');
}

function edlEvents(items: Cue[], rate: EdlRate, fps: number): string {
  const start = timecode(0, rate, 1);
  const lines = [
    'TITLE: Stillfield failure markers',
    `FCM: ${rate.drop ? 'DROP FRAME' : 'NON-DROP FRAME'}`,
    `* Times start at ${start}, Resolve's usual timeline start; change it in Resolve by right-clicking the timeline in the Media Pool and choosing Timelines, Starting Timecode.`,
    rate.clock
      ? `* Frame rate: 30 fps timecode used as a clock; the media's rate is ${shortNumber(fps)} fps. Import into a 30 fps timeline.`
      : `* Frame rate: ${rate.label} fps. Import into a ${rate.label} fps${rate.drop ? ' drop frame' : ''} timeline.`,
  ];
  const failuresOnly = items.filter((x) => !x.note);
  if (!failuresOnly.length) lines.push('* No failure markers.');
  lines.push('');
  let index = 1;
  for (const note of items.filter((x) => x.note)) {
    edlEvent(lines, index++, 0, 1, rate, note.text, 'Yellow', 'Screen incomplete');
  }
  for (const cue of failuresOnly) {
    const startFrame = frameFloor(cue.start, rate);
    const endFrame = Math.max(startFrame + 1, frameCeil(cue.end, rate));
    edlEvent(lines, index++, startFrame, endFrame, rate, cue.text, 'Red', markerName(cue.text));
  }
  return lines.join('\n');
}

/** Render one report as a marker file. */
export function formatMarkers(report: Report, format: MarkerFormat, context: MarkerContext = getMarkerContext(report) ?? {}): string {
  const items = cues(report, context, format);
  if (format === 'srt') {
    const offset = context.presentationOffsetKnown === false ? 0 : Math.max(0, context.presentationOffset ?? 0);
    return srtCues(items, offset);
  }
  return edlEvents(items, edlRate(report.media.fps), report.media.fps);
}


const EXPORT_RATE_PATTERN = '\\d+(?:\\.\\d{1,2})?(?: or more)? a second';
const FAILURE_TEXT_PATTERN = new RegExp(
  '^Stillfield fail(?: while looping)?: (?:' +
    `(?:general flashes|red flashes|flashes), ${EXPORT_RATE_PATTERN}|` +
    `general and red flashes, ${EXPORT_RATE_PATTERN}|` +
    `general flashes, ${EXPORT_RATE_PATTERN}; red flashes, ${EXPORT_RATE_PATTERN}` +
  ') over a large area \\(limit 3\\)' +
  '(?:, counted from the first picture)?' +
  '(?:; screen incomplete; markers cover only the part screened)?$',
);

function exportedMarkerText(text: string): boolean {
  return text === INCOMPLETE_NOTE || FAILURE_TEXT_PATTERN.test(text);
}

function validSrtTimeLine(line: string): boolean {
  const m = /^(\d{2,}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2,}):(\d{2}):(\d{2}),(\d{3})$/.exec(line);
  if (!m) return false;
  const minute = (x: string) => Number(x) < 60;
  if (!minute(m[2]) || !minute(m[3]) || !minute(m[6]) || !minute(m[7])) return false;
  const at = (atHour: number) => {
    const h = Number(m[atHour]);
    const mm = Number(m[atHour + 1]);
    const ss = Number(m[atHour + 2]);
    const ms = Number(m[atHour + 3]);
    return ((h * 60 + mm) * 60 + ss) * 1000 + ms;
  };
  return at(1) < at(5);
}

function validSrtExport(text: string): boolean {
  if (!text.endsWith('\n\n')) return false;
  const blocks = text.slice(0, -2).split('\n\n');
  return blocks.every((block, index) => {
    const lines = block.split('\n');
    return lines.length === 3 && lines[0] === String(index + 1) && validSrtTimeLine(lines[1]) && exportedMarkerText(lines[2]);
  });
}

function parseTimecode(value: string, rate: EdlRate, hourOffset = 1): number | null {
  const m = /^(\d{2,}):(\d{2}):(\d{2})([:;])(\d{2})$/.exec(value);
  if (!m) return null;
  const hour = Number(m[1]);
  const minutePart = Number(m[2]);
  const second = Number(m[3]);
  const frame = Number(m[5]);
  if ((m[4] === ';') !== rate.drop || minutePart >= 60 || second >= 60 || frame >= rate.nominal) return null;
  const minute = (hour - hourOffset) * 60 + minutePart;
  if (minute < 0) return null;
  if (!rate.drop) return (minute * 60 + second) * rate.nominal + frame;
  const dropped = rate.nominal === 60 ? 4 : 2;
  if (minute % 10 !== 0 && second === 0 && frame < dropped) return null;
  return (minute * 60 + second) * rate.nominal + frame - dropped * (minute - Math.floor(minute / 10));
}

function edlIntro(lines: string[]): { rate: EdlRate; noFailures: boolean; next: number } | null {
  if (lines.length < 4 || lines[0] !== 'TITLE: Stillfield failure markers') return null;
  const drop = lines[1] === 'FCM: DROP FRAME' ? true : lines[1] === 'FCM: NON-DROP FRAME' ? false : null;
  if (drop === null) return null;
  let rate: EdlRate | null = null;
  for (const listed of EDL_RATES) {
    const line = `* Frame rate: ${listed.label} fps. Import into a ${listed.label} fps${listed.drop ? ' drop frame' : ''} timeline.`;
    if (listed.drop === drop && lines[3] === line) rate = { ...listed, clock: false };
  }
  const clock = /^\* Frame rate: 30 fps timecode used as a clock; the media's rate is (\d+(?:\.\d{1,2})?) fps\. Import into a 30 fps timeline\.$/.exec(lines[3]);
  // The printed rate is rounded, so a rate just outside a listed one can read as if it were inside.
  if (!rate && !drop && clock && shortNumber(Number(clock[1])) === clock[1]) rate = edlRate(0);
  if (!rate) return null;
  const start = timecode(0, rate, 1);
  const times = `* Times start at ${start}, Resolve's usual timeline start; change it in Resolve by right-clicking the timeline in the Media Pool and choosing Timelines, Starting Timecode.`;
  if (lines[2] !== times) return null;
  let next = 4;
  const noFailures = lines[next] === '* No failure markers.';
  if (noFailures) next++;
  return { rate, noFailures, next };
}

function validEdlEventComment(comment: string): { note: boolean; duration: number; startText: string } | null {
  const m = /^([^|]*) \|C:ResolveColor(Red|Yellow) \|M:([^|]+) \|D:([1-9]\d*)$/.exec(comment);
  if (!m) return null;
  const [, text, color, name, duration] = m;
  if (color === 'Yellow') {
    if (text !== INCOMPLETE_NOTE || name !== 'Screen incomplete') return null;
  } else if (!FAILURE_TEXT_PATTERN.test(text) || name !== markerName(text)) {
    return null;
  }
  return { note: color === 'Yellow', duration: Number(duration), startText: text };
}

function validEdlEvents(lines: string[], first: number, rate: EdlRate, noFailures: boolean): boolean {
  if (first === lines.length) return noFailures;
  if (lines[first] !== '' || first + 1 >= lines.length) return false;
  let at = first + 1;
  let eventNumber = 1;
  let failures = 0;
  let notes = 0;
  let lastStart = -1;
  while (at < lines.length) {
    const event = /^(\d{3,})  001      V     C        (\S+) (\S+) (\S+) (\S+)$/.exec(lines[at++]);
    if (!event || event[1] !== String(eventNumber).padStart(3, '0') || at >= lines.length) return false;
    const comment = validEdlEventComment(lines[at++]);
    if (!comment) return false;
    if (event[2] !== event[4] || event[3] !== event[5]) return false;
    const start = parseTimecode(event[2], rate);
    const out = parseTimecode(event[3], rate);
    if (start === null || out !== start + 1) return false;
    if (comment.note) {
      if (notes || failures || start !== 0 || comment.duration !== 1) return false;
      notes++;
    } else {
      // 0.9.0 and 0.9.1 wrote two events at one record in point; their files stay replaceable.
      if (start < lastStart) return false;
      failures++;
    }
    lastStart = start;
    eventNumber++;
    if (at < lines.length) {
      if (lines[at] !== '' || at + 1 >= lines.length) return false;
      at++;
    }
  }
  return (failures === 0) === noFailures;
}

function validEdlExport(text: string): boolean {
  if (!text.endsWith('\n')) return false;
  const lines = text.slice(0, -1).split('\n');
  const intro = edlIntro(lines);
  return intro !== null && validEdlEvents(lines, intro.next, intro.rate, intro.noFailures);
}

/** True only when the whole nonempty file has the exact structure this version writes. LF and CRLF lines both count. */
export function hasStillfieldMarkerForm(text: string, format: MarkerFormat): boolean {
  if (!text || text.startsWith('\uFEFF') || /\r(?!\n)/.test(text)) return false;
  const lineFeeds = (text.match(/\n/g) ?? []).length;
  const crlf = (text.match(/\r\n/g) ?? []).length;
  if (crlf && crlf !== lineFeeds) return false;
  const normalized = text.replace(/\r\n/g, '\n');
  return format === 'srt' ? validSrtExport(normalized) : validEdlExport(normalized);
}
