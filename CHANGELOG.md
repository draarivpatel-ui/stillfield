# Changelog

## Unreleased

Fragmented MP4 files with a provably missing end are now reported incomplete even when every displayed picture can be read.
An MP4 whose last picture has a stated length of zero, as ffmpeg 7.1 can write, is now reported incomplete when ffmpeg does not read that picture, instead of passing a file whose last change was never screened.
A fragmented MP4 cut after a fragment table whose media bytes never arrived is now named as missing its end, even when ffmpeg exits without a word.
MP4 files written by ffmpeg 7.1 now keep their frame times on the web page when the last picture has no stated length, instead of causing a long blind scan.
