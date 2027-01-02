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
ffmpeg -v error -y -f lavfi -i 'color=black:s=192x128:r=10:d=3,drawbox=c=white:t=fill:enable=mod(n\\,2)' -c:v libx264 -bf 0 -pix_fmt yuv420p "$work/ordinary.mov"
ffmpeg -v error -y \
  -f lavfi -i 'color=black:s=192x128:r=10:d=3,drawbox=c=white:t=fill:enable=mod(n\,2)' \
  -f lavfi -i 'sine=frequency=440:duration=3' \
  -c:v libx264 -bf 0 -pix_fmt yuv420p -c:a aac -shortest "$work/sound.mp4"

compare_one() {
  local tag=$1
  local input="$work/$tag"
  set +e
  node "$base/src/cli.ts" "$input" --json > "$work/base-$tag.json" 2> "$work/base-$tag-json.err"
  local base_json_rc=$?
  node src/cli.ts "$input" --json > "$work/new-$tag.json" 2> "$work/new-$tag-json.err"
  local new_json_rc=$?
  node "$base/src/cli.ts" "$input" --no-color > "$work/base-$tag.txt" 2> "$work/base-$tag-txt.err"
  local base_txt_rc=$?
  node src/cli.ts "$input" --no-color > "$work/new-$tag.txt" 2> "$work/new-$tag-txt.err"
  local new_txt_rc=$?
  node "$base/src/cli.ts" "$input" --json --markers "$work/base-$tag.srt" > /dev/null 2> "$work/base-$tag-srt.err"
  local base_srt_rc=$?
  node src/cli.ts "$input" --json --markers "$work/new-$tag.srt" > /dev/null 2> "$work/new-$tag-srt.err"
  local new_srt_rc=$?
  node "$base/src/cli.ts" "$input" --json --markers "$work/base-$tag.edl" > /dev/null 2> "$work/base-$tag-edl.err"
  local base_edl_rc=$?
  node src/cli.ts "$input" --json --markers "$work/new-$tag.edl" > /dev/null 2> "$work/new-$tag-edl.err"
  local new_edl_rc=$?
  set -e
  [ "$base_json_rc" = "$new_json_rc" ]
  [ "$base_txt_rc" = "$new_txt_rc" ]
  [ "$base_srt_rc" = "$new_srt_rc" ]
  [ "$base_edl_rc" = "$new_edl_rc" ]
  cmp "$work/base-$tag.json" "$work/new-$tag.json"
  cmp "$work/base-$tag.txt" "$work/new-$tag.txt"
  cmp "$work/base-$tag.srt" "$work/new-$tag.srt"
  cmp "$work/base-$tag.edl" "$work/new-$tag.edl"
  node scripts/still-mov-compare-fields.mjs "$base" "$PWD" "$input" "$work/base-$tag.json" "$work/new-$tag.json"
  printf '%s output byte comparison: identical (json, text, srt, edl), exit %s\n' "$tag" "$new_json_rc"
}

compare_one ordinary.mp4 ordinary
compare_one ordinary.mov mov
compare_one sound.mp4 sound
