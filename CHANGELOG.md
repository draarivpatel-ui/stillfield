# Changelog

## Unreleased

Animated PNG (APNG) files are now screened as animations on the command line and web page, including every PNG colour type and bit depth, Adam7 interlacing, disposal, blending, looping, transparency, truncation and damaged frame handling. Transparent APNGs are checked over white and #000000 like transparent GIFs. Memory use is bounded on both paths, and a browser too old for PNG decompression is told to use the command line. `--fix` refuses APNG input plainly and writes nothing.

## 0.7.1

Fragmented MP4 files with a provably missing end are now reported incomplete even when every displayed picture can be read.
MP4 files written by ffmpeg 7.1 now keep their frame times on the web page when the last picture has no stated length, instead of causing a long blind scan.
The note about transparent GIFs now names both backgrounds, white and #000000, when both were screened.
