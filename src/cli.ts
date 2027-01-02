#!/usr/bin/env node
// Stillfield command line. Exit codes: 0 no failure found, 1 a failure (or a warning with --strict), 2 could not run
// (or could not read the whole file and found no failure in the part it read).
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatText } from './core/format.ts';
import { countFailureMarkers, formatMarkers, getMarkerContext, markerFormatForPath, setMarkerContext, type MarkerFormat } from './core/markers.ts';
import { VERSION } from './core/analyzer.ts';
import type { AreaRule, NotScreened, Report } from './core/types.ts';
import { ToolMissingError } from './node/ffmpeg.ts';
import { defaultFixPath, fix, measurePresentationOffset, notScreenedResult, sameFile, toSarif } from './node/screen.ts';
import { screenMany } from './node/screen-many.ts';
import { parseCrop } from './node/crop.ts';
import { cropInputError, isApng, isMediaAddress, isUrl, parseDisplay, pngFiles, readPngFile } from './node/sources.ts';

const HELP = `stillfield ${VERSION}
Screens video, GIFs, animated PNGs, PNG sequences and web pages for flashing over the WCAG 2.2 SC 2.3.1 thresholds.
It screens; it does not certify. Not medical advice.

Usage
  stillfield <file-or-url>... [options]

Input
  video (any format ffmpeg reads), .gif, .png or .apng (animated PNG), a folder of .png frames, an http(s) URL or a local .html file

Options
  --json                 print reports as JSON (stillfield/report@1; inputs not screened use stillfield/not-screened@1)
  --sarif <file>         also write SARIF 2.1.0 results ("-" for stdout)
  --out <file>           also write the JSON report to a file
  --markers <file>       also write failure stretches as .srt subtitles or a DaVinci Resolve .edl marker file;
                         with several inputs, out.srt becomes out.1.<input name>.srt, out.2.<input name>.srt and so on
  --timeline             include the per frame timeline in JSON output
  --display <WxH>        size the content is shown at, CSS px; or native, fullscreen, auto (default auto:
                         video full screen at 1024x768, GIFs and images at their own size, pages 1024x768)
  --crop <part>          screen only part of a file as the whole picture: 9:16 for a centred crop of that shape,
                         or WIDTHxHEIGHT+X+Y in pixels of the shown picture (not pages, not with --fix)
  --area <rule>          wcag (default, 25% of any 341x256 field), understanding (87,296 CSS px), frame (25% of frame)
  --fix                  write a reduced flash version (video or GIF) and screen the written file again
  --fix-out <file>       where --fix writes it (default <name>.reduced.mp4 or .gif next to the input; one input only)
  --fps <n>              frame rate for PNG folders and web pages (default 30)
  --duration <s>         seconds to record a web page (default 10)
  --max-seconds <n>      screen at most this many seconds of a video (not with --fix); a partial screen is incomplete
  --settle <s>           seconds to let a web page settle first (default 1)
  --no-loop              screen a GIF or APNG once instead of looping it
  --background <hex>     colour behind transparent pixels (default ffffff; a GIF or APNG that passes is checked over 000000 too)
  --red-floor <n>        linear R+G+B under which colours count as black for the red test (default 0.01)
  --strict               exit 1 on warnings too
  --no-color             plain text
  -q, --quiet            print only the verdict line (with --fix, for both files)
  -h, --help             this help
  -v, --version          version

Exit codes: 0 no failure found, 1 failure found (or warning with --strict), 2 could not run, or could not read
the whole file (truncated or damaged) and found no failure in the part it read.`;

function hex(s: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(s);
  if (!m) throw new Error(`--background must be a hex colour like ffffff (got "${s}")`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function num(name: string, v: string | undefined, positive = false): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) {
    throw new Error(`--${name} must be a ${positive ? 'positive' : 'non negative'} number (got "${v}")`);
  }
  return n;
}

// New outputs have no inode yet. Resolve their containing folders and
// follow any dangling links before comparing the names we plan to create.
function destination(path: string): string {
  const seen = new Set<string>();
  while (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    if (seen.has(path)) throw new Error(`circular output link: ${path}`);
    seen.add(path);
    path = resolve(realFolder(path), readlinkSync(path));
  }
  return join(realFolder(path), basename(path));
}

/** The folder of a path without links. One that does not exist is reported later, for its own input only. */
function realFolder(path: string): string {
  const folder = dirname(path);
  return existsSync(folder) ? realpathSync.native(folder) : resolve(folder);
}

/** Name one output in a batch. The positional number keeps same-named inputs from sharing a path. */
function markerOutputPath(given: string, input: string, index: number, count: number): string {
  if (count === 1) return given;
  const ext = given.slice(-4);
  return `${given.slice(0, -4)}.${index + 1}.${markerInputLabel(input)}${ext}`;
}

function markerInputLabel(input: string): string {
  let name = '';
  if (isUrl(input)) {
    try {
      const url = new URL(input);
      name = basename(decodeURIComponent(url.pathname)) || url.hostname;
    } catch {
      name = 'page';
    }
  } else {
    name = basename(input);
  }
  name = name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._ -]+/g, '_').trim();
  return name || 'input';
}

function stillfieldSrt(text: string): boolean {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split(/\n{2,}/).filter((x) => x.trim());
  if (!blocks.length) return false;
  return blocks.every((block) => {
    const lines = block.split('\n');
    const time = lines.findIndex((line) => line.includes('-->'));
    if (time < 0) return false;
    const words = lines.slice(time + 1).filter((line) => line.trim());
    return words.length > 0 && words[0].startsWith('Stillfield');
  });
}

function assertReusableMarkerFile(path: string, format: MarkerFormat): void {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new Error(`refusing to overwrite ${path}; it is not a Stillfield marker file`);
  const text = readFileSync(path, 'utf8');
  if (!text.length) return;
  const ours = format === 'edl'
    ? text.replace(/^\uFEFF/, '').split(/\r?\n/).includes('TITLE: Stillfield failure markers')
    : stillfieldSrt(text);
  if (!ours) throw new Error(`refusing to overwrite ${path}; it is not empty or a Stillfield marker file`);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals: inputs } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      sarif: { type: 'string' },
      out: { type: 'string' },
      markers: { type: 'string' },
      timeline: { type: 'boolean' },
      display: { type: 'string' },
      viewport: { type: 'string' },
      crop: { type: 'string' },
      area: { type: 'string' },
      fix: { type: 'boolean' },
      'fix-out': { type: 'string' },
      fps: { type: 'string' },
      duration: { type: 'string' },
      'max-seconds': { type: 'string' },
      settle: { type: 'string' },
      'no-loop': { type: 'boolean' },
      background: { type: 'string' },
      'red-floor': { type: 'string' },
      strict: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.fix && values['max-seconds'] !== undefined) throw new Error('--max-seconds cannot be used with --fix');
  const fixOut = values['fix-out'];
  if (values.out === '') throw new Error('--out needs a filename, such as --out report.json');
  if (values.markers === '') throw new Error('--markers needs a filename ending in .srt or .edl');
  const markerFormat: MarkerFormat | undefined = values.markers === undefined ? undefined : markerFormatForPath(values.markers);
  if (values.sarif === '') throw new Error('--sarif needs a filename, such as --sarif report.sarif, or - for stdout');
  if (!inputs.length) {
    console.error(HELP);
    return 2;
  }
  const sarifStdout = values.sarif === '-';
  if (values.json && sarifStdout) {
    throw new Error('--json and --sarif - both write to stdout; write SARIF to a file when using --json');
  }
  const area = (values.area ?? 'wcag') as AreaRule;
  if (!['wcag', 'understanding', 'frame'].includes(area)) throw new Error(`--area must be wcag, understanding or frame`);
  const crop = values.crop === undefined ? undefined : parseCrop(values.crop);
  if (crop && values.fix) throw new Error('--crop cannot be used with --fix; crop a copy first, then repair that file');
  const cropMediaAddress = inputs.find((input) => isMediaAddress(input));
  if (crop && cropMediaAddress) throw new Error(cropInputError(cropMediaAddress));
  if (crop && inputs.some((input) => isUrl(input) || /\.html?$/i.test(input))) {
    throw new Error(cropInputError(inputs.find((input) => isUrl(input) || /\.html?$/i.test(input))!));
  }
  if (fixOut !== undefined && !values.fix) throw new Error('--fix-out only names the file; add --fix to write it');
  if (values.fix && fixOut && inputs.length > 1) {
    throw new Error('--fix-out names one file; with several inputs leave it out (each gets <name>.reduced next to it)');
  }
  // A glob can include an earlier export. Check the whole batch before the
  // first write, while every input still names the file the user supplied.
  const reserved = inputs.filter((input) => !isUrl(input));
  const outputs = values.fix ? reserved.map((input) => fixOut ?? defaultFixPath(input)) : [];
  // A local page can be given as a file URL. It is still an input even
  // when --fix rejects it and the command writes an empty report.
  for (const input of inputs) {
    if (!/^file:\/\//i.test(input)) continue;
    try {
      reserved.push(fileURLToPath(input));
    } catch {
      // Not a file on this computer. The input itself reports that below.
    }
  }
  const fixCount = outputs.length;
  if (values.out) outputs.push(values.out);
  if (values.sarif && !sarifStdout) outputs.push(values.sarif);
  const markerOutputs = values.markers && markerFormat ? inputs.map((input, index) => markerOutputPath(values.markers!, input, index, inputs.length)) : [];
  outputs.push(...markerOutputs);
  // A sequence names a directory, but each frame is an input too.
  if (outputs.length) {
    for (const input of inputs) {
      if (!isUrl(input) && statSync(input, { throwIfNoEntry: false })?.isDirectory()) {
        for (const frame of pngFiles(input)) reserved.push(frame);
      }
    }
  }
  const destinations = new Set<string>();
  const planned: string[] = [];
  const newOutputs = new Set<string>();
  const refused = new Set<string>();
  let code = 0;
  function reportError(path: string, error: unknown): void {
    console.error(`stillfield: ${path}: ${error instanceof Error ? error.message : error}`);
    code = 2;
  }
  for (const [index, output] of outputs.entries()) {
    let dest: string;
    try {
      dest = outputs.length > 1 ? destination(output) : output;
      if (reserved.some((path) => sameFile(output, path))) throw new Error(`refusing to overwrite an input with ${output}`);
    } catch (e) {
      if (index < fixCount) throw e;
      refused.add(output);
      reportError(output, e);
      continue;
    }
    // Conflicting outputs still stop the batch before either file is written.
    if (destinations.has(dest) || planned.some((path) => sameFile(output, path))) {
      throw new Error(`refusing to overwrite an input or another output with ${output}`);
    }
    destinations.add(dest);
    planned.push(output);
    if (!existsSync(output)) newOutputs.add(output);
  }
  if (markerFormat) {
    for (const path of markerOutputs) assertReusableMarkerFile(path, markerFormat);
  }
  // On a case-insensitive volume, writing one new output can make another spelling exist.
  function checkedOutput(path: string): string {
    if (newOutputs.has(path) && existsSync(path)) throw new Error(`refusing to overwrite a new file at ${path}`);
    return path;
  }
  const opts = {
    display: parseDisplay(values.display ?? values.viewport),
    crop,
    areaRule: area,
    fps: num('fps', values.fps, true),
    duration: num('duration', values.duration, true),
    maxSeconds: num('max-seconds', values['max-seconds'], true),
    settle: num('settle', values.settle),
    loop: !values['no-loop'],
    background: values.background ? hex(values.background) : undefined,
    redBlackFloor: num('red-floor', values['red-floor']),
    timeline: true,
  };
  const color = !values['no-color'] && (sarifStdout ? process.stderr.isTTY : process.stdout.isTTY) && !values.json;
  const printText = sarifStdout ? console.error : console.log;
  const reports: Report[] = [];
  /** One entry per input, whether it produced a report or could not be screened: written by --json and by --out. */
  const jsonOut: unknown[] = [];
  const inputErrors: NotScreened[] = [];
  const markerReports: { index: number; report: Report }[] = [];
  /** True once the message on installing ffmpeg was printed; GIFs, PNG folders and pages are screened without it. */
  let toolMissing = false;
  const screened = values.fix ? null : screenMany(inputs, opts);
  for (const [index, input] of inputs.entries()) {
    try {
      let report: Report;
      if (!screened) {
        if (/^https?:\/\//i.test(input)) throw new Error('--fix works on video files and GIFs, not URLs');
        let animatedPng = false;
        try {
          if (statSync(input).isFile()) {
            const pngBytes = readPngFile(input);
            animatedPng = pngBytes !== null && isApng(pngBytes);
          }
        } catch {
          animatedPng = false;
        }
        const unsupportedFixImage = /\.(?:html?|jpe?g|jpe|jfif|webp|bmp|dib|tiff?|avif|heic|heif|jxl|ico|svg|pbm|pgm|ppm|pnm|pam)$/i.test(input);
        if (
          /^file:\/\//i.test(input) ||
          (unsupportedFixImage && !animatedPng) ||
          (/\.a?png$/i.test(input) && !animatedPng) ||
          statSync(input).isDirectory()
        ) {
          throw new Error('--fix works on video files and GIFs only. Use a local media file.');
        }
        const res = await fix(input, checkedOutput(fixOut ?? defaultFixPath(input)), opts);
        if (res.timingWarning) console.error(`stillfield: ${input}: warning: ${res.timingWarning}`);
        report = res.before;
        jsonOut.push({ before: strip(res.before, values.timeline), after: strip(res.after, values.timeline), output: res.output, tries: res.tries });
        if (!values.json) {
          printText(values.quiet ? quietLine(res.before, opts.loop) : formatText(res.before, { color }));
          printText('');
          printText(`Reduced flash version written to ${res.output} (${res.tries.length} ${res.tries.length === 1 ? 'try' : 'tries'}, time constant ${res.tries[res.tries.length - 1].tau} s). Screen of the written file:`);
          printText(values.quiet ? quietLine(res.after, opts.loop) : formatText(res.after, { color }));
          printText(
            res.after.wcag231 === 'fail'
              ? 'The written file still fails the screen. Edit the source; the filter could not bring it under the thresholds.'
              : !res.after.complete
                ? 'The written file was not fully screened (see the warnings above), so this run cannot say whether it is under the thresholds. Screen it again on its own.'
                : `The written file screened without a WCAG 2.3.1 failure${res.after.verdict === 'warn' ? ', with warnings (see above)' : ''}. ` +
                  'Have it reviewed before use, frame by frame or by someone who is not photosensitive; this is not a certification.',
          );
        }
        reports.push(res.before, res.after);
      } else {
        report = await screened(index);
        reports.push(report);
        jsonOut.push(strip(report, values.timeline));
        if (!values.json) printText(values.quiet ? quietLine(report, opts.loop) : formatText(report, { color }));
      }
      if (markerFormat) markerReports.push({ index, report });
      if (report.verdict === 'fail' || (values.strict && report.verdict === 'warn')) code = Math.max(code, 1);
      if (values.fix && reports[reports.length - 1].wcag231 === 'fail') code = Math.max(code, 1);
      // the file could not be read in full and the part read had no failure: that is "could not run", not a pass
      if (report.verdict !== 'fail' && report.reasons.some((x) => x.code === 'incomplete')) code = 2;
      // the same for the written file's screen after --fix
      const written = values.fix ? reports[reports.length - 1] : null;
      if (written && written.wcag231 !== 'fail' && !written.complete) code = 2;
    } catch (e) {
      const missing = e instanceof ToolMissingError;
      const msg = missing && toolMissing ? 'not screened, ffmpeg is missing (see above)' : e instanceof Error ? e.message : String(e);
      if (missing) toolMissing = true;
      console.error(`stillfield: ${input}: ${msg}`);
      const item = notScreenedResult(input, msg);
      inputErrors.push(item);
      jsonOut.push(item);
      code = 2;
    }
  }
  function writeReport(path: string, data: string): boolean {
    if (refused.has(path)) return false;
    try {
      writeFileSync(checkedOutput(path), data);
      return true;
    } catch (e) {
      reportError(path, e);
      return false;
    }
  }
  const single = inputs.length === 1 && jsonOut.length === 1;
  if (values.json) console.log(JSON.stringify(single ? jsonOut[0] : jsonOut, null, 2));
  if (values.out) writeReport(values.out, JSON.stringify(single ? jsonOut[0] : jsonOut, null, 2));
  if (values.sarif) {
    const s = JSON.stringify(toSarif(reports, process.cwd(), inputErrors), null, 2);
    if (values.sarif === '-') console.log(s);
    else writeReport(values.sarif, s);
  }
  if (values.markers && markerFormat) {
    for (const item of markerReports) {
      const path = markerOutputs[item.index];
      if (markerFormat === 'srt' && item.report.media.kind === 'video') {
        const context = getMarkerContext(item.report) ?? {};
        if (context.presentationOffsetKnown === undefined) {
          setMarkerContext(item.report, { ...context, ...measurePresentationOffset(inputs[item.index], item.report) });
        }
      }
      const data = formatMarkers(item.report, markerFormat);
      if (!writeReport(path, data)) continue;
      const count = countFailureMarkers(item.report);
      const what = count ? `${count} failure ${count === 1 ? 'entry' : 'entries'}` : 'no failure entries';
      const empty = count === 0 && markerFormat === 'srt' ? ' (empty file)' : '';
      const incomplete = item.report.complete ? '' : '; screen incomplete';
      const clock = count && markerFormat === 'srt' && getMarkerContext(item.report)?.presentationOffsetKnown === false ? '; times count from the first picture' : '';
      console.error(inputs.length === 1
        ? `stillfield: ${what} written to ${path}${empty}${incomplete}${clock}`
        : `stillfield: ${what} for ${inputs[item.index]} written to ${path}${empty}${incomplete}${clock}`);
    }
    const missing = inputs.length - markerReports.length;
    if (missing) console.error(`stillfield: no marker file for ${missing} ${missing === 1 ? 'input' : 'inputs'} because ${missing === 1 ? 'it was' : 'they were'} not screened; ${missing === 1 ? 'its old marker file was left as it was' : 'their old marker files were left as they were'}`);
  }
  return code;
}

function strip(r: Report, timeline?: boolean): Report {
  if (timeline) return r;
  const { timeline: _t, ...rest } = r;
  return rest as Report;
}

function quietLine(r: Report, loop: boolean): string {
  const once = !loop && (r.media.kind === 'gif' || r.media.kind === 'apng') && r.media.frames > 1;
  const crop = r.settings.crop ? ` (crop ${r.settings.crop.width}x${r.settings.crop.height} at ${r.settings.crop.x},${r.settings.crop.y} only)` : '';
  return `${r.verdict.toUpperCase()} ${r.media.source}${once ? ' (screened once)' : ''}${crop}`;
}

// A pipe can still have a large JSON report queued when main returns.
// Wait for both streams before exiting, without waiting on page timers.
function exitAfterOutput(code: number): void {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

main(process.argv.slice(2)).then(
  exitAfterOutput,
  (e) => {
    console.error(`stillfield: ${e instanceof Error ? e.message : e}`);
    exitAfterOutput(2);
  },
);
