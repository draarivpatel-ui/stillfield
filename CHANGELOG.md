# Changelog

## Unreleased

HDR video labelled Display P3 is now converted from Display P3. It was read as BT.2020, so a flashing pink could count as saturated red.
Reduced flash videos now keep the colour labels of SDR sources, or say honestly when HDR and wide gamut sources were converted to sRGB. Missing labels are written explicitly, with BT.709 chosen for HD and BT.601 for SD as players do.
The web page warns when an MP4 or MOV has more than 1,000,000 samples and is sampled instead of being read frame by frame.
`--crop` now refuses a media address as a media address instead of calling it a page.
Fragmented MP4 files with a provably missing end are now reported incomplete even when every displayed picture can be read.
MP4 files written by ffmpeg 7.1 now keep their frame times on the web page when the last picture has no stated length, instead of causing a long blind scan.
