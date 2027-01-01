// The web page downloads the same failure markers beside its report download.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OUT, writeClip } from './helpers.ts';
import { base, browser } from './web-page.ts';

test('the report can download failure markers as SRT', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', await writeClip('fail-red-4hz', '.gif'));
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-markers')]);
  assert.match(download.suggestedFilename(), /\.markers\.srt$/);
  const path = join(OUT, 'downloaded-markers.srt');
  await download.saveAs(path);
  const text = await readFile(path, 'utf8');
  assert.match(text, /-->/);
  assert.match(text, /flashes per second/);
  await page.close();
});
