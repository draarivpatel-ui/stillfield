# Stillfield specification

This file defines what Stillfield measures and why. Every rule below cites the primary source it comes from.
Where a source is ambiguous, the choice is stated and labelled. Sources were opened on 2026-11-16 unless noted.

Stillfield **screens** content for flashing that can trigger seizures in people with photosensitive epilepsy. It
does not certify anything, it is not medical advice, and a pass is not a guarantee. IRIS, PEAT and every small
checker listed below say the same about themselves.

## 1. Sources

| Source | Opened | What it gives |
| --- | --- | --- |
| WCAG 2.2, W3C Recommendation 12 December 2024, https://www.w3.org/TR/WCAG22/ | yes | SC 2.3.1 text (normative), definitions of "flash", "general flash and red flash thresholds", "relative luminance" |
| Understanding SC 2.3.1, https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html | yes | Informative notes: 341 x 256 CSS px block, the 87,296 CSS px sentence, analyse at the largest scale, loop GIFs, BT.1702 quote for non sRGB, the WCAG 2.2 red flash formula |
| Trace Center PEAT page, https://trace.umd.edu/peat/ | yes (the page, not the tool) | PEAT's wording of the area rule: "one quarter of any 341 x 256 pixel rectangle ... viewed at 1024 by 768"; detects general flash, red flash, extended flash warnings |
| ITU-R BT.2100-3 (02/2025), BT.2087-0 (10/2015), Report BT.2408-7 (09/2023), https://www.itu.int/rec/R-REC-BT/en (English PDFs, opened 2026-12-24) | yes | PQ and HLG transfer functions, the HLG system gamma of 1.2 at 1,000 cd/m2; BT.2020 and BT.709 primaries; HDR reference white of 203 cd/m2 |
| ITU-R BT.1702-3 (11/2023), https://www.itu.int/rec/R-REC-BT.1702-3-202311-I/en (English PDF) | yes | Broadcast rule: 20 cd/m2 change with darker image under 160 cd/m2 on a 200 cd/m2 SDR display; more than three flashes (six changes) in any second; 25% of the displayed screen; the five second note; Annex 4 adaptive temporal filtering |
| EA IRIS, https://github.com/electronicarts/IRIS, BSD-3-Clause, last push 2025-01-14 | yes, through the GitHub API | Algorithm and thresholds read from `src/Flash.cpp`, `FlashDetection.cpp`, `TransitionTracker.*`, `RedSaturation.h`, `config/appsettings.json` |
| Ofcom guidance note on flashing images | **not opened**: www.ofcom.org.uk answers robots.txt with HTTP 403, so no page was fetched | nothing is taken from it |
| ISO 9241-391 | **not opened** (paid standard) | only what WCAG quotes from it |
| Harding FPA | **not opened** (commercial tool) | nothing |
| w3c/wcag discussion 5189, https://github.com/w3c/wcag/discussions/5189 | yes, 2026-12-24 | the spatial counting question, unanswered there |
| Jordan, "Evaluating Conformance of Video Safety Tools for Photosensitive Epilepsy" (2025), https://pmc.ncbi.nlm.nih.gov/articles/PMC12249941/ | yes, 2026-12-24 | validation advice that the same pixels should be involved in the flashes |

## 2. The rule (WCAG 2.2, normative)

SC 2.3.1: "Web pages do not contain anything that flashes more than three times in any one second period, or the
flash is below the general flash and red flash thresholds."

Definition, "general flash and red flash thresholds": content passes if **any** of these is true:
1. "there are no more than three general flashes and / or no more than three red flashes within any one-second
   period; or"
2. "the combined area of flashes occurring concurrently occupies no more than a total of .006 steradians within any
   10 degree visual field on the screen (25% of any 10 degree visual field on the screen) at typical viewing
   distance"

So content **fails** only when, in some one second period, there are more than three flashes **and** the flashes
that occur together cover more than the area limit inside some 10 degree field.

- **General flash**: "a pair of opposing changes in relative luminance of 10% or more of the maximum relative
  luminance (1.0) where the relative luminance of the darker image is below 0.80".
- **Transition** (Note 2): "the change in relative luminance ... between adjacent peaks and valleys in a plot of
  relative luminance ... against time. A flash consists of two opposing transitions."
- **Red flash**: "any pair of opposing transitions involving a saturated red". Note 3 (new in 2.2) gives the
  working definition: one transition is to or from a state with R/(R + G + B) >= 0.8, and the difference between
  the states is more than 0.2 in CIE 1976 u'v'.
- **Exception**: "a fine, balanced, pattern such as white noise or an alternating checkerboard pattern with
  'squares' smaller than 0.1 degree ... on a side does not violate the thresholds."

## 3. Formulas

Relative luminance (WCAG 2.2 definition, Note 1): for 8 bit sRGB, `c = v/255`; `c <= 0.04045 ? c/12.92 :
((c + 0.055)/1.055)^2.4`; `L = 0.2126 R + 0.7152 G + 0.0722 B`. Stillfield uses a 256 entry lookup table built
from this formula (IRIS does the same with a stored table).

Chromaticity (Understanding 2.3.1, from ISO 9241-391), with R, G, B the linearised values above:
```
X = 0.4124564 R + 0.3575761 G + 0.1804375 B
Y = 0.2126729 R + 0.7151522 G + 0.0721750 B
Z = 0.0193339 R + 0.1191920 G + 0.9503041 B
u' = 4X / (X + 15Y + 3Z)      v' = 9Y / (X + 15Y + 3Z)
distance = sqrt((u'1 - u'2)^2 + (v'1 - v'2)^2)
```
Hand computed check values (tested in `test/color.test.ts`): white (255,255,255) gives u' = 0.1978, v' = 0.4683
(D65); pure red (255,0,0) gives u' = 0.4507, v' = 0.5229; their distance is 0.2588 (> 0.2). Relative luminance of
sRGB 128 grey is 0.2159.

**Saturation ratio.** WCAG does not say whether R/(R+G+B) uses encoded or linear values. The sentence that
introduces R, G, B for the XYZ step says they are "as specified in 'relative luminance' definition", which is
linear. Stillfield uses linear values (IRIS does too: its red test runs on the linearised frame).

**Black has no chromaticity.** At (0,0,0) the u'v' denominator is zero, and near black the ratio R/(R+G+B) is
dominated by noise: an H.264 pixel of (3,0,0) is "saturated red" by ratio. Stillfield treats any state whose linear
R+G+B is below 0.01 as achromatic (the D65 white point) and never saturated red. **This is a deviation from the
bare WCAG text**, the same rule the MIT licensed Flash Check extension uses (`RED_MIN_LINEAR_SUM = 0.01`, see
THIRD_PARTY.md). It is configurable (`redBlackFloor`, set 0 to disable). Linear R+G+B = 0.01 is about sRGB
(26,0,0): a red darker than that cannot make a red transition.

## 4. Area: the one reading Stillfield uses

The W3C text states the area two ways:
- **Normative** (the Recommendation): 25% of any 10 degree field. Note 1 says a 341 x 256 px rectangle at 1024 x 768
  "will provide a good estimate of a 10 degree visual field". 25% of 341 x 256 is **21,824 px**.
- **Informative** (Understanding): "the combined area of flashing becomes 341 x 256 CSS pixels, or a flashing area
  of 87,296 CSS pixels", which is the whole field, four times the normative limit.

**Stillfield uses the normative reading by default: more than 21,824 CSS px flashing together inside any
341 x 256 CSS px window fails.** Why:
1. The Recommendation is normative; the Understanding document is not, and its sentence equates the size of the
   field with the size of the limit, which the normative text explicitly does not do ("25% of any 10 degree visual
   field").
2. PEAT, the tool W3C lists in its resources, states the rule the same way ("one quarter of any 341 x 256 pixel
   rectangle").
3. It is the stricter reading. For a screening tool a false alarm costs a second look; a false pass can cost a
   seizure.

Two other readings are selectable with `--area`, and every report gives the measured area in CSS px so a reader can
apply any of them:
- `understanding`: more than 87,296 CSS px inside any 341 x 256 window.
- `frame`: more than 25% of the whole frame (ITU-R BT.1702 "25% of the displayed screen area", the rule IRIS uses).
  This is the mode used for comparing against IRIS.

**Display size.** Area depends on how big the content is shown. Understanding 2.3.1: "Content should be analyzed
at the largest scale at which a user may view the content ... the video should be analyzed for risks at full
screen." Defaults, each overridable with `--display WxH` (CSS px):
- Video files: fitted inside the 1024 x 768 reference screen (full screen at the WCAG reference size). A 16:9 video
  is assessed at 1024 x 576 CSS px.
- GIFs and image sequences: their own pixel size, 1 image px = 1 CSS px (how a page shows an `<img>` by default).
  GIF bytes under a `.webp` name are the one exception: automatic display fits the picture inside the 1024 x 768 reference screen when that is larger, because 0.8.1 read that name through the video path and the stricter answer is kept.
- Web pages: the viewport in CSS px (default 1024 x 768, device scale factor 1).

`--display WxH` in the CLI, the Action and the MCP tool means the content is shown at exactly W x H CSS px (it is
stretched if its shape differs). The web page's "Fit in W x H" choices instead fit the media inside a screen of that
size and keep its shape; the report always gives the size used in `settings.display`.

**Crop.** The command line `--crop` screens one rectangle of a file as if it were the whole picture. `W:H` names the
largest centred rectangle of that shape; `WIDTHxHEIGHT+X+Y` names an exact rectangle. Both are measured in pixels of
the complete shown picture after display rotation and non square pixel correction. This is the picture a person
sees, and the centre crop CSS `object-fit: cover` makes; ffmpeg calls the same operation crop. Aspect rectangles are
rounded to whole source pixels (the centre rounding follows ffmpeg's crop), and an exact rectangle outside the
picture is an error. The cropped part is then the
content: automatic and explicit display sizes apply to it, and the area limit, 10 degree field and `frame` area share
are measured inside it. This is a deliberate screen of one version, not missing coverage of it, so `complete` is not
made false. Every cropped report carries the rectangle and the complete picture size in `settings.crop`, a media note
says that a pass says nothing about the rest, and the SARIF run carries the same rectangle. Pages are refused because
their pictures can have their own sizes and placements; `--fix` is refused because repairing only a crop of a file
would be ambiguous. The web page and the MCP tool do not offer cropping.

When the whole frame at the display size is no bigger than the area limit, nothing in it can fail. If part of it
still flashes more than three times a second, and that area scaled up to the frame fitted in 1024 x 768 would be
over the limit, the report adds a `small-frame` warning that names the rate and both areas and asks for a screen at
the size the content is really shown (chat apps, full width images and lightboxes show small GIFs larger). One tiny
blinking detail does not trigger it.

## 5. Detection algorithm

1. **Resample** each frame to a grid of cells 2 x 2 CSS px at the display size, averaging **linear** RGB (light
   adds linearly; Note 4 of the luminance definition says to use the average colour of dithered areas). A cell is
   about 0.06 degree at the reference viewing distance (341 px = 10 degrees), under the 0.1 degree pattern
   exception, so balanced patterns finer than a cell average out and coarser ones do not.
   For exactly 2 x 2 source pixels per cell, the RGB and RGBA paths average each pair horizontally, then average
   the two rows. Each average is rounded to Float32 as in the general area filter. If all three linear values
   equal the preceding frame's values exactly, the thresholds are unchanged and the cell has no pending
   transitions or red side to expire, its trackers can stay as they are. The cell still contributes to the
   frame's mean luminance. Time, window counts and warnings advance on every frame.
2. **Luminance transitions**, per cell. A zigzag tracker holds the last confirmed extreme (peak or valley) and the
   running extreme of the current leg. A leg counts as a transition **at the first frame where** it spans 0.1 or
   more from the last extreme **and** its darker end is below 0.8. For a rising leg the darker end is the start;
   for a falling leg it is the current value, so a fall that starts above 0.8 counts once it goes below 0.8.
   When the signal reverses by 0.1 or more from the running extreme, that extreme is confirmed and a new leg
   starts. Small wobbles under 0.1 never start a leg; slow fades are one leg each.
3. **Red transitions**, per cell. Each state is either saturated red (R/(R+G+B) >= 0.8, linear, above the black
   floor) or other. A transition is counted when the colour is
   more than 0.2 in u'v' from any state of the other side seen since the last counted transition, and counted
   transitions swap sides. When a second passes without one, the next can go either way. The tracker keeps the
   outermost states of each side in 8 directions instead of all of them, so a pair up to 0.2019 apart (0.9 %) can
   be overlooked. So a red flash that starts from a pink in between (within 0.2 of both red and grey) and smooth multi frame
   red fades are both counted (proof clips `fail-red-pink-start`, `fail-red-smooth-4hz`).
4. **Counting.** Each cell keeps the timestamps of its recent transitions. Time is the frame timestamp in seconds
   (variable frame rate is fine). A cell's count at time t is the number of its transitions with timestamp in
   (t - 1 s, t]. That window holds exactly the frame to frame changes that happen inside one second of frames. A
   flash is two transitions, so **more than three flashes means 7 or more transitions** (IRIS: fail when
   transitions > 6; BT.1702: "more than three flashes (i.e. six changes in luminance)"; Flash Check: same).
5. **Area.** On every frame, for each count level k, the cells with count >= k are summed into 4 x 4 CSS px blocks
   (2 x 2 cells) and a summed area table finds the window holding the most such area. The window is the 341 x 256
   CSS px field rounded up to whole blocks (344 x 256 CSS px at 1:1, never smaller than the field, so the search
   is slightly conservative), placed at 4 CSS px steps. When a position between blocks could change the field rate
   or the area at 7 transitions, the search also checks every cell position (2 CSS px steps). In `frame` mode it is the whole frame. The **field rate** at time t is the largest k for which that area is over the limit. This is
   "the flashes of a region at least as big as the limit".
6. **Flashes that change place, warning only.** WCAG does not say whether flashes in different places of one field
   count together: w3c/wcag discussion 5189 asks that question and is unanswered, while Jordan (2025) says a proper
   algorithm ensures that the same pixels are involved in the flashes. So this count never decides pass or fail and
   never changes `wcag231`. Each window is also counted as a whole: it makes a transition when the area in it that
   goes up in one frame, less the area that goes down (or the other way round), is over the limit, and its last
   transition went the other way. When this whole-field count reaches 7 transitions in a second while the per cell
   count of step 5 does not, the report adds a `general-spatial-flash` or `red-spatial-flash` warning with its rate,
   area, times and field. Taking the difference leaves out things that only move. It also means adjacent counterphase
   handovers, where equal areas rise and fall in the same frame, are not noticed.
7. **Mean luminance of the field, measurement only.** For the measured fact added to a general flash failure,
   Stillfield follows the mean relative luminance of each search window as a whole. The mean is taken over the
   linear luminance of the analysis cells inside the window. Two sizes are measured: the same rounded search
   window of step 5, and a quarter of it (half its width and half its height, each rounded up to whole blocks).
   Positions move in steps of three blocks, 12 CSS px at the reference scale, and always include the last position
   flush with the right and lower edges. Each mean curve uses the peak and valley
   rule of step 2 without change: opposing changes of 0.1 or more whose darker end is under 0.8, and 7 or more
   transitions in one second is more than three flashes. The quarter size is measured because a uniform flash just
   over the normative area limit can fill a quarter of a field while moving the mean of the whole field by less
   than 0.1. This measurement never decides pass or fail and never changes `wcag231`; the report says whether a
   whole field mean, only a quarter field mean, or neither reached that rate. It is a measurement of scale, not a
   cause. Because the measured positions stand 12 CSS px apart at the reference scale, a negative answer means those
   measured large means did not flash, not why the per cell count did.
8. **Verdict.**
   - `fail`, general: field rate for luminance >= 7 transitions (more than 3 flashes) at any time.
   - `fail`, red: same for red transitions.
   - `warn`, at the limit: field rate exactly 6 (3 flashes in a second). WCAG allows it; capture timing can push it
     either way.
   - `warn`, near the area limit: more than 3 flashes a second over 80% to 100% of the area limit.
   - `warn`, flashes that change place: the whole-field count of step 6 is over the limit while the per cell count
     is not (`general-spatial-flash` or `red-spatial-flash`). WCAG does not say whether these count, so this never
     changes `wcag231`.
   - `warn`, extended flashing: field rate >= 4 (two flashes or more a second) for 4 s or more within 5 s. This is
     IRIS's "extended failure" and BT.1702's five second note. WCAG has no such rule, so it never changes the
     WCAG result.
   - `warn`, bright HDR flashes (`hdr-flash`): WCAG counts no flash whose darker side is 0.8 or more of white. For HDR,
     BT.1702 does: 20 cd/m2 while the darker image is below 160 cd/m2, and a Michelson contrast of more than 1/17
     above. HDR video is counted a second time by that rule, with the rate and area of steps 4 and 5. When only that
     count is over the limit, the report warns; it never changes `wcag231`.
   - `warn`, small frame: see section 4.
   - `warn`, coverage (not fully screened): `incomplete` (decoding stopped early, the file is shorter than it says,
     ffmpeg reported damaged data, a length cap was reached, a page capture timed out), `sample-rate` (the content
     was sampled more slowly than it plays, or its frame rate is unknown), `uncontrolled-content` (animated images,
     SVG animation or frames in a page, which play outside the page clock), `no-frames`. These set
     `complete: false`.
   - `pass`: none of the above.
   The report always carries `wcag231: "pass" | "fail"` separately from the overall `verdict`, and `complete`. When
   `complete` is false a `wcag231` pass covers only the part screened, and the text output says "Not fully
   screened". The CLI exits 2 (could not run) when the file could not be read in full and no failure was found in
   the part read; the Action counts that file as an error.

**Concurrency.** In step 5, cells only count toward the area while each one is itself over the rate in the same one
second window. Two regions flashing in counter phase each count (each region flashes; together they are the "combined
area"). Flash Check does the same; IRIS's whole frame mean cannot see counter phase flashing at all.

**Known limits** (also in the README):
- A flash that changes place and also builds up over several frames is not seen by step 6, which looks at the change
  of one frame.
- Fast motion of high contrast detail (fast scrolling text, a pan across a fence) changes each cell's luminance
  even though the scene is not "flashing" as a whole. Stillfield can count that as flashing. Harding style
  analysers that use region mean luminance count less of it.
- Spatial patterns (BT.1702 Guideline 2, IRIS pattern detection) are not checked. 2.3.1 is about flashes.
- Display gamma, brightness and viewing distance are unknown. Content is treated as sRGB on an sRGB display
  (WCAG Note 3: "authors should evaluate using sRGB colorspace"). HDR and wide gamut sources are converted to sRGB
  (section 6) and the report says so.
- Interlaced video is screened frame by frame. A flash that changes with every field (25 or 30 a second) is a picture
  of steady stripes in the frames and is not seen. The report says when a video is interlaced.
- When Stillfield samples (page capture, the web page seeking a video), rates under 20 fps can hide fast flashing
  between samples: `low-frame-rate` is then a warning. For decoded video, GIFs, APNGs and PNG files the frames are the
  content, so a low frame rate is only noted (`info`).

## 6. Media handling

- **Container signatures**: moving media bytes win over a misleading `.png` or `.apng` name on the command line, and GIF bytes win over a misleading `.webp` name.
  A file starting with the GIF87a or GIF89a header is decoded as a GIF. One starting with the EBML header (WebM or
  Matroska) or an AVI RIFF header is decoded by ffmpeg as video. For ISO BMFF, Stillfield reads the major and
  compatible brands of the `ftyp` box. Registered HEIF sequence brands such as `msf1`, `avis` and `hevc` mean video.
  Still HEIF major brands such as `avif`, `heic`, `heix`, `mif1` and `miaf` are not moving. Generic or unknown
  brands such as `isom` and `mp42` stay video because they do not say whether the file holds pictures or sound.
  MP4, MOV, M4V and 3GP use this `ftyp` path. MPEG-TS, FLV and a MOV without `ftyp` are not detected under picture
  names. In the Action's default scan these signatures also select files named `.webp`; a non-GIF, non-WebP `.webp` file is still
  opened by the older rules and normally reaches ffmpeg. There a still AVIF or HEIF/HEIC photo without a sequence
  brand, a complete one-picture GIF, and one missing only its end byte are skipped as still files. A picture-named
  file is also skipped when ffprobe reads its container and finds no video stream, whatever the container. That
  quiet case is only the default scan; the command line, `paths` and hand-set extensions keep the no-video error.
  A file ffprobe cannot open stays loud. A file cut off before its video track can open as a file with no video and is
  then skipped, and so is a GIF cut right after its first picture. On the command line a one-picture GIF named `.png`, `.apng`,
  `.webp` or `.gif` is still screened. PNG, APNG and WebP signatures do not overlap these bytes, so their existing rules still
  decide those files. GIF bytes under a video name such as `.mp4`, `.webm` or `.mov` are not detected and still go through ffmpeg once, as in 0.8.1.
- **Video**: decoded by the system ffmpeg (4.4 or newer; `-vsync passthrough` before 5.1, `-fps_mode` after) to
  rgb24 at the display size (area scaling), frame timestamps kept. ffmpeg applies the stream's display rotation
  while decoding, so a quarter turn swaps the size used. If ffmpeg is missing the
  CLI says so and exits 2. ffmpeg's area scaling averages gamma encoded values before the linear cell average of
  section 5, so very fine detail (1 px lines) flashing at full contrast reads slightly lower in luminance change
  than a linear downscale would give; flashes over areas bigger than a few pixels are not affected.
  ffmpeg exits 0 on many truncated or damaged files and simply stops, so after decoding Stillfield compares the
  frames read with the frame count and length the file states (stream duration, Matroska DURATION tag, frame count
  over frame rate) and with ffmpeg's error messages. The end of what was read is the last frame's timestamp plus
  its own duration (ffmpeg 6.0 and newer report it; otherwise one average frame), so a variable frame rate file
  that holds its last frame for seconds is not short; when every stated frame was read there is no gap. Anything
  more than 0.5 s or half a second of frames short, or any decoder error, gives an `incomplete` warning. ffmpeg
  7.1 can write a file whose last picture has a stated length of zero, and ffmpeg does not pass that picture
  through when the frame times are kept: the picture never reaches the screen. When the sample table shows exactly one
  shown picture more than ffmpeg read and the last picture in decode order has a zero length, the screen is
  incomplete and the report says why. Edit lists, a first picture before the start and pictures hidden by either
  are counted out before the comparison, so a healthy file is not named. A fragmented MP4 without a total length
  (no `mehd` box) states only the length of the fragments present. A fragment table names the bytes of its media;
  when they reach past the end of the file the end is missing, however cleanly decoding stops. Only a cut at the
  exact end of a fragment's media, before the first byte of the next fragment, cannot be told from a complete
  shorter file.
  The picture is screened as a screen shows it:
  - With `--crop`, decoding first normalises rotation and pixel shape, cuts the rectangle exactly (odd positions and
    sizes included), and scales only that part to the display size.
  - Pixels that are not square are stretched to their shape before the size on the screen is worked out.
  - PQ and HLG video, and video with BT.2020 or Display P3 primaries, is decoded to 16 bits and converted to sRGB:
    the BT.2100 transfer function (HLG on a 1,000 cd/m2 display), 203 cd/m2 as relative luminance 1.0, the sRGB
    primaries, then clipped. HDR video that is not labelled Display P3 is read as BT.2020. Read as if it were sRGB, the red
    (255, 0, 0) of a BT.2020 HDR video has a saturation ratio of 0.66 and would not count as saturated.
  - Other video is treated as sRGB. When the file names no colour matrix, BT.709 is used when the smaller side has at least 720 pixels and BT.601
    below, as Chrome does.
  - Transparent pixels are composited over `--background` (default white). The alpha layer of VP8 and VP9 needs an
    ffmpeg with libvpx; without it the report has an `incomplete` warning.
  - Among several video tracks the default one is screened, as players do. Cover pictures and tracks of a single
    frame (the still in an animated AVIF) are passed over when the container names the number of frames; Matroska does not.
    When a browser supplies a shown track ID, it is checked against every video track before filtering those covers:
    a confirmed playable track is certain, while an ID that names only cover art leaves the fallback uncertain.
- **GIF**: decoded in JavaScript, in Node and the browser: omggif (MIT) reads the blocks, Stillfield decodes the
  pictures one at a time and handles disposal, transparency and loop markers the way browsers do (`NETSCAPE2.0` and
  `ANIMEXTS1.0`; a graphic control block holds for one image; disposal 4 is read as 3; an index that is not in the
  colour table is black; the picture is at least as large as its first frame, and a file that would need over 512 MB
  for that is refused). Node screening keeps the composited pictures when they fit the fixed
  `GIF_FRAME_CACHE_BYTES` budget (256 MiB of composited RGBA pictures). Larger GIFs decode each picture when it
  is needed, and loops, `--fix` and the second screen over black for a transparent GIF decode the compressed file
  again. This removes retention of the
  composited RGBA pictures for large files, not every length dependent allocation: compressed bytes, frame metadata
  and the analyzer's times and timelines still grow with input length. The 512 MB refusal covers only the grown
  first frame case; there is no general canvas dimension, compressed byte or frame count limit, so huge inputs can
  still exhaust memory. A frame whose picture data stops early gives an `incomplete` warning when a report can be
  built; some cut files end as an input error with exit code 2 instead of a report.
  Understanding 2.3.1: "For short clips that might be looped (such as GIF animations), the content should be
  analyzed while looping." A looping GIF is analysed for at least two full loops and at least 6 s, including the
  last frame to first frame wrap. A looping GIF whose structure is cut short is analysed the same way over the frames
  that can be read, because measured browsers loop those frames even when the trailer or the end of the last picture is
  missing; the file is incomplete. When a GIF has transparent pixels, no `--background` was given, and the screen
  over white does not fail WCAG 2.3.1, Stillfield screens it a second time over `#000000`. The worse result counts,
  failure before warning before pass. When both warn and white warns only because the file is incomplete, a flash
  warning over black is kept. When the dark report is kept, it gives `flash-on-dark-background` (naming
  `#000000` and, for a failure, `--background ffffff`); `--fix` then flattens onto `#000000` as well.
  Frame delays of 0 or 1 hundredth of a second are played at 100 ms by common
  browsers; Stillfield follows that and says so in the report's media notes. The browser behaviour was measured in
  Chromium by `test/gif.test.ts` (0 and 1 hundredth play at about 10 changes a second like 10 hundredths; 2
  hundredths at about 45 a second, not raised).
- **APNG**: decoded in JavaScript, in Node and the browser, from the PNG chunks themselves. On the command line an animated PNG is checked under a `.png` or `.apng` name, in any case. Under any other name it is refused as not checked with `This is an animated PNG with another name. Rename it to .png and check it again.`; in the Action's default scan one named `.webp` is warning-only. The web page reads an animated PNG by its contents, under any name. The reader checks the
  PNG signature, increasing sequence numbers, frame bounds and the declared frame count. The normal order is acTL
  before the first fcTL. One first fcTL before acTL is read when no picture data has started, because Chromium,
  Firefox and WebKit all still play that order; the file is incomplete. More disorder is an input error. The default
  image is decoded as the first animation frame only when the first fcTL comes before IDAT, as the PNG third edition
  specifies; otherwise it is skipped as an animation frame, but its compressed image is still checked. A separate
  default image that cannot be decoded leaves the readable animation incomplete because at least one browser still
  plays the animation. An APNG with no IDAT at all is refused: Chromium and Firefox show a broken image and the
  WebKit probe crashed its page, so there is no browser animation to screen. A nonempty IEND is incomplete, not fatal,
  because the three measured browsers still play the animation.
  A bad CRC in a critical PNG chunk is damage. A bad CRC in an APNG control or data chunk is decoded leniently when
  the structure is still readable, because at least one browser still shows that animation; it always carries a note and an
  incomplete warning. A bad CRC in another ancillary chunk makes only that chunk ignored, with a note, as browsers do; unknown ancillary chunks and bytes after IEND are ignored with
  notes. It reads every colour type and bit depth of PNG, PLTE and tRNS, non-interlaced and Adam7 interlaced
  data. A 16 bit sample is reduced to its high byte, the behaviour of Chromium's PNG decoder and WebKit; Firefox
  scales instead, so one-step differences are possible there. gAMA, iCCP, sRGB and cICP are treated exactly as they
  are for still PNG input: the numeric samples are used as sRGB and no extra colour transform is applied.
  Each frame is inflated with a hard output limit of the exact scanline bytes its dimensions allow, so a small zlib
  stream cannot expand beyond the picture being decoded. Bytes after the end of the zlib stream are ignored, as the
  PNG text says; a stream that ends too early is damaged. When deflate data inflates fully but its Adler checksum is
  wrong, Chromium, Firefox and WebKit still show the inflated picture, so Stillfield screens that picture and counts
  the frame as damaged; the same checksum damage in a separate default image is damage too. IDAT or fdAT data
  interrupted by any other chunk, whole or damaged, leaves the file incomplete. The standard asks this only of IDAT
  and lets another chunk stand between fdAT parts, but Chromium ends the frame's picture there and leaves the rest
  transparent, which can flash. Frames are composed in the order browsers use: the canvas
  starts transparent black for every play, disposal 0 leaves it, disposal 1 clears the frame rectangle, disposal 2
  restores the picture before the frame, blend 0 replaces and blend 1 alpha composites straight alpha source over.
  The flattened result is composited over `--background` (default white) for screening.
  The timing rule is the browser rule: the fractional delay is read in whole milliseconds, values from 0 through 10
  ms play as 100 ms, and delay_den 0 means 100 as the specification says. This is checked against real browsers and
  noted in the report. `num_plays` means the total number of plays, with 0 for ever (unlike a GIF loop count, which
  counts extra loops). A looping APNG is analysed for at least two full plays and at least 6 s, including the seam;
  a finite animation is never played more times than its own count. A looping APNG whose chunk structure is cut short is
  analysed while looping over the frames that can be read, because measured browsers loop those frames; the file is
  incomplete. A page decode stopped by the decoded-picture memory limit is screened for the readable play once rather
  than joined to its own start, because the browser continues with frames the page has not read. Transparent APNGs get the same second screen
  over `#000000` as transparent GIFs, with the worse result counting and the same incomplete-tie rule as GIFs.
  Damaged structure is never a pass. A bad critical chunk CRC, impossible colour format, bad sequence
  number, frame outside the canvas or missing palette is an input error. A bad APNG control or data chunk CRC is
  incomplete instead. A frame count that does not match the file, a missing IEND or a broken frame stays incomplete
  instead: frames up to the declared count are screened, extra frames are left unplayed as browsers do, and the
  warning never permits a plain pass. When compressed frame data cannot produce a picture, Stillfield treats its
  rectangle as transparent: with blend SOURCE the transparent rectangle replaces the picture, and with blend OVER it
  is a no-op so the previous picture stays. Browser repair behaviour differs by damage kind, but every such file is
  incomplete. IDAT outside the default image, including in a later frame, is not used and is named in a note. Node screening uses the same fixed 256 MiB decoded frame memory budget as GIF
  (`APNG_FRAME_CACHE_BYTES`) and replays compressed data for larger animations. The web page materialises at most
  that much decoded APNG picture memory; past it the file is incomplete with a plain message. The canvas is capped
  at 2^24 pixels in both places. A browser without DecompressionStream cannot check an animated PNG on the page and
  is told to use the command line. Compressed input bytes, frame metadata, analyzer times and timelines still grow
  with input length, as they do for GIF.
- **WebP**: Stillfield does not check animated or doubtful WebP yet. Files are refused as not checked in the command line and browser page, including under a video or picture name; the Action's automatic scan warns about an animated or doubtful WebP file with a `.webp` name and gives exit 2 for one named `.png` or `.apng`; it does not look at names outside its list, such as `.jpg`. A web address is screened as a page with a warning. A physically complete still WebP follows the same ffmpeg video path as before, even when its RIFF size only leaves out the final padding byte that is present; other sizes that do not add up are refused.
- **Image sequences**: a folder of PNG files in name order, `--fps` (default 30). Transparent pixels are composited
  over `--background` (default white), as GIFs and APNGs are. An animated PNG inside such a folder is refused with
  exit 2: it is one animation of its own, not one still frame of the folder. A `.png` or `.apng` file given directly
  is read from its chunks when it starts with the PNG signature; the chunks say whether it moves. GIF and video
  container bytes under those names follow the container signature rule above.
- **Web pages**: Chromium through Playwright, viewport in CSS px, page clock installed before load and stepped by
  exactly one frame interval per capture; CSS and Web Animations are paused and stepped to the same time; videos
  are paused and seeked. A script that runs before the page's own keeps every shadow root the page makes (open or
  closed), so videos and animations inside web components are stepped too. What the page clock cannot control is
  named in the report: animated images (GIF with more than one frame, APNG, animated WebP, AVIF sequences, SVG
  files with SMIL or CSS animation or an embedded animated image, as
  `<img>`, SVG `<image>`, `<object>`, `<embed>`, image inputs, CSS backgrounds, `content`, list and border images,
  masks, and `::before`, `::after` and `::marker` backgrounds and `content`; each is fetched again, with the page's
  cookies and referrer and at most 64 MB whatever the server states, and its bytes checked. Only a known still
  format (PNG without animation, JPEG, still WebP, single frame GIF, still AVIF, BMP, ICO, an SVG with no animation whose embedded `data:` URIs are all such stills)
  counts as checked; any other image, or one that could not be read, is named whatever its URL looks like, except a
  missing local file or an image the browser itself only got a 404 or 410 for, which shows nothing), SVG SMIL
  animation, frames (iframes), closed
  shadow roots declared in the HTML (which page scripts cannot reach; counted over the DevTools protocol), videos
  (sampled at the capture rate) and seeks that took over 1.5 s. The page is listed before and after the capture,
  and images loaded during it are added, so content added later is covered. Up to 200 images are checked within
  60 s; any beyond that are named as not checked. Local images (`file:`) are read only when the page itself is a
  local file, only from inside the folder of the page given (not one it navigates to) once links are resolved, and only regular files up to 64 MB,
  opened without blocking; any other local image is named as not read. Each of these is a coverage warning, so
  such a page never reads as a plain pass.
- **Web page (browser)**: never plays dropped media. It reads the time of every frame from the container (MP4 and MOV
  sample durations, composition offsets and edit list; fragmented MP4 from its fragments; WebM and Matroska block
  times). On Auto, when the browser supports the codec, it can send the encoded samples in file order to WebCodecs for
  MP4 (H.264, HEVC, VP9 or AV1) and WebM (VP8, VP9 or AV1). It checks the first shown picture against a second video
  element and the time of every output against the file. When all are decoded it seeks that element to one more
  picture in each eighth of the video, the one with the most colour and middle grey, because a black picture can look
  the same in two colour conversions. Chromium cannot reach every picture: a part where it names another one is left
  out, but at least one of the most telling pictures of this video must match. Only pictures in the edit are screened. An error,
  another picture in the element, HDR (PQ or HLG) that the container or the browser names, a change in picture size or
  colour description that the decoder reports, or a missing, extra or out of order frame discards that analysis.
  When this path is unavailable or fails, the page starts from the beginning and seeks to the middle
  of each frame's own hold, for up to 20,000 frames. The analyzer gets each picture at its own time. A browser can show
  the frame before the one asked for, above all when the frame rate varies. Chromium names the frame on screen
  (`VideoFrame.timestamp`): the page seeks again until it is the right one, and a `sample-rate` warning counts the
  frames that never came up, share their time with another, or fell between the samples of a rate chosen by hand.
  When the browser cannot name its frames and the rate used is as high as the fastest rate in the file, the whole
  picture after the seek is compared exactly with the picture before it, as 32-bit words ending at the first
  difference. If they are unchanged, the page waits up to 100 ms for a callback generation after this seek whose
  `mediaTime` is inside the sought frame, which can be its exact start or the position it was sought to, and reads
  again. The end of the frame is its real end, including a last frame whose container edit ends at its start. An old
  callback stamp proves nothing. No new presentation is needed when the frame sought is already the one last
  presented, and a second sample of the same source frame needs no proof and is never doubtful. Every repeat is proved
  by itself. Browsers present nothing in a hidden tab, so at such a repeat the page waits until the tab is in front,
  says so, and seeks the frame again from the start of the video. Without `requestVideoFrameCallback`, the page reads
  again after 10 ms and one animation frame (at most 100 ms) and does not warn only for the missing callback proof.
  With it, a repeat that is not confirmed and is still unchanged is counted by a `sample-rate` warning instead of
  calling every frame screened. When the times of the frames are not known, or not where the browser puts them, the
  page waits and reads again in the same way but does not count: two samples can then be of one frame. The
  presentation watch is cancelled when the video is released and is not scheduled again after an abort.
  A frame that never came up is left out, so the one before it is held. Trying again ends after 200 seeks and one more
  for each frame; from then on a frame gets one more try. When five tries in a row
  end with a frame not found or a time that no frame has, in a browser that named at least two frames, the page stops
  checking, asks for the other frames as they come, and a warning counts the frames that could not be checked. Firefox and WebKit do not name frames reliably. There the page
  counts only the frames it never asked for. There, and for a trimmed file, it otherwise goes by the frame rate, as it does when it samples at an even rate of up to
  60 fps because the times are missing, damaged or too many, or because the browser does not say how it places a file that
  starts late or is trimmed. When an MP4 or MOV holds more than 1,000,000 samples, the frame list is never expanded
  and the page warns that it was sampled, even when the typical rate is within the sampling rate; the sample table is
  too long to prove that every frame was covered. It warns when the
  fastest rate is higher than the typical one, than 60 fps, or than a rate chosen by hand, or when the file gives times but no rate. The typical rate is the median in MP4 and MOV and
  DefaultDuration in WebM and Matroska. The fastest rate is the shortest frame duration held for 3 frames in a row, or by 3 frames
  within one second when they are much shorter than the typical frame, so a short burst of fast frames counts, and so
  do short flashes between long frames. In WebM and Matroska it is read from the times of the frames, because
  DefaultDuration is only the average there. Transparent parts of a video are shown over white. A video whose length reads as unknown (Infinity) is first seeked past its end to find it. When neither the times nor the rate can be read, as when a fragmented MP4 has a fragment box missing, contradictory or cut off, an edit list that ends before the last frame its fragments hold, or a fragment timestamp that goes back over a frame already read, it adds a `sample-rate` warning. A top level `sidx` box that lists segments reaching past the end of the file proves bytes missing, and the page names the file cut short. A recording stopped exactly between two fragments ends at a clean box border, which proves nothing missing, so it can pass. A WebM or Matroska file is named cut short when one of its parts declares more bytes than the file has; only the frames that are there as a whole are read, and the length shown ends with the last of them. A recording whose writer never knew the sizes, and that stops between two parts, can pass. Video past 300 s is not screened, with an `incomplete`
  warning.

## 7. Reduced flash output (`--fix`)

BT.1702 Annex 4 describes "adaptive temporal filtering" that reduces "frame-to-frame ... stimuli" with "trade-offs
between the effectiveness of protection, and image blur". Stillfield's `--fix` is such a filter:
- every pixel keeps an exponential moving average of linear RGB with time constant tau (default 1 s);
- each output pixel is a blend of the input and that average; the blend weight is 1 where the cell has made 2 or
  more luminance or red transitions in the last second (one flash), ramps in over 2 frames and decays over 1 s, and
  is spread to cells within 4 cells (8 CSS px) so edges do not show;
- elsewhere the output is the input.
The output is encoded, decoded again from the file and screened again. If it still fails, tau doubles (up to 3
tries). The report shows before and after. It never says the output is safe; it says what the screen found.

The video output is labelled so a player reads its colours the way they were written. For SDR video whose primaries
are not wide gamut, the matrix, primaries, transfer and range of the source are kept, and the RGB to YUV conversion
uses the same matrix and range. Missing labels are filled in as in section 6: BT.709 for HD and BT.601 below,
limited range unless the source says full. RGB video has no YUV matrix; the matrix is chosen by size in the same way,
and full range is kept. HDR and wide gamut video is still the sRGB picture described in section 6, so the output is
labelled BT.709 with sRGB transfer and the report says it does not keep HDR transfer or wider primaries. The report
of the written file names the labels written.

`--fix` refuses to write over its input (compared as files, by device and inode, so a case variant, a symlink or a
hard link of the input is refused too), takes `--fix-out` for one input only, writes nothing when the input could
not be read in full or is a single frame GIF, refuses APNG input because no APNG writer exists here yet, refuses a GIF stored under a `.webp`, `.png` or `.apng` name before any output is written, writes to a temporary file of its own next to the output and moves it
into place only after it was written and screened (a failure deletes only that temporary file), says when the
written file could not be screened in full (exit 2), copies MP4 friendly
audio and re-encodes other audio to AAC, and keeps a GIF's loop count (a GIF that plays once is written to play
once).

## 8. Comparison with prior art

| Tool | Licence | Area rule | Red rule | Notes, and what Stillfield borrows |
| --- | --- | --- | --- | --- |
| EA IRIS (C++, OpenCV) | BSD-3 | 25% of the frame (any changed pixel counts toward area), whole frame mean luminance | (R-G-B) x 320 on pixels with R/(R+G+B) >= 0.8, threshold 20 | Extended failure rule (4 to 6 transitions per second for 4 s in 5 s). Borrowed: the transitions > 6 rule, the extended rule as a warning, the onset counting idea. No code copied. |
| Trace PEAT (Windows) | free, closed | quarter of any 341 x 256 rectangle at 1024 x 768 | older Harding red value | Not run. Its area wording supports the normative reading. |
| Flash Check: WCAG 2.3.1 Tester (jasonday, Chrome extension) | MIT | more than 25% of any 341 x 256 CSS px window | WCAG 2.2 u'v' | Per cell (4 x 4 CSS px) state machines, then a sliding window. Stillfield's design matches it closely and borrows its black floor (linear R+G+B < 0.01). No code copied. |
| flash-safety-audit (7391226) | MIT | IRIS with area 0.111 of the screen | IRIS | Python skill around the IRIS Python port. Keeps IRIS's broadcast rules apart from the WCAG verdict, as Stillfield does. |
| video-safety-check (CosLynxAI) | MIT | more than a quarter of the frame | (R-G-B) x 320 | Node CLI with ffmpeg, also loudness and captions. |
| FlashTrace (ashrit725-beep) | no licence file | 4 x 4 px patches with W3C formulas | | Deterministic page clock and CSS fix suggestions. No licence, so nothing is borrowed. |
| flash-guard (zz-plant) | Unlicense | one third of each screen axis | older red rule | TypeScript library for frame sequences plus a live canvas governor. |

## 9. Report schema (version 1)

`Report` (see `src/core/types.ts`): `schema: "stillfield/report@1"`, `verdict`, `wcag231`, `complete`, `reasons[]` (code,
level, message, start, end, peak), `failSeconds` (time over either threshold, counting overlaps once),
`general` and `red` summaries (max flashes per second, max area over the limit
in CSS px, time of the worst moment), `fieldMean` when there is a general flash failure (`field`, `quarter` or
`none`: whether a whole search window mean, only a quarter window mean, or neither reached the same flash rate;
section 5 step 7), `presentationOffset` when a video's first picture starts at least 0.1 s after the file start
and the report has a timed reason (seconds from the file start; every report time still counts from the first picture,
and readable reports use the same threshold; the web page's times already count from file start, so its JSON has no
field; if every track starts late, the amount can be short by that shared start), `worstWindows[]` (start, end,
kind, optional reason code, peak flashes per second, peak area, window rectangle in CSS px), `perSecond[]` (second index,
general and red max flashes), `timeline` (frame times,
general and red flashes per second, areas, mean luminance), `settings` (area rule, limit, window, display size,
grid, thresholds), `settings.crop` when a crop was screened (the option as given, the rectangle and the complete
picture size), `media` (source, fps, frames, duration, notes), `disclaimer`.

One input writes one object and several inputs write an array in input order. An input that cannot be decoded at all
cannot honestly use `Report`: there is no verdict and no screened part. Its entry is `NotScreened`,
`schema: "stillfield/not-screened@1"`, with `tool`, `source` and `error`. SARIF represents it with rule `not-screened`,
as an error unless the input was only warned about.
