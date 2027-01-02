// The web page downloads failure markers beside its report download and hides the button when there is nothing to mark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OUT, writeClip, writeLatePictureClip, writeVideoOnlyLatePictureClip } from './helpers.ts';
import { probeVideo } from './frag-media.ts';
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
  assert.match(text, /,\d{3} --> \d/);
  assert.match(text, /^Stillfield fail/m);
  await page.close();
});


test('a file result releases the pressed sample button', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.click('[data-name="fail-full-4hz"]');
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.equal(await page.locator('#samples [aria-pressed="true"]').count(), 1);
  await page.setInputFiles('#file', await writeClip('pass-full-2hz', '.gif'));
  await page.waitForSelector('#samples [aria-pressed="true"]', { state: 'detached', timeout: 60000 });
  assert.equal(await page.locator('#samples [aria-pressed="true"]').count(), 0);
  // A sample that is stopped gives the shown result back, and the pressed state with it.
  const startAndStop = (name: string) => page.evaluate((n) => {
    document.querySelector<HTMLElement>(`[data-name="${n}"]`)!.click();
    document.querySelector<HTMLElement>('#cancel')!.click();
    return [...document.querySelectorAll<HTMLElement>('#samples [aria-pressed="true"]')].map((b) => b.dataset.name);
  }, name);
  assert.deepEqual(await startAndStop('fail-full-4hz'), []);
  await page.click('[data-name="fail-full-4hz"]');
  await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
  assert.deepEqual(await startAndStop('pass-full-2hz'), ['fail-full-4hz']);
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

function firstCueTimes(srt: string): [number, number] {
  const line = srt.split(/\r?\n/).find((x) => x.includes('-->'));
  assert.ok(line, srt);
  const times = [...line.matchAll(/(\d+):(\d+):(\d+),(\d+)/g)].map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000);
  assert.equal(times.length, 2, line);
  return [times[0], times[1]];
}

function firstFailureCueTimes(srt: string): [number, number] {
  const block = srt.split(/\r?\n\r?\n/).find((x) => x.includes('Stillfield fail'));
  assert.ok(block, srt);
  return firstCueTimes(block);
}

test('a video whose picture starts late writes the times its player shows', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', await writeLatePictureClip());
  await page.waitForSelector('#report:not([hidden])', { timeout: 90000 });
  assert.equal(await page.locator('#download-markers:not([hidden])').count(), 1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-markers')]);
  const path = join(OUT, 'downloaded-late-markers.srt');
  await download.saveAs(path);
  const [start, end] = firstCueTimes(await readFile(path, 'utf8'));
  assert.ok(Math.abs(start - 0.5) < 0.15, `first cue starts at ${start}`);
  assert.ok(end > 3.2, `first cue ends at ${end}`);
  await page.close();
});

test('a video-only MP4 with a late first picture writes the clock its own player shows', async () => {
  const file = await writeVideoOnlyLatePictureClip();
  const player = await probeVideo(file);
  const playerFirst = player.firstTS ?? player.firstCT;
  assert.ok(playerFirst !== null, 'the browser player did not name its first picture time');
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden])', { timeout: 90000 });
  assert.equal(await page.locator('#download-markers:not([hidden])').count(), 1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-markers')]);
  const path = join(OUT, 'downloaded-video-only-late-markers.srt');
  await download.saveAs(path);
  const [start] = firstFailureCueTimes(await readFile(path, 'utf8'));
  assert.ok(Math.abs(start - playerFirst) < 0.15, `cue ${start}, browser player first picture ${playerFirst}`);
  await page.close();
});
