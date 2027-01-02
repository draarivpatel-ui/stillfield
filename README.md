# Stillfield

[![A frame from the Stillfield launch film: the web page's Fail verdict, 5.5 flashes a second and 404% of the area limit, above the flash rate chart. Select to watch the film.](docs/launch/poster.jpg)](https://github.com/draarivpatel-ui/stillfield/releases/download/v0.1.0/stillfield-launch-film-1920x1080.mp4)

[Watch the launch film](https://github.com/draarivpatel-ui/stillfield/releases/download/v0.1.0/stillfield-launch-film-1920x1080.mp4) (43 s, 1920 x 1080, MP4) · [Try it in your browser](https://aariv.xyz/stillfield/) · [Latest release](https://github.com/draarivpatel-ui/stillfield/releases/latest)

![The Stillfield web page showing a failing result: the verdict, a flash rate chart, the worst window, a map of the 10 degree field and the reduced flash filter's before and after. The clip is synthetic and shown only as still frames.](docs/screenshots/report-desktop.png)

## What it does

Stillfield screens videos, GIFs, animated PNGs and web pages for flashing that can trigger seizures in people with photosensitive
epilepsy, against [WCAG 2.2 Success Criterion 2.3.1](https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html)
(general flash and red flash thresholds). It tells you when, how fast and how large the flashing is, can write a
reduced flash version of a failing clip and screen it again, and runs four ways:

- a command line tool for files, folders of frames and web pages;
- a GitHub Action that screens the media files a pull request changes;
- an MCP server, so a coding agent can screen the animations and videos it makes;
- [a web page](https://aariv.xyz/stillfield/) that screens a dropped video, GIF or animated PNG on your own computer. Nothing is
  uploaded, and the dropped file is never played: results are numbers, charts and still frames.

The name comes from that last rule. The page shows the field of view as stills and numbers and never replays the
flashing it found.

## Install

Node 22.18 or newer. Video and `--fix` on GIFs need `ffmpeg` and `ffprobe` 4.4 or newer on your PATH (or
`FFMPEG_PATH` and `FFPROBE_PATH`). Screening GIFs, animated PNGs and PNG frames needs neither tool. Web pages need
`playwright-core` (an optional dependency) and its Chromium build.

Stillfield is not on npm. Install it from a clone:

```sh
git clone https://github.com/draarivpatel-ui/stillfield.git
cd stillfield
npm install
node src/cli.ts clip.mp4               # your own video, GIF or APNG; Node runs the TypeScript sources directly
npm run build                          # optional: build dist/
npm link                               # optional: a `stillfield` command from dist/
npx playwright-core install chromium   # only for screening web pages
```

In cmd, leave off the `#` comments. `npm link` writes into npm's global folder. If it answers EACCES on Linux, either use
the `node` form above or first choose a user prefix (`npm config set prefix "$HOME/.local"`, with `$HOME/.local/bin` on PATH).
If Node answers `ERR_UNKNOWN_FILE_EXTENSION` for `.ts`, it is older than 22.18. Install Node 22.18 or newer and run
the command again.

The commands below use `stillfield`. If you did not run `npm link`, replace it with `node src/cli.ts`.

## Use

```sh
stillfield clip.mp4                         # text report, exit 1 on a failure
stillfield intro.gif --json > report.json   # schema stillfield/report@1
stillfield animation.png                  # animated PNG, detected by its chunks, not just its extension
stillfield frames/ --fps 60                 # a folder of PNG frames
stillfield https://example.com --duration 10
stillfield clip.mp4 --fix                   # writes clip.reduced.mp4 and screens the written file
stillfield clip.mp4 --markers clip.flashes.srt # failure stretches as SRT subtitles
stillfield media/*.mp4 --sarif stillfield.sarif
```

Stillfield does not check animated or doubtful WebP yet, and says so. The Action's automatic scan only looks at the extensions in its list; there an animated or doubtful WebP file with a `.webp` name gets a warning and the job stays green. A web address is screened as a page, so an animated WebP there gets a warning, not a refusal. Still WebP works as before. One whose sizes do not add up is refused. A GIF or video saved under a `.png` or `.apng` name is now checked too. A GIF saved under a `.webp` name is decoded as a looping GIF, and automatic sizing fits it inside the 1024 x 768 reference screen when that is larger than its own size ([SPEC.md](SPEC.md) lists which formats are recognised).

`--markers clip.flashes.srt` writes the failing stretches as subtitles for a video player. `--markers clip.flashes.edl` writes them as timeline markers for DaVinci Resolve. With several inputs, `out.srt` becomes `out.1.<input name>.srt`, `out.2.<input name>.srt` and so on.

SRT times match your player. Times in command line reports count from the first picture. If that picture starts 0.1 s or more into the file, often because the sound starts first, a report with a timed warning or failure says how much to add (`presentationOffset` in JSON). It does not when decoding stopped early. The web page's times already match your player. In an MP4 or MOV where every track starts late, such as a silent video that begins with a wait, Stillfield does not count that wait.

A failure in a looping GIF or APNG is shown on one play, and entries at the same times are joined. An empty `.srt` means nothing failed, but some programs do not open an empty file. A screen that was not complete says so inside the file. With `--fix`, the entries describe the original.

For Resolve, make a timeline with the video's frame rate when that is 23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94 or 60, drop frame for 29.97 and 59.94. A rate within 0.01 fps of a listed rate counts as that rate. For any other rate, such as 10 or 120 fps, make a 30 fps timeline. Put the video at the very start, uncut. Then right-click the timeline in the Media Pool and choose Timelines, Import, Timeline Markers from EDL. The file expects a timeline that starts at `01:00:00:00`, and its times count from the first picture. It follows Resolve's marker format but has not been tried in Resolve itself yet.

The examples use `sh` syntax. In Windows PowerShell and cmd, name each media file instead of using `media/*.mp4`, or use
Git Bash. In Windows PowerShell 5.1, use `--out report.json` instead of `> report.json`, because redirection writes UTF-16LE.

```text
clip.mp4: 256 x 192, 3.00 s, 72 frames at 24.00 fps
screened at 1024 x 768 CSS px; area rule "wcag": more than 21,824 CSS px flashing together in any 341 x 256 CSS px field (searched with a 344 x 256 window)
FAIL  WCAG 2.2 SC 2.3.1 screen: fails
  general flashes: up to 4 a second over an area above the limit; largest area flashing more than 3 times a second: 25,600 CSS px (117% of the limit)
  red flashes:     none over an area above the limit
  fail  0:00.00 to 0:02.96  4 general (luminance) flashes per second over 25,600 CSS px (limit 21,824 CSS px in any 341 x 256 CSS px field). At some point at least one whole field of 341 x 256 CSS px flashed as a whole. This does not change the result.
```

| Option | Meaning |
| --- | --- |
| `--display WxH` | Size the content is shown at, exactly W x H CSS px. `auto` is the default: video full screen at the 1024 x 768 reference, GIFs, APNGs and images at their own size, pages 1024 x 768. GIF bytes under a `.webp` name are fitted inside the reference screen when that is larger. `native` is the content's own size. `fullscreen` fits inside the 1024 x 768 reference and keeps the shape. |
| `--crop <part>` | Local files only. Screen a centred crop of shape `W:H` (for example `9:16`), or `WIDTHxHEIGHT+X+Y` in pixels of the shown picture, as the whole picture. The report names the rectangle; a pass covers only it. Not for pages and not with `--fix`. |
| `--area wcag` | 25% of any 341 x 256 CSS px field (default, the normative reading). `understanding`: 87,296 CSS px. `frame`: 25% of the frame (broadcast and IRIS). |
| `--fix`, `--fix-out` | Write a reduced flash version of a video or GIF, then decode and screen the written file. APNG input is refused with nothing written. `--fix-out` names that file. It needs `--fix`, takes one input and never the input itself (not by another spelling or link either). |
| `--json`, `--timeline`, `--out`, `--sarif` | Machine readable output. |
| `--markers <file>` | Failure stretches as `.srt` subtitles or a Resolve `.edl` marker file. With several inputs, one numbered file is written for each input. A file that Stillfield did not write is not overwritten. Its own marker file is, even if you changed times or numbers in it. |
| `--fps`, `--duration`, `--settle` | Frame rate for PNG folders and pages; seconds to record a page and to let it settle. |
| `--max-seconds <n>` | Screen only the first n seconds of a video if it is longer; a partial screen is incomplete and exits 2 if no failure is found. Cannot be used with `--fix`. |
| `--no-loop`, `--background`, `--red-floor` | GIF and APNG looping (on by default), colour behind transparent pixels in GIF, APNG, PNG and video, near black floor for the red test. |
| `--strict`, `-q`, `--quiet`, `--no-color` | Exit 1 on warnings too; one line per input unless you use `--fix`, which also reports on the written file; plain text. |
| `-h`, `--help`, `-v`, `--version` | Help and version. |

Exit codes: 0 no failure found, 1 a failure (or a warning with `--strict`), 2 could not run, or could not read the
whole file (truncated or damaged) and found no failure in the part it read. With `--fix`, a failure in either file gives 1,
even if the other file passes. An incomplete screen without a failure in that file gives 2 and takes priority.
`--strict` counts warnings on the input only. Reports carry `complete: false` and a warning whenever part of
the content was not screened.

One input writes one JSON object. Several inputs write an array with one entry for each input, in input order. A
screened input has schema `stillfield/report@1`, and with `--fix` such a report under `before` and `after`. An input that could not be screened at all has schema
`stillfield/not-screened@1` with `source` and `error`. It has no `verdict`, `wcag231` or `complete` field, because no
screen ran. SARIF writes the same input as a result with rule `not-screened`, as an error unless the input was only warned about.

### GitHub Action

```yaml
on: pull_request
jobs:
  flashing:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 2 }
      - uses: actions/setup-node@v7
        with: { node-version: 22, package-manager-cache: false }
      - uses: draarivpatel-ui/stillfield@v0.9.0   # screens media files changed by the pull request
        with: { fail-on: fail }
```

If your media is in Git LFS, add `lfs: true` beside `fetch-depth: 2`. Without it the files are only pointers. With the default changed-file list, a pointer-only `.png`, `.apng` or `.webp` is named in a warning because it is not known whether it is animated; pointer-only GIF and video files remain errors.

The Action also looks inside changed `.png`, `.apng` and `.webp` files, because a GIF or video can be saved under those names. It silently skips still pictures, and files in which it finds no video as far as it can read them, such as sound files or some cut-off files. It checks the GIFs and videos it recognises there, but some formats, such as MPEG-TS and FLV, are not recognised and are skipped too ([SPEC.md](SPEC.md) has the list). An animated PNG is checked under `.png` or `.apng`, gets a warning under `.webp`, and fails the job under another listed name. An animated WebP, or one that may be animated, is not checked yet, so it gets a warning under `.webp` and fails the job under `.png` or `.apng`. To leave these files out, remove `png`, `apng` and `webp` from `extensions`.
An animated PNG over 16,777,216 pixels is refused with exit 2.
A Git LFS pointer warning does not make `fail-on: warn` fail; only a warning verdict from a screened file does.

Inputs: `paths` (one file or glob a line; empty means changed media), `extensions`, `area`, `display`, `fail-on`, `sarif`. Empty `extensions` means the default list. The exact default list written by hand in the same order also behaves like the default. The default written by hand in another order counts as hand-set. With a different order, Stillfield tries to check every matching file, including still pictures. With the exact default list in changed file mode, PNG and WebP files are read first, so a static `.png` asset is not screened just because animated PNGs often use that extension.
It writes a job summary table, file annotations and a SARIF file, and sets `verdict` and `sarif`. The Action is tested with
simulated `GITHUB_*` variables (`test/action.test.ts`); the repository CI does not run the composite action on hosted runners.

Use the `pull_request` event as above. `pull_request_target` works too, but there ffmpeg reads media from a fork in a
job that holds your repository's token and can reach its secrets. Treat that media as untrusted: give the job only
`permissions: contents: read`, pass it no secrets, and do not run it on your own machines.

### MCP server for coding agents

```json
{ "mcpServers": { "stillfield": { "command": "node", "args": ["/path/to/stillfield/src/mcp.ts"] } } }
```

One tool, `screen_media` (`path_or_url`; optional `area` default `wcag`, `display` default `auto`, `duration` default 10 s
and at most 120 s, `fps` default 30 and at most 120), returns the text report and the JSON report as structured content. Useful when an agent writes CSS animations, canvas effects or
videos.

### Web page

Use it at [aariv.xyz/stillfield](https://aariv.xyz/stillfield/), or run `npm run build:web` and serve `web/` from any
static host. Drop a video, GIF or animated PNG, or paste a media URL. The browser decodes it locally and screens it in a Web
Worker. Animated PNG decoding needs the browser's DecompressionStream; a browser without it is told to use the command
line. Synthetic test clips are built in. A browser page cannot record other websites, so page URLs are pointed to
the command line.

### Library

Add it to a project from GitHub. This builds it as well, so it takes a minute or two.

```sh
npm install github:draarivpatel-ui/stillfield
```

npm 12 refuses packages from git (`EALLOWGIT`) until you allow them. Put the line `allow-git=root` into the `.npmrc` of
your project first. It allows the git packages that your own `package.json` names, also for `npm ci`.

```ts
import { FlashAnalyzer } from 'stillfield/core'; // no Node APIs: works in browsers and workers
const width = 2, height = 2;
const rgba = new Uint8Array(width * height * 4).fill(255);
const frames = [
  { data: rgba, time: 0 },
  { data: rgba, time: 1 / 30 },
];
const a = new FlashAnalyzer({ width, height, format: 'rgba', displayWidth: 1024, displayHeight: 768, sampled: false });
for (const frame of frames) a.push(frame.data, frame.time); // width * height * 4 bytes, and the time in seconds
const report = a.finish(2 / 30); // verdict, wcag231, reasons, worstWindows, perSecond, timeline
```

`sampled: false` says the frames are the content itself. Leave it out, or use the default `true`, for samples of a page
or another changing source. `finish` takes the time the last frame stops showing when you know it.

For Node programs, `stillfield/node` is the high level API.

```ts
import { screen } from 'stillfield/node';
const report = await screen('clip.mp4', { display: 'fullscreen', areaRule: 'wcag' });
```

`screen(input, options)` takes the same input kinds as the command and returns the report object. `fix(input, output, options)`
writes a reduced flash video or GIF and returns `before`, `after`, `output` and `tries`. `toSarif(reports)` builds the SARIF
object. The exported types name the options: `display`, `crop`, `fps`, `duration`, `settle`, `loop`, `background`,
`maxSeconds`, `areaRule`, `redBlackFloor`, `timeline`, `onProgress`, `maxTries` and `tau`.

## How it works

The rule and every choice behind it are in [SPEC.md](SPEC.md), with quotes from the primary sources.

1. Each frame is resampled to cells of 2 x 2 CSS px at the size it is shown, averaging in linear light (about 0.06
   degree, under the 0.1 degree fine pattern exception). When each cell covers exactly four pixels in a square,
   Stillfield averages them directly. This speeds up screening, especially for screen recordings where much of the
   picture stays still. It still reads every frame and checks every cell for changes.
2. Each cell tracks relative luminance (WCAG formula) with a peak and valley tracker: a transition is a change of 0.1
   or more whose darker side is under 0.8. Each cell also tracks CIE 1976 u'v' chromaticity: a red transition is a
   move of more than 0.2 to or from a saturated red (R/(R+G+B) of 0.8 or more, linear). A flash is two transitions.
3. A cell with 7 or more transitions in a one second window (more than 3 flashes) is flashing too fast. On every
   frame a summed area table finds the 341 x 256 CSS px window holding the most such area. Over 21,824 CSS px fails.
   This per place count decides the WCAG result.
4. Warnings, kept apart from the WCAG result: exactly 3 flashes a second, 80% to 100% of the area limit, 2 or
   more flashes a second sustained for 4 s within 5 s (EA IRIS's "extended failure", ITU-R BT.1702's five second
   note), and flashes that change place inside one field. WCAG 2.3.1 does not say whether flashes in different
   places count together, so that whole-field count only warns and never fails. Simultaneous rises and falls are
   subtracted so ordinary motion stays quiet; adjacent counterphase handovers are not noticed.
5. `--fix` applies an adaptive temporal filter (BT.1702 Annex 4): where a cell has flashed in the last second, output
   follows a slow moving average of the input. The written file is decoded and screened again; the filter strengthens
   up to three times if it still fails.
6. APNG decoding has fixed memory limits in both the command line and the web page: the canvas is capped at 16,777,216 pixels
   and zlib output is capped at the exact scanline bytes of the frame. GIFs have their own cap of 33,554,432 pixels,
   about 33.5 million and just above one 8K frame of 7680 x 4320. Still PNG files have no pixel cap; before decoding,
   the command line refuses one whose IDAT bytes cannot possibly inflate to the scanline bytes its header states.
   On the command line, GIF and APNG pictures that fit in
   256 MiB are kept in memory; larger animations are decoded picture by picture and the compressed input is decoded again for
   each loop. On the web page, an APNG past the same 256 MiB decoded-picture limit is reported incomplete instead of being
   materialised without bound. Up to four GIFs of one command are screened at the same time and share that memory; APNGs
   screen one at a time. A cut looping GIF or APNG is still analysed while looping over the frames that could be read,
   as browsers play them, and is marked incomplete. On the web page, a decode stopped by the memory limit is not joined
   at its missing seam because the browser continues with frames the page has not read. Compressed input bytes, frame
   metadata and analyzer timelines still grow with input length.

### Proof

- `npm test` runs about 500 tests (unit, end to end, browser). It takes several minutes and needs ffmpeg and the
  Chromium build from the install step; `npm run test:unit` needs only Chromium. They cover colour maths against hand
  computed values, 23 synthetic clips, 21 with known answers and 2 for characterisation (full screen 2 and 4 flashes
  a second, small area, saturated red at constant luminance, red starting from an in between pink, smooth red fades,
  slow fades, smooth multi frame fades, borderlines at exactly 3 a second and at 85% and 117% of the area limit, counter phase flashing,
  dark chroma noise, film grain, a single cut, sustained 2.5 a second), the same clips through real H.264 yuv420p and
  GIF files, a rotated phone video, `--fix` on video and GIF, page mode with CSS animation, `requestAnimationFrame`,
  `setInterval` and `<video>`, the MCP server through the official SDK client, the Action, and the web page.
- [docs/IRIS-COMPARISON.md](docs/IRIS-COMPARISON.md): the same files screened by EA IRIS built from source. With the
  same area rule, 19 of 23 clips (all 21 asserted plus the 2 characterisation clips) agree on fail or not; the four
  differences are explained (IRIS fails sustained flashing, misses counter phase flashing, and does not flag fast
  moving detail).
- The web page passes its own screen while it displays a failing result (`test/web.test.ts`).
- Both cuts of the launch film pass Stillfield's own screen: [16:9](docs/launch/selfscreen-1920x1080.txt),
  [9:16](docs/launch/selfscreen-1080x1920.txt).

## Limits

- Fast motion of high contrast detail (fast scrolling text, a pan across stripes) changes each cell's luminance and
  can be counted as flashing. Analysers that use region mean luminance count less of it. On a general flash failure
  the report also says whether a measured whole search field, or only a measured quarter of one, flashed as a whole.
  This measurement does not name a cause and never changes the result.
- Spatial patterns (BT.1702 guideline 2) are not checked. HDR and wide gamut video is converted to sRGB with 203 cd/m2
  as white; flashes in brighter light are checked with BT.1702's HDR rule and only warn. The web page does not make
  that check and says so in its report. Viewing distance, display
  brightness and zoom are unknown.
- Interlaced video is screened frame by frame. A flash that changes with every field (25 or 30 a second) looks like
  steady stripes in the frames and is not seen.
- GIF pictures over 33,554,432 pixels (about 33.5 million, just above one 8K frame) and APNG canvases over
  16,777,216 pixels are refused as not screened. Still PNG files have no pixel cap, but a PNG whose compressed data is
  provably too short for its stated width, height, bit depth and colour type is refused before image-sized memory is allocated.
- A file with several video tracks is screened on the track players are expected to show. When the browser cannot confirm which one in an MP4 or MOV, the report warns and the file cannot pass cleanly. In WebM and Matroska the web page screens the track the browser shows, without a warning. A cover stored as an ordinary video track, other than as JPEG or PNG, counts as a second video; the web page warns only when the browser does not identify which track it is showing.
- A Matroska or WebM video whose picture starts later than its sound can be reported as incomplete although it is whole. One tested workaround is `ffmpeg -i input.mkv -map 0:v -map "0:a?" -c copy output.mp4`, then screen `output.mp4`. This does not work for VP8 video, which many WebM files use. ffmpeg cannot copy VP8 into MP4 and stops with an error.
- Page mode controls JavaScript timers, `requestAnimationFrame`, CSS and Web Animations and `<video>`, also inside
  shadow roots. Animated images (animated SVG files too), SVG animation, iframes and closed shadow roots declared in
  the HTML play outside its clock or out of its reach; the report names them as a warning (screen those files
  directly). It checks up to 200 images and names the rest. It reads local images only for a local page and only
  from the folder of the page given. Page sampling can read half a flash high or low.
- The web page screens up to 300 s. On Auto it can use WebCodecs to decode MP4 and WebM at each frame's own time. It
  checks the first picture and up to eight later ones against the browser's video player, and the time and number of all
  decoded frames. If a check fails, the file or browser says it is HDR, the decoder reports a change of its colours, or
  the file or browser does not support this, the page starts over by seeking to each frame, up to 20,000 frames. In
  Chrome and other Chromium browsers it checks which frame each seek showed and warns with the number of frames that
  were not read or could not be checked. When frames are hard to reach, this can take two to three times as many seeks.
  Firefox and WebKit do not say which frame they show; there it warns when the frame rate is unknown or, at its fastest,
  above 60 fps or above the typical rate. Where the page would otherwise count every frame as read, it checks each
  picture that such a browser shows twice in a row: it waits for the new frame and reads it again, so a mostly still
  film takes longer there, and it pauses while its tab is hidden. When the page knows where each frame starts and the
  browser can say when a new one is up but does not, a warning counts those frames. It samples at an even rate, up to 60
  fps, when the file does not list its frames, when it has too many, or when you choose a rate. A longer video gets a
  warning too. The command line reads every frame with its own timestamps.
- `--fix` does not write APNG yet. Screening one works, but `--fix` refuses it with nothing written.
- PNG colour metadata is not colour managed. APNG samples are treated as sRGB numbers whether or not gAMA, iCCP or cICP says otherwise; browser measurements in the proof showed Chromium and WebKit applying gAMA, so nonstandard colour metadata can change what a browser shows.
- A GIF or image smaller than the area limit cannot fail at its own size; the report warns when it flashes fast
  over enough of the frame to fail if shown full screen, and asks for a screen at the size it is shown.
- When Stillfield samples (pages, the web page), under 20 fps fast flashing can fall between samples; the report
  warns.

## Disclaimer

Stillfield **screens**; it does not certify. It is not medical advice and not a compliance certificate or
certification of any kind. A pass means no flashing over the thresholds was found under the tested conditions (size,
frame rate, duration). It does not mean content cannot trigger a seizure.

## Licence

MIT, see [LICENSE](LICENSE). Fonts: SIL Open Font License 1.1.

## Credits

- Fixation Display, the display face, is a modified Atkinson Hyperlegible Next (dots redrawn as rings). Body and
  number faces are the unmodified Atkinson Hyperlegible Next and Mono, by the Atkinson Hyperlegible Next Project
  Authors.
- The thresholds come from W3C WCAG 2.2, ITU-R BT.1702 and the prior work listed in [SPEC.md](SPEC.md); EA IRIS was
  used as an independent comparison.
- Every third party piece and what was borrowed from prior work: [THIRD_PARTY.md](THIRD_PARTY.md).
