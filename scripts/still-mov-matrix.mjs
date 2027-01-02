// Temporary proof helper: builds small clips with late starts and measures what players show.
import { createServer } from 'node:http';
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium, webkit } from 'playwright-core';

const dir = '/tmp/still-mov-clips2';
mkdirSync(dir, { recursive: true });

function run(cmd, args, capture = false) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}\n${r.stderr || r.stdout}`);
  return capture ? r : undefined;
}

function videoInput() {
  return 'color=black:s=64x64:r=10:d=5,drawbox=c=white:t=fill:enable=lt(n\\,5)+mod(n\\,2)';
}

function num(x) {
  return String(x).replace(/\.0$/, '');
}

function movish(file, videoOffset, audioOffset, extra = []) {
  const args = ['-v', 'error', '-y',
    '-itsoffset', num(videoOffset), '-f', 'lavfi', '-i', videoInput()];
  if (audioOffset !== null) args.push('-itsoffset', num(audioOffset), '-f', 'lavfi', '-i', 'anullsrc=d=7');
  args.push('-map', '0:v');
  if (audioOffset !== null) args.push('-map', '1:a');
  args.push('-fps_mode', 'passthrough', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p');
  if (audioOffset !== null) args.push('-c:a', 'aac');
  args.push(...extra, join(dir, file));
  run('ffmpeg', args);
}

function mkv(file, videoOffset, audioOffset) {
  run('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', num(videoOffset), '-f', 'lavfi', '-i', videoInput(),
    '-itsoffset', num(audioOffset), '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', join(dir, file)]);
}

function webm(file, videoOffset, audioOffset) {
  run('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', num(videoOffset), '-f', 'lavfi', '-i', videoInput(),
    '-itsoffset', num(audioOffset), '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'libopus', join(dir, file)]);
}

function ts(file, videoOffset, audioOffset) {
  run('ffmpeg', ['-v', 'error', '-y',
    '-itsoffset', num(videoOffset), '-f', 'lavfi', '-i', videoInput(),
    '-itsoffset', num(audioOffset), '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-map', '0:v', '-map', '1:a', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, file)]);
}

const clips = [];
function add(file, make, note) {
  make();
  clips.push({ file, note });
}

for (const v of [0, 1, 2, 3]) add(`mp4-v${v}-nosound.mp4`, () => movish(`mp4-v${v}-nosound.mp4`, v, null), `video ${v}, no sound`);
for (const both of [0, 1, 2, 3]) add(`mp4-v${both}-a${both}.mp4`, () => movish(`mp4-v${both}-a${both}.mp4`, both, both), `video and sound ${both}`);
add('mp4-v3-a1.mp4', () => movish('mp4-v3-a1.mp4', 3, 1), 'sound 1, picture 3');
add('mp4-v1-a3.mp4', () => movish('mp4-v1-a3.mp4', 1, 3), 'sound 3, picture 1');
add('mp4-v2-a0.mp4', () => movish('mp4-v2-a0.mp4', 2, 0), 'sound 0, picture 2');
add('mov-v3-a1.mov', () => movish('mov-v3-a1.mov', 3, 1), 'MOV sound 1, picture 3');
add('mov-v2-nosound.mov', () => movish('mov-v2-nosound.mov', 2, null), 'MOV video 2, no sound');
add('mp4-frag-v3-a1.mp4', () => run('ffmpeg', ['-v', 'error', '-y', '-copyts', '-i', join(dir, 'mp4-v3-a1.mp4'), '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', join(dir, 'mp4-frag-v3-a1.mp4')]), 'fragmented copy, sound 1, picture 3');
add('mkv-v3-a1.mkv', () => mkv('mkv-v3-a1.mkv', 3, 1), 'MKV sound 1, picture 3');
add('webm-v3-a1.webm', () => webm('webm-v3-a1.webm', 3, 1), 'WebM sound 1, picture 3');
add('ts-v3-a1.ts', () => ts('ts-v3-a1.ts', 3, 1), 'TS sound 1, picture 3');

function probe(file) {
  const p = run('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,start_time,duration:format=start_time,duration,format_name', '-of', 'json', join(dir, file)], true);
  const meta = JSON.parse(p.stdout);
  const f = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-copyts', '-i', join(dir, file), '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 4 << 20 });
  const m = /^\[Parsed_showinfo.*?\bpts_time:\s*([-+eE\d.]+)/m.exec(f.stderr ?? '');
  const bytes = readFileSync(join(dir, file));
  return { meta, copytsFirstPicture: m ? Number(m[1]) : null, elst: bytes.includes('elst') };
}

for (const clip of clips) clip.probe = probe(clip.file);

const types = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.ts': 'video/mp2t' };
const server = createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (u.pathname === '/player.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><meta charset="utf-8"><title>player proof</title>');
    return;
  }
  if (!u.pathname.startsWith('/clips/')) {
    res.writeHead(404).end();
    return;
  }
  const name = decodeURIComponent(u.pathname.slice('/clips/'.length));
  if (!/^[-\w.]+$/.test(name)) {
    res.writeHead(404).end();
    return;
  }
  const path = join(dir, name);
  let size;
  try {
    size = statSync(path).size;
  } catch {
    res.writeHead(404).end();
    return;
  }
  const head = { 'content-type': types[extname(name)] ?? 'application/octet-stream', 'accept-ranges': 'bytes' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (range) {
    const first = Number(range[1]);
    const last = range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    if (first >= size || last < first) {
      res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, { ...head, 'content-range': `bytes ${first}-${last}/${size}`, 'content-length': last - first + 1 });
    createReadStream(path, { start: first, end: last }).pipe(res);
    return;
  }
  res.writeHead(200, { ...head, 'content-length': size });
  createReadStream(path).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

async function measurePage(page, file) {
  return page.evaluate(async (file) => {
    const v = document.createElement('video');
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = `/clips/${file}`;
    document.body.appendChild(v);
    const support = typeof v.requestVideoFrameCallback === 'function';
    const rvcs = [];
    let firstRvc = null;
    if (support) {
      const watch = () => v.requestVideoFrameCallback((_now, metadata) => {
        const item = { mediaTime: metadata.mediaTime, currentTime: v.currentTime, at: performance.now() };
        if (!firstRvc) firstRvc = item;
        if (rvcs.length < 5) rvcs.push(item);
        if (rvcs.length < 5) watch();
      });
      watch();
    }
    const beforeLoad = { currentTime: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : String(v.duration) };
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('loadeddata timeout')), 9000);
      v.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(true); }, { once: true });
      v.addEventListener('error', () => { clearTimeout(timer); reject(new Error(v.error?.message || 'video error')); }, { once: true });
    });
    try {
      await loaded;
    } catch (error) {
      return { support, beforeLoad, loadError: String(error?.message || error) };
    }
    const atLoaded = {
      currentTime: v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : String(v.duration),
      readyState: v.readyState,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
    };
    try { v.playbackRate = 2; } catch {}
    const playError = await v.play().then(() => null, (error) => String(error?.message || error));
    const canvas = document.createElement('canvas');
    const start = performance.now();
    let firstPaint = null;
    let paintError = null;
    while (performance.now() - start < 7000) {
      if (!firstPaint && v.videoWidth > 0 && v.videoHeight > 0) {
        try {
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(v, 0, 0);
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let sum = 0;
          for (let i = 0; i < data.length; i += 16) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
          const mean = sum / (data.length / 16);
          if (mean > 25) firstPaint = { currentTime: v.currentTime, at: performance.now(), mean };
        } catch (error) {
          paintError = String(error?.message || error);
        }
      }
      if (firstPaint && performance.now() - firstPaint.at > 100) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const end = { currentTime: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : String(v.duration), readyState: v.readyState };
    try { v.pause(); } catch {}
    v.removeAttribute('src');
    v.load();
    return { support, beforeLoad, atLoaded, playError, firstRvc, rvcs, firstPaint, paintError, end };
  }, file);
}

async function measureBrowser(label, type) {
  let browser;
  try {
    browser = await type.launch({ headless: true });
  } catch (error) {
    return { error: String(error?.message || error) };
  }
  const out = {};
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/player.html`);
    for (const clip of clips) out[clip.file] = await measurePage(page, clip.file);
  } catch (error) {
    return { error: String(error?.message || error) };
  } finally {
    await browser.close().catch(() => {});
  }
  return out;
}

const players = {
  chromium: await measureBrowser('chromium', chromium),
  webkit: await measureBrowser('webkit', webkit),
};
server.close();

const ffplay = spawnSync('ffplay', ['-version'], { encoding: 'utf8' });
const ffprobeVersion = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).stdout?.split('\n')[0] ?? 'ffprobe missing';
const result = { ffprobeVersion, ffplayVersion: ffplay.status === 0 ? ffplay.stdout?.split('\n')[0] : 'missing', clips, players };
writeFileSync('/tmp/still-mov-matrix.json', JSON.stringify(result, null, 2));

const r3 = (x) => x === null || x === undefined || !Number.isFinite(Number(x)) ? '' : Number(x).toFixed(3);
const playerCell = (p) => {
  if (!p) return 'not run';
  if (p.loadError) return `load: ${p.loadError}`;
  const bits = [`start ${r3(p.atLoaded?.currentTime)}`];
  bits.push(p.firstRvc ? `rvfc ${r3(p.firstRvc.mediaTime)}/ct ${r3(p.firstRvc.currentTime)}` : p.support ? 'rvfc none' : 'rvfc unsupported');
  if (p.rvcs?.[1]) bits.push(`next rvfc ${r3(p.rvcs[1].mediaTime)}/ct ${r3(p.rvcs[1].currentTime)}`);
  bits.push(p.firstPaint ? `paint ct ${r3(p.firstPaint.currentTime)}` : 'paint none');
  if (p.playError) bits.push(`play ${p.playError}`);
  return bits.join(', ');
};
const lines = [
  `# still-mov player matrix`,
  '',
  `${ffprobeVersion}; ${result.ffplayVersion}`,
  '',
  '| clip | note | format start | sound start | picture start | copyts first picture | elst | Chromium | WebKit |',
  '| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |',
];
for (const clip of clips) {
  const streams = clip.probe.meta.streams ?? [];
  const video = streams.find((x) => x.codec_type === 'video');
  const audio = streams.find((x) => x.codec_type === 'audio');
  lines.push(`| ${clip.file} | ${clip.note} | ${clip.probe.meta.format?.start_time ?? ''} | ${audio?.start_time ?? ''} | ${video?.start_time ?? ''} | ${r3(clip.probe.copytsFirstPicture)} | ${clip.probe.elst ? 'yes' : 'no'} | ${playerCell(players.chromium?.[clip.file])} | ${playerCell(players.webkit?.[clip.file])} |`);
}
const markdown = `${lines.join('\n')}\n`;
writeFileSync('/tmp/still-mov-matrix.md', markdown);
console.log(markdown);
