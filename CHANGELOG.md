# Changelog

## 0.9.3 (2027-01-09)

**Saved parts of a stream.** A fragmented MP4 that starts late and has B-frames, such as a saved part of an HLS stream, is now screened as complete when nothing is missing. Before, it was reported as incomplete. A file that says it is longer than what is there still is.

## 0.9.2 (2027-01-08)

**Videos that start with a wait.** In an MP4 or MOV in which every track starts late, the time to add in a player (`presentationOffset` in JSON) and the times in SRT marker files now count that wait. Before, they were too small by it, or nothing was said. The web page's times were right already. EDL marker files still count from the first picture.

**Fragmented videos that start late.** A healthy fragmented MP4 whose video starts late could be reported as incomplete, because the wait was counted as missing video. Such a file without B-frames is now screened as complete. One with B-frames can still be reported as incomplete.

**EDL markers.** When a general and a red flash failure start in the same frame, the EDL file now has one marker that names both. Before, it had two at the same place.

## 0.9.1 (2027-01-07)

**Large and damaged files.** A tiny damaged PNG can claim a picture of billions of pixels. The command line now says that the file is too short for that picture instead of running out of memory. A GIF larger than 33,554,432 pixels, just above one 8K frame, is now refused with its size, in the command line and on the web page, even if it is healthy and 0.9.0 could screen it. The web page no longer spends seconds on an MP4 with hundreds of thousands of empty padding boxes.

**Cut picture data.** A still PNG whose compressed picture data ends before the picture is complete, or cannot be unpacked, is now refused. Before, the missing part could be read as black or as random pixels. In a PNG that is not interlaced, data that unpacks to the full size with a wrong checksum is still screened as it unpacks. In a folder of PNG frames the message names the frame.

When a video's first picture starts 0.1 s or more into the file, a command line report with a timed warning or failure now says how much to add to its times to find them in a player (`presentationOffset` in JSON). It does not when decoding stopped early. When every track starts late, as after some cuts without a new encode, players can count that wait too and the number is too small or missing. The web page's times already match your player.

## 0.9.0 (2027-01-06)

**Markers**. The command line can now write failing stretches as marker files with `--markers`. A `.srt` name writes SubRip cues and an `.edl` name writes timeline markers in DaVinci Resolve's format, not yet tried in Resolve itself. Entries use short Stillfield lines, entries at the same times are joined, and a failure in a looping GIF or APNG is folded onto one play and says so. A complete pass or warning-only screen writes no failure entries; for SRT that is an empty file, which some programs do not open. An incomplete screen says so inside the file; in EDL that note is a yellow first-frame marker unless a failure already starts there, where it joins the failure's marker.

**Timing**. EDL timelines start one hour in; the Resolve rates up to 60 fps are kept, a rate within 0.01 fps of one of them counts as that rate, and any other rate uses 30 fps timecode as a clock. When a video's first picture starts after the file start, SRT times follow the video's own clock, from the first picture ffmpeg decodes.

**Files**. Existing files that do not look like Stillfield marker files are refused instead of overwritten. With `--fix`, the markers describe the input before filtering. With several inputs, one numbered marker file is written for each screened input instead of one output replacing the last.
The web page now has a button beside the JSON download that downloads the same failure markers as `clip.flashes.srt`. It is hidden when a complete screen has nothing failed.

**The page on a phone**. On a page with one column, starting or stopping a screen now puts the result in view and moves the keyboard focus there. Finishing the screen no longer pulls the page back if you have moved on. Opening a link to a test clip leaves the page where it started.
How it works and Command line are now in the top bar on phones. With large text the bar scrolls sideways rather than covering more of the page.
On narrow pages, phones and tablets, the test clips, Choose a file, Screen, Stop and the links in the top bar are at least 44 pixels tall.
The privacy note now says files are screened on this device, whether it is a phone or a computer.

## 0.8.2

The web page now follows the text size set in the browser. Before, it ignored it, and where a browser enlarged the text anyway, the page scrolled sideways on phones. At 150% and 200% the page no longer scrolls sideways at any width measured from 320 to 1440 px, and the numbers in the charts and the field map grow too. Long commands and the table of worst windows still scroll sideways in their own boxes.
The chosen settings are shown in full on a phone with large text, and the charts are drawn again when the text size changes under an open report. Stop no longer moves when the first progress comes in, also with large text.
A control reached with the keyboard is no longer hidden under the top bar or below the edge of the window. The left column still stays in view beside a report. In a window too low for all of it, it now scrolls by itself, so that every control in it can be reached.
The printed report now follows the browser's text size too, and its sections no longer write over the Before and After pictures. Long commands wrap on paper. So does text in the worst windows table, while its From and To times stay whole.
A video whose relative name has a colon before any slash, such as `v1:a.mp4`, is now screened. Before, it could be reported as not screened with "Protocol not found".
The Action's automatic scan now checks moving GIFs and common video formats saved under a `.png`, `.apng` or `.webp` name, which it used to skip without a word. The command line now checks such a GIF or video named `.png` or `.apng` instead of refusing it. A GIF named `.webp` is now played in its loop by the command line, `paths` and the library, fitted inside the 1024 x 768 reference screen when that is larger than its own size. Before, it was played only once. With automatic sizing, a GIF wider or taller than that screen is now checked at its own size instead of being shrunk, so it can fail where it passed before. `fix()` now refuses a GIF named `.webp` instead of writing an MP4. MPEG-TS, FLV and MOV files without an `ftyp` box are still not recognised under these names.

When the commit of a pull request is not checked out, the Action now reads its files through one git process instead of starting git several times for each picture. In a test with 4,000 still pictures the scan went from 71 seconds to half a second.

## 0.8.1

Stillfield now says a Matroska or WebM video was not fully checked when ffmpeg reports some kinds of damage in the file. Before, some files with long runs of zeros could pass. A file with stray filler bytes before its track list, as in one official Matroska test file, now gets the same answer, because Stillfield cannot tell there whether a part is missing.
With ffmpeg older than 7, the reduced copy of a file with more than one video track now holds the last picture as long as the chosen track does.
A length limit beyond the end of a video that was read to its end no longer claims that part of the file was skipped.
After an animated PNG the page no longer names a `--fix` command that the command line refuses. It says that Stillfield cannot write a reduced flash animated PNG yet.
The README now names the delayed-picture Matroska and WebM limit and a tested MP4 stream-copy workaround for some files.

## 0.8.0

Animated or doubtful WebP is now reported as not checked, because Stillfield could pass one without reading all of its animation. The command line and browser page refuse it, also under a video or picture name. The Action's automatic scan warns about an animated or doubtful WebP file with a `.webp` name, gives exit 2 for one named `.png` or `.apng`, and does not look at names outside its list, such as `.jpg`. A web address is screened as a page with a warning. Still WebP works as before, unless its sizes do not add up.

Animated PNG (APNG) files are now screened as animations on the command line and web page, including every PNG colour type and bit depth, Adam7 interlacing, disposal, blending, looping, transparency, truncation and damaged frame handling. On the command line one is checked under a `.png` or `.apng` name; under any other name it is reported as not checked. The web page reads an animated PNG by its contents, under any name. When no background is given and the white screen does not fail, a transparent APNG is screened again over #000000, as a transparent GIF is; the worse result, including a warning, counts. Transparent GIFs now use that same worst-of-two rule, so a warning over either background is no longer hidden by a pass over the other. Memory for decoded pictures is bounded on both paths, and a browser too old for PNG decompression is told to use the command line. `--fix` refuses APNG input plainly and writes nothing. An animated PNG whose picture data is interrupted by another chunk is marked incomplete, because Chromium stops drawing the picture there. `--fix` on a transparent GIF that only warns over black now writes it flattened over #000000.
A general flash failure now also says whether a measured whole search field or only a measured quarter of one flashed as a whole. The fact is measurement only and does not change the result.
The Action also looks at changed `.png`, `.apng` and `.webp` files. With the default extension list, static pictures are skipped. A checked video or animation fails the job when it flashes fast enough over a large enough area at the size checked. A damaged PNG animation with no failure found gives exit 2. An animated PNG under another name of the default list, such as `.mp4`, is reported as not checked with exit 2; one named `.webp` only gets a warning. This scan does not look at names outside the list, such as `.jpg`. An animated or doubtful WebP renamed `.png` or `.apng` is refused as not checked. An animated or doubtful WebP file named `.webp` gets a warning, while a still `.webp` is skipped. To leave them out, set `extensions` without png, apng and webp. Writing the exact default list in the same order behaves like the default; another order is hand-set and strict. With the default changed-file list, a changed `.png`, `.apng` or `.webp` that is only a Git LFS pointer is named in a warning, never counted as screened and never passed, because it is not known whether it is animated. Pointer-only GIF and video files remain errors.
A damaged APNG that browsers still play is screened and marked incomplete.
A cut looping APNG is screened while looping over the frames that can be read, because measured browsers loop those frames even when the end of the file is missing; the file remains incomplete. When the web page's decoded-picture memory limit stops an APNG early, its readable frames are still screened only once because the browser continues with frames the page has not read.
The added mean-field measurement never alters the WCAG verdict. Ten pictures of 0.1 s are treated as one second when floating point addition lands just below it.
When a browser's shown MP4 track ID names cover art rather than a playable video track, the track choice is not treated as certain.

## 0.7.2

HDR video labelled Display P3 is now converted from Display P3. It was read as BT.2020, so a flashing pink could count as saturated red. Dark reds were read too bright in the same way: a red that is almost black can now be under the black floor, as the same red in an SDR file is.
Reduced flash videos now keep the colour labels of SDR sources when the encoder path can keep them. When it does not keep a source matrix, even an SDR one, or converts an HDR or wide gamut source to sRGB, the note says so. Missing labels are written explicitly, with BT.709 chosen for HD and BT.601 for SD as players do.
The web page warns when an MP4 or MOV has more than 1,000,000 samples and is sampled instead of being read frame by frame.
The web page says nothing when a healthy MP4 ends with an ID3 tag or a free space box. When the end is otherwise uncertain, a cut inside any other box still makes it say the file may be cut short.
A fragmented MP4 whose media lies in another file is not called cut or missing its end; because those bytes cannot be checked, nothing is then said about its end.
The web page no longer says that a video has no picture when it is the browser that cannot decode it.
`--crop` with a `file://` media address now refuses it as a media address instead of calling it a page.
An MP4 whose last picture has a stated length of zero, as ffmpeg 7.1 can write, is now reported incomplete when ffmpeg does not read that picture, instead of passing a file whose last change was never screened.
A fragmented MP4 cut after a fragment table whose media bytes never arrived is now named as missing its end, even when ffmpeg exits without a word.
BT.470 gamma 2.2 and 2.8 transfer labels no longer stop `--fix`; the encoder is given the words ffmpeg knows, and a colour word it cannot take is left out and named in the note.
A fragmented MP4 whose first fragment box is cut off is now incomplete, including when the first pictures were in the initial movie table.
HDR light hidden behind fully transparent pixels no longer causes an HDR warning; partly transparent light counts only by how much can be seen.
A reduced MOV written by ffmpeg's fallback MPEG-4 encoder no longer stretches the brightness of a full range source, and its colour note is checked against the written file and a decoded frame.
The web page reads the timing of the video track expected to be shown. With several video tracks in an MP4 or MOV it warns when it cannot confirm that track, also when the browser marks more than one as selected, so it never gives a clean pass from uncertain timing.
A JPEG or PNG cover that ffmpeg stores in an MP4 as a track of its own is not counted as a second video.
With ffmpeg 8.0, HDR and wide gamut 4:2:0 video shown at its own height (`--display native`, `--crop`, `--fix`) is no longer read with wrong colours, which hid red flashes and gave `--fix` copies wrong colours.
A segment index that lists media bytes past the end of a fragmented MP4 now makes the command incomplete even when the file stops exactly at a box boundary.

## 0.7.1

Fragmented MP4 files with a provably missing end are now reported incomplete even when every displayed picture can be read.
MP4 files written by ffmpeg 7.1 now keep their frame times on the web page when the last picture has no stated length, instead of causing a long blind scan.
The note about transparent GIFs now names both backgrounds, white and #000000, when both were screened.
