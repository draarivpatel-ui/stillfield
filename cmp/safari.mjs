// node cmp/safari.mjs <old dir> <new dir> <part>/<parts>: the page of both versions in real Safari, driven by safaridriver on port 4444.
import { createServer } from 'node:http';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { clips, make } from './clips.mjs';
const [oldDir, newDir, share] = process.argv.slice(2);
const [part, parts] = share.split('/').map(Number);
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const bases = {};
for (const [k, d] of Object.entries({ old: resolve(oldDir), new: resolve(newDir) })) {
  const s = createServer(async (q, a) => {
    const p = normalize(decodeURIComponent((q.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    const f = p.startsWith('/clip/') ? join('cmp-out', p.slice(6)) : join(d, 'web', p);
    try { const b = await readFile(f); a.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' }); a.end(b); } catch { a.writeHead(404); a.end(); }
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  s.unref();
  bases[k] = `http://127.0.0.1:${s.address().port}`;
}
let sid = '';
async function wd(path, data, method = data ? 'POST' : 'GET') {
  const r = await fetch('http://127.0.0.1:4444' + sid + path, { method, body: data ? JSON.stringify(data) : undefined, headers: { 'content-type': 'application/json' } });
  const j = await r.json();
  if (!r.ok) throw Error(JSON.stringify(j).slice(0, 300));
  return j.value;
}
const open = async () => { const s = await wd('/session', { capabilities: { alwaysMatch: { browserName: 'Safari' } } }); sid = '/session/' + s.sessionId; await wd('/timeouts', { script: 60000, pageLoad: 30000 }); return s.capabilities.browserVersion; };
console.log('Safari', await open());
const inPage = `const [name, done] = arguments; (async () => {
  const $ = (id) => document.getElementById(id);
  const blob = await (await fetch('/clip/' + name)).blob();
  const type = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', gif: 'image/gif', png: 'image/png' }[name.split('.').pop()];
  const dt = new DataTransfer(); dt.items.add(new File([blob], name, { type })); $('file').files = dt.files;
  const end = new Promise((r) => { const o = new MutationObserver(() => { if (!$('report').hidden || !$('error').hidden) { o.disconnect(); r(); } }); o.observe($('result'), { subtree: true, attributes: true, attributeFilter: ['hidden'] }); });
  $('file').dispatchEvent(new Event('change', { bubbles: true }));
  await end;
  return $('error').hidden ? { verdict: $('verdict').textContent, figures: $('figures').textContent.replace(/\\s+/g, ' '), reasons: $('reasons').textContent } : { verdict: 'Error', reasons: $('error-text').textContent };
})().then(done, (e) => done({ verdict: 'Crash', reasons: String(e) }));`;
async function page(base, name) {
  try { await wd('/url', { url: base + '/index.html' }); return await wd('/execute/async', { script: inPage, args: [name] }); } catch (e) {
    await wd('', undefined, 'DELETE').catch(() => {}); sid = ''; await open().catch(() => {});
    return { verdict: 'Crash', reasons: String(e).slice(0, 300) };
  }
}
await mkdir('cmp-out', { recursive: true });
// The clips that say most first, so that a time limit costs only repeats.
const order = (c) => (/^(rot|portrait|late|cut|sound|vfr)/.test(c.name) ? 0 : /^(grid|red)/.test(c.name) ? 2 : 1);
const only = new RegExp(process.env.ONLY || '.');
const mine = [...clips].filter((c) => only.test(c.name)).sort((a, b) => order(a) - order(b)).filter((_, i) => i % parts === part - 1);
const probe = `const [name, done] = arguments; (async () => {
  const v = document.createElement('video'); v.muted = v.playsInline = true; v.preload = 'auto';
  v.src = URL.createObjectURL(await (await fetch('/clip/' + name)).blob());
  await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error('cannot load')); });
  const c = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true }); const out = [['start', v.currentTime, v.duration]];
  for (const t of [0, 0.02, 0.05, 0.08, 0.2, 1, 1.45, 1.52, 1.6, 2]) {
    if (t > v.duration) break;
    v.currentTime = t; await new Promise((r) => { v.onseeked = r; });
    c.clearRect(0, 0, 16, 16); c.drawImage(v, 0, 0, 16, 16);
    const paints = new Uint32Array(c.getImageData(0, 0, 16, 16).data.buffer).some((x) => x);
    let f; try { const x = new VideoFrame(v); f = [x.timestamp, x.displayWidth]; x.close(); } catch (e) { f = e.name + ' ' + e.message; }
    out.push([t, paints, f]);
  }
  return out;
})().then(done, (e) => done(String(e)));`;
if (process.env.PROBE) for (const c of clips.filter((c) => ['frag-fail-30', 'late-fail-mp4', 'late-fail-frag', 'mp4b0-fail-30'].includes(c.name))) {
  const m = make(c, 'cmp-out');
  await wd('/url', { url: bases.new + '/index.html' });
  console.log('PROBE', c.name, JSON.stringify(await wd('/execute/async', { script: probe, args: [m.file.replace(/^cmp-out[/\\]/, '')] })));
}
let n = 0;
for (const c of mine) {
  const m = make(c, 'cmp-out');
  const row = { name: c.name };
  if (!m.file) row.made = m.why;
  else { const f = m.file.replace(/^cmp-out[/\\]/, ''); row.safari = { old: await page(bases.old, f), new: await page(bases.new, f) }; }
  await appendFile('cmp-out/safari.jsonl', JSON.stringify(row) + '\n');
  console.log(++n, '/', mine.length, c.name, m.file ? `${row.safari.old.verdict} > ${row.safari.new.verdict}` : `NOT MADE ${m.why}`);
}
await wd('', undefined, 'DELETE').catch(() => {});
process.exit(0);
