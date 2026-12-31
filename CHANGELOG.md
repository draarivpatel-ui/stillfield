# Changelog

## Unreleased

A general flash failure now also says whether the mean luminance of a whole search field or a quarter of one flashes over the same thresholds. The fact is measurement only and does not change the result.
HDR video labelled Display P3 is now converted from Display P3. It was read as BT.2020, so a flashing pink could count as saturated red.
Reduced flash videos now keep the colour labels of SDR sources when the encoder path can keep them. When it does not keep a source matrix, even an SDR one, or converts an HDR or wide gamut source to sRGB, the note says so. Missing labels are written explicitly, with BT.709 chosen for HD and BT.601 for SD as players do.
The web page warns when an MP4 or MOV has more than 1,000,000 samples and is sampled instead of being read frame by frame.
The web page says nothing when a healthy MP4 ends with an ID3 tag or a free space box. When the end is otherwise uncertain, a cut inside any other box still makes it say the file may be cut short.
A fragmented MP4 whose media lies in another file is not called cut or missing its end; because those bytes cannot be checked, nothing is then said about its end.
The web page no longer says that a video has no picture when it is the browser that cannot decode it.
`--crop` with a `file://` media address now refuses it as a media address instead of calling it a page.
An MP4 whose last picture has a stated length of zero, as ffmpeg 7.1 can write, is now reported incomplete when ffmpeg does not read that picture, instead of passing a file whose last change was never screened.
A fragmented MP4 cut after a fragment table whose media bytes never arrived is now named as missing its end, even when ffmpeg exits without a word.

## 0.7.1

Fragmented MP4 files with a provably missing end are now reported incomplete even when every displayed picture can be read.
MP4 files written by ffmpeg 7.1 now keep their frame times on the web page when the last picture has no stated length, instead of causing a long blind scan.
The note about transparent GIFs now names both backgrounds, white and #000000, when both were screened.
