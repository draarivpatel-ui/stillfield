// Proof-only regression comparison: the same healthy files through v0.7.1 and this branch.
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import omggif from 'omggif';
import { PNG } from 'pngjs';

const dir = 'regression-files';
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

function makeGif(path, w, h, frames, loop) {
  const buf = new Uint8Array(1 << 20);
  const g = new omggif.GifWriter(buf, w, h, loop === null ? {} : { loop });
  const palette = [0x000000, 0xffffff, 0xff0000, 0x808080];
  for (const f of frames) {
    const px = new Array(w * h).fill(f.color);
    g.addFrame(0, 0, w, h, px, { palette, delay: f.delay, disposal: f.disposal ?? 0, transparent: f.transparent ? f.color : undefined });
  }
  writeFileSync(path, buf.slice(0, g.end()));
}

const cases = [];
for (let i = 0; i < 15; i++) {
  const path = join(dir, `case-${String(i).padStart(2, '0')}.gif`);
  const n = 2 + (i % 3);
  const delay = i % 2 ? 20 : 10;
  const frames = Array.from({ length: n }, (_, j) => ({
    color: (j + i) % 2,
    delay,
    disposal: i % 5 === 0 ? 2 : 0,
    transparent: i % 6 === 0 && j % 2 === 1,
  }));
  makeGif(path, 16 + (i % 4) * 8, 16 + (i % 3) * 8, frames, [null, 0, 1, 3][i % 4]);
  cases.push(path);
}

for (let i = 0; i < 8; i++) {
  const w = 8 + i * 3;
  const h = 7 + i * 2;
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      png.data[p] = (x * 17 + i * 11) % 256;
      png.data[p + 1] = (y * 23 + i * 7) % 256;
      png.data[p + 2] = ((x + y) * 13) % 256;
      png.data[p + 3] = i % 3 === 0 && x === y ? 0 : 255;
    }
  }
  const path = join(dir, `still-${i}.png`);
  writeFileSync(path, PNG.sync.write(png));
  cases.push(path);
}

for (let d = 0; d < 4; d++) {
  const folder = join(dir, `folder-${d}`);
  mkdirSync(folder);
  for (let i = 0; i < 5; i++) {
    const png = new PNG({ width: 24, height: 18 });
    png.data.fill(i % 2 ? 240 : 20 + d * 20);
    png.data.fill(255, 0, 4);
    writeFileSync(join(folder, `frame${i}.png`), PNG.sync.write(png));
  }
  cases.push(folder);
}

for (let i = 0; i < 3; i++) {
  const path = join(dir, `video-${i}.mp4`);
  const filter = i === 1 ? 'color=c=black:s=64x48:r=10,geq=lum=if(mod(N\\,2)\\,235\\,16):cb=128:cr=128' : `color=c=${i ? 'blue' : 'red'}:s=64x48:r=10`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', filter, '-t', '1', '-pix_fmt', 'yuv420p', path]);
  cases.push(path);
}
if (cases.length !== 30) throw new Error(`expected 30 cases, made ${cases.length}`);

function run(cli, input) {
  const r = spawnSync(process.execPath, [cli, input, '--json'], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
function difference(a, b, path = '') {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || typeof a !== 'object' || a === null || b === null) return { path, a, b };
  if (Array.isArray(a) !== Array.isArray(b)) return { path, a, b };
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const key of keys) {
    const d = difference(a[key], b[key], path ? `${path}.${key}` : key);
    if (d) return d;
  }
  return null;
}

const results = [];
let different = 0;
for (const input of cases) {
  const before = run('base/src/cli.ts', input);
  const after = run('src/cli.ts', input);
  let same = before.code === after.code && before.stdout === after.stdout && before.stderr === after.stderr;
  let diff = null;
  if (!same) {
    different++;
    try {
      diff = difference(JSON.parse(before.stdout), JSON.parse(after.stdout));
    } catch {
      diff = { path: 'process', before: { code: before.code, stderr: before.stderr.slice(0, 300) }, after: { code: after.code, stderr: after.stderr.slice(0, 300) } };
    }
  }
  results.push({ input, same, beforeCode: before.code, afterCode: after.code, diff });
  console.error(`${same ? 'same' : 'DIFF'} ${input}`);
}
const summary = { cases: cases.length, same: cases.length - different, different, results };
console.log(JSON.stringify(summary, null, 2));
process.exitCode = different ? 1 : 0;
