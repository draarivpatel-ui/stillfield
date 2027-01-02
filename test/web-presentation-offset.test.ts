// A real browser check of report times and worst window selection for a video whose sound starts first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OUT, writeLatePictureClip } from './helpers.ts';
import { base, browser } from './web-page.ts';

function fmtTime(s: number): string {
  const hundredths = Math.round(s * 100);
  const m = Math.floor(hundredths / 6000);
  return `${m}:${((hundredths - m * 6000) / 100).toFixed(2).padStart(5, '0')}`;
}

function escaped(s: string): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

test('the web page report and worst window controls use the player clock for a sound first video', async () => {
  const file = await writeLatePictureClip();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.setInputFiles('#file', file);
  await page.waitForSelector('#report:not([hidden])', { timeout: 90000 });

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-json')]);
  const path = join(OUT, 'downloaded-presentation-offset.json');
  await download.saveAs(path);
  const report = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(report.timeline.t[0] >= 0.45, `first browser report time ${report.timeline.t[0]}`);
  assert.ok(report.worstWindows.length > 0, 'the proof clip should have a worst window');
  assert.ok(report.worstWindows[0].start >= 0.45, `first window start ${report.worstWindows[0].start}`);

  const rows = page.locator('#windows tbody tr');
  const count = await rows.count();
  assert.equal(count, report.worstWindows.length);
  const index = count - 1;
  await rows.nth(index).click();
  const caption = (await page.textContent('#field-caption')) ?? '';
  assert.match(caption, escaped(fmtTime(report.worstWindows[index].peakTime)), caption);
  await page.close();
});
