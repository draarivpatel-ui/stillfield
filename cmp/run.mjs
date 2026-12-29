// node cmp/run.mjs <old dir> <new dir> <part>/<parts>: command line and page of both versions on the same clips.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { clips, make } from './clips.mjs';
const [oldDir, newDir, share] = process.argv.slice(2);
const [part, parts] = share.split('/').map(Number);
const dirs = { old: resolve(oldDir), new: resolve(newDir) };
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const bases = {};
for (const [k, d] of Object.entries(dirs)) {
  const s = createServer(async (q, a) => {
    const p = normalize(decodeURIComponent((q.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    try { const b = await readFile(join(d, 'web', p)); a.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' }); a.end(b); } catch { a.writeHead(404); a.end(); }
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  s.unref();
  bases[k] = `http://127.0.0.1:${s.address().port}`;
}
const browsers = {};
for (const [n, b] of Object.entries({ chromium, firefox, webkit })) browsers[n] = await b.launch({ headless: true });
const cli = (dir, file) => new Promise((done) => {
  const p = spawn(process.execPath, [join(dir, 'src/cli.ts'), file, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
  p.on('close', (code) => {
    let j = null; try { j = JSON.parse(out); } catch {}
    const r = Array.isArray(j) ? j[0] : j?.results?.[0] ?? j?.reports?.[0] ?? j;
    done({ code, verdict: r?.verdict ?? 'none', wcag: r?.wcag231 ?? '', reasons: (r?.reasons ?? []).map((x) => `${x.code}: ${x.message}`).join(' | ') || err.slice(0, 300) });
  });
});
async function page(name, base, file) {
  const p = await browsers[name].newPage({ viewport: { width: 1200, height: 800 } });
  try {
    await p.goto(`${base}/index.html`);
    await p.setInputFiles('#file', file);
    await p.waitForSelector('#report:not([hidden]), #error:not([hidden])', { timeout: 60000 });
    if (await p.locator('#error:not([hidden])').count()) return { verdict: 'Error', reasons: (await p.textContent('#error-text')) ?? '' };
    return { verdict: (await p.textContent('#verdict')) ?? '', rows: await p.locator('#windows tbody tr').count(), figures: ((await p.textContent('#figures')) ?? '').replace(/\s+/g, ' '), reasons: (await p.textContent('#reasons')) ?? '' };
  } catch (e) { return { verdict: 'Crash', reasons: String(e).slice(0, 300) }; } finally { await p.close().catch(() => {}); }
}
await mkdir('cmp-out', { recursive: true });
const mine = clips.filter((_, i) => i % parts === part - 1);
let n = 0;
for (const c of mine) {
  const m = make(c, 'cmp-out');
  const row = { name: c.name, hz: c.hz, area: c.area, color: c.color, fmt: c.fmt, fps: c.fps };
  if (!m.file) { row.made = m.why; } else {
    const [co, cn, ...pages] = await Promise.all([cli(dirs.old, m.file), cli(dirs.new, m.file),
      ...Object.keys(browsers).map(async (b) => [b, await page(b, bases.old, m.file), await page(b, bases.new, m.file)])]);
    row.cli = { old: co, new: cn };
    for (const [b, o, w] of pages) row[b] = { old: o, new: w };
  }
  await appendFile('cmp-out/rows.jsonl', JSON.stringify(row) + '\n');
  n++;
  console.log(n, '/', mine.length, c.name, m.file ? ['cli', ...Object.keys(browsers)].map((k) => `${k} ${row[k].old.verdict}>${row[k].new.verdict}`).join(', ') : `NOT MADE ${m.why}`);
}
await Promise.all(Object.values(browsers).map((b) => b.close()));
process.exit(0);
