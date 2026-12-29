// Makes the comparison clips. Every clip is synthetic: a rectangle that changes between two colours.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-pix_fmt', 'yuv420p'];
const FRAG = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof'];
const FMT = {
  mp4: ['.mp4', [...X264]], mp4b0: ['.mp4', [...X264, '-bf', '0', '-movflags', '+faststart']],
  frag: ['.mp4', [...X264, '-g', '30', ...FRAG]], frag1: ['.mp4', [...X264, '-bf', '0', '-movflags', 'frag_every_frame+empty_moov+default_base_moof']],
  dash: ['.mp4', [...X264, '-g', '30', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+global_sidx']],
  mov: ['.mov', [...X264]], mkv: ['.mkv', [...X264]], mpeg4: ['.mp4', ['-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p']],
  vp8: ['.webm', ['-c:v', 'libvpx', '-b:v', '3M', '-deadline', 'realtime', '-cpu-used', '6']],
  vp9: ['.webm', ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '16', '-deadline', 'realtime', '-cpu-used', '7', '-pix_fmt', 'yuv420p']],
  vp9mkv: ['.mkv', ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '16', '-deadline', 'realtime', '-cpu-used', '7', '-pix_fmt', 'yuv420p']],
  hevc: ['.mp4', ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '12', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p', '-x265-params', 'log-level=error']],
  av1: ['.mp4', ['-c:v', 'libsvtav1', '-preset', '12', '-crf', '20', '-pix_fmt', 'yuv420p']],
  h10: ['.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-pix_fmt', 'yuv420p10le']],
  hdr: ['.mp4', ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '12', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p10le', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-x265-params', 'log-level=error']],
  vp910: ['.webm', ['-c:v', 'libvpx-vp9', '-profile:v', '2', '-b:v', '0', '-crf', '16', '-deadline', 'realtime', '-cpu-used', '7', '-pix_fmt', 'yuv420p10le']],
  gif: ['.gif', ['-f', 'gif']], apng: ['.png', ['-f', 'apng', '-plays', '0']],
};
const COLOR = { lum: [[16, 16, 16], [235, 235, 235]], red: [[0, 0, 0], [255, 0, 0]], low: [[110, 110, 110], [122, 122, 122]], dim: [[60, 60, 60], [120, 120, 120]] };
// 1024 px wide: the limit of 21,824 px is a square of about 147.7 px, 46.2 px in a 320 px wide clip.
const SIZE = { full: [320, 180], under: [44, 44], over: [50, 50] };
export const clips = [];
const add = (name, spec) => clips.push({ name, w: 320, h: 180, fps: 30, sec: 2, hz: 4, area: 'full', color: 'lum', fmt: 'mp4', extra: [], ...spec });
for (const fps of [24, 25, 29.97, 30, 50, 60]) for (const hz of [2, 3, 3.5, 4, 7]) for (const area of ['full', 'under', 'over']) add(`grid-${fps}-${hz}-${area}`, { fps, hz, area });
for (const fps of [24, 30, 60]) for (const hz of [2, 3, 4]) for (const area of ['full', 'under', 'over']) add(`red-${fps}-${hz}-${area}`, { fps, hz, area, color: 'red' });
for (const color of ['low', 'dim']) for (const hz of [3, 4, 7]) add(`${color}-${hz}`, { color, hz });
const KIND = { calm: { hz: 2 }, limit: { hz: 3 }, fail: { hz: 4 }, red: { hz: 4, color: 'red' }, small: { hz: 4, area: 'under' } };
for (const fmt of ['mp4b0', 'frag', 'frag1', 'dash', 'mov', 'mkv', 'mpeg4', 'vp8', 'vp9', 'vp9mkv', 'hevc', 'av1']) for (const [k, s] of Object.entries(KIND)) for (const fps of k === 'fail' || k === 'calm' ? [25, 30, 60] : [30]) add(`${fmt}-${k}-${fps}`, { ...s, fps, fmt });
for (const fmt of ['h10', 'hdr', 'vp910']) for (const k of ['calm', 'fail', 'red']) add(`${fmt}-${k}`, { ...KIND[k], fmt });
for (const fps of [10, 20, 25, 50]) for (const [k, s] of Object.entries(KIND)) add(`gif-${k}-${fps}`, { ...s, fps, fmt: 'gif' });
for (const k of ['calm', 'fail']) add(`apng-${k}`, { ...KIND[k], fmt: 'apng', fps: 25 });
for (const deg of [90, 180, 270]) for (const k of ['calm', 'fail', 'small', 'red']) add(`rot${deg}-${k}`, { ...KIND[k], rotate: deg });
for (const k of Object.keys(KIND)) add(`portrait-${k}`, { ...KIND[k], w: 180, h: 320 });
// Changing frame rate: picture n of a clip at 60 a second is kept or left out, times stay.
const VFR = { half: (n) => n < 60 || n % 2 === 0, hold: (n) => n < 30 || n > 75, uneven: (n) => n % 5 !== 1, sparse: (n) => n % 15 === 0 || n > 60 };
for (const [v] of Object.entries(VFR)) for (const k of ['calm', 'fail', 'limit']) for (const fmt of ['mp4b0', 'mp4', 'vp9', 'mkv']) add(`vfr-${v}-${k}-${fmt}`, { ...KIND[k], fps: 60, fmt, vfr: v });
for (const k of ['calm', 'fail']) for (const fmt of ['mp4', 'mp4b0', 'frag', 'dash', 'mkv', 'vp9']) for (const part of [0.6, 0.95]) add(`cut${part}-${k}-${fmt}`, { ...KIND[k], fmt, sec: 3, cut: part });
for (const k of ['calm', 'fail']) for (const fmt of ['mp4', 'frag', 'mkv', 'vp9', 'mov']) add(`late-${k}-${fmt}`, { ...KIND[k], fmt, extra: ['-output_ts_offset', '1.5'], avoid: true });
for (const k of ['calm', 'fail']) for (const fmt of ['mp4', 'mkv']) add(`sound-${k}-${fmt}`, { ...KIND[k], fmt, sound: true });

export function make(c, dir) {
  const [ext, enc] = FMT[c.fmt];
  const file = join(dir, c.name.replace(/[^\w-]/g, '_') + ext);
  const total = Math.round(c.sec * c.fps);
  const [lo, hi] = COLOR[c.color];
  const [rw, rh] = c.area === 'full' ? [c.w, c.h] : SIZE[c.area];
  const x0 = (c.w - rw) >> 1, y0 = (c.h - rh) >> 1;
  const pic = [lo, hi].map((rgb) => { const b = Buffer.alloc(c.w * c.h * 3); for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) { const inside = x >= x0 && x < x0 + rw && y >= y0 && y < y0 + rh; b.set(inside ? rgb : lo, (y * c.w + x) * 3); } return b; });
  const raw = [];
  for (let n = 0; n < total; n++) raw.push(pic[Math.floor((n / c.fps) * c.hz * 2 + 1e-6) % 2]);
  const rate = c.fps === 29.97 ? '30000/1001' : String(c.fps);
  const keep = c.vfr ? { half: "lt(n,60)+not(mod(n,2))", hold: 'lt(n,30)+gt(n,75)', uneven: 'not(eq(mod(n,5),1))', sparse: 'not(mod(n,15))+gt(n,60)' }[c.vfr] : null;
  const args = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${c.w}x${c.h}`, '-r', rate, '-i', '-'];
  if (c.sound) args.push('-f', 'lavfi', '-i', `sine=frequency=300:duration=${c.sec + 1}`, '-c:a', 'aac');
  if (keep) args.push('-vf', `select='${keep}'`, '-fps_mode', 'passthrough');
  args.push(...enc, ...c.extra, file);
  let r = spawnSync('ffmpeg', args, { input: Buffer.concat(raw), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) return { file: null, why: r.stderr.slice(0, 300) };
  if (c.rotate) {
    const out = file.replace(ext, '_r' + ext);
    r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-display_rotation', String(c.rotate), '-i', file, '-c', 'copy', out], { encoding: 'utf8' });
    if (r.status !== 0) return { file: null, why: r.stderr.slice(0, 300) };
    return { file: out };
  }
  if (c.cut) { const b = readFileSync(file); writeFileSync(file, b.subarray(0, Math.floor(b.length * c.cut))); }
  return { file };
}
if (process.argv[2] === 'count') console.log(clips.length, new Set(clips.map((c) => c.name)).size);
