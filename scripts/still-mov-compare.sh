#!/usr/bin/env bash
set -euo pipefail
base=/tmp/stillfield-base-131f93e
work=/tmp/still-mov-compare
rm -rf "$base" "$work"
mkdir -p "$work"
git clone --quiet --depth 1 --branch release-0.9.1 https://github.com/draarivpatel-ui/stillfield.git "$base"
git -C "$base" fetch --quiet --depth 1 origin 131f93e5d9c78fc85ca205ee49276b402946a322
git -C "$base" checkout --quiet FETCH_HEAD
ln -s "$PWD/node_modules" "$base/node_modules"
ffmpeg -v error -y -f lavfi -i 'color=black:s=192x128:r=10:d=3,drawbox=c=white:t=fill:enable=mod(n\,2)' -c:v libx264 -bf 0 -pix_fmt yuv420p "$work/ordinary.mp4"
set +e
node "$base/src/cli.ts" "$work/ordinary.mp4" --json > "$work/base.json" 2> "$work/base-json.err"
base_json_rc=$?
node src/cli.ts "$work/ordinary.mp4" --json > "$work/new.json" 2> "$work/new-json.err"
new_json_rc=$?
node "$base/src/cli.ts" "$work/ordinary.mp4" --no-color > "$work/base.txt" 2> "$work/base-txt.err"
base_txt_rc=$?
node src/cli.ts "$work/ordinary.mp4" --no-color > "$work/new.txt" 2> "$work/new-txt.err"
new_txt_rc=$?
node "$base/src/cli.ts" "$work/ordinary.mp4" --json --markers "$work/base.srt" > /dev/null 2> "$work/base-srt.err"
base_srt_rc=$?
node src/cli.ts "$work/ordinary.mp4" --json --markers "$work/new.srt" > /dev/null 2> "$work/new-srt.err"
new_srt_rc=$?
node "$base/src/cli.ts" "$work/ordinary.mp4" --json --markers "$work/base.edl" > /dev/null 2> "$work/base-edl.err"
base_edl_rc=$?
node src/cli.ts "$work/ordinary.mp4" --json --markers "$work/new.edl" > /dev/null 2> "$work/new-edl.err"
new_edl_rc=$?
set -e
[ "$base_json_rc" = "$new_json_rc" ]
[ "$base_txt_rc" = "$new_txt_rc" ]
[ "$base_srt_rc" = "$new_srt_rc" ]
[ "$base_edl_rc" = "$new_edl_rc" ]
cmp "$work/base.json" "$work/new.json"
cmp "$work/base.txt" "$work/new.txt"
cmp "$work/base.srt" "$work/new.srt"
cmp "$work/base.edl" "$work/new.edl"
node scripts/still-mov-compare-fields.mjs "$base" "$PWD" "$work/ordinary.mp4" "$work/base.json" "$work/new.json"
printf 'ordinary output byte comparison: identical (json, text, srt, edl), exit %s\n' "$new_json_rc"
