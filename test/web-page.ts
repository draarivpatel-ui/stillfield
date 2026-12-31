// Serves the web page and opens it in Chromium, for web.test.ts and web-long.test.ts.
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser } from 'playwright-core';

export const root = join(import.meta.dirname, '..', 'web');
let server: Server;
export let base = '';
export let browser: Browser;
const types: Record<string, string> = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

before(async () => {
  const b = spawnSync('npm run build:web --silent', { cwd: join(root, '..'), encoding: 'utf8', shell: true });
  assert.equal(b.status, 0, b.stderr);
  server = createServer(async (req, res) => {
    const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join(root, p));
      res.writeHead(200, { 'content-type': types[extname(p)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  server?.close();
});

export async function dropFile(file: string, fps?: string, init?: string, timeout = 90000): Promise<{ verdict: string; rows: number; errors: string[]; played: boolean; reasons: string; mediaLine: string }> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  if (init) await page.addInitScript(init);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/index.html`);
  // record any attempt to play media
  await page.evaluate(() => {
    const w = window as unknown as { __played: boolean };
    w.__played = false;
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      w.__played = true;
      return orig.call(this);
    };
  });
  if (fps) await page.selectOption('#fps', fps);
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden]), #error:not([hidden])', { timeout });
  const verdict = (await page.textContent('#verdict')) ?? '';
  const rows = await page.locator('#windows tbody tr').count();
  const played = await page.evaluate(() => (window as unknown as { __played: boolean }).__played);
  const err = await page.locator('#error:not([hidden])').count();
  if (err) errors.push((await page.textContent('#error-text')) ?? 'error');
  const reasons = (await page.textContent('#reasons')) ?? '';
  const mediaLine = (await page.textContent('#media-line')) ?? '';
  await page.close();
  return { verdict, rows, errors, played, reasons, mediaLine };
}
