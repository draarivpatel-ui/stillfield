// The web page downloads failure markers beside its report download and hides the button when there is nothing to mark.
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
  assert.equal(await page.locator('#download-markers:not([hidden])').count(), 1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-markers')]);
  assert.match(download.suggestedFilename(), /\.flashes\.srt$/);
  const path = join(OUT, 'downloaded-markers.srt');
  await download.saveAs(path);
  const text = await readFile(path, 'utf8');
  assert.match(text, /-->/);
  assert.match(text, /^Stillfield fail:/m);
  await page.close();
});

test('the marker button is absent after a complete pass, also at 320 px with large text', async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 } });
  await page.addInitScript(() => { document.documentElement.style.fontSize = '200%'; });
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', await writeClip('pass-full-2hz', '.gif'));
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.equal(await page.locator('#download-markers').count(), 1, 'the button stays in the document');
  assert.equal(await page.locator('#download-markers:not([hidden])').count(), 0);
  assert.equal(await page.locator('#download-json:not([hidden])').count(), 1, 'the report download remains');
  await page.close();
});
