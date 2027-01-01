// Printed report pagination checks in Chromium, using Poppler to inspect the real PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT } from './helpers.ts';
import { base, browser } from './web-page.ts';

interface Word {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  text: string;
}

function wordsByPage(pdf: Buffer): Word[][] {
  const xml = execFileSync('pdftotext', ['-bbox', '-', '-'], { input: pdf, maxBuffer: 16 << 20 }).toString();
  return xml.split('<page ').slice(1).map((page) =>
    Array.from(page.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)<\/word>/g), (m) => ({
      xMin: Number(m[1]),
      yMin: Number(m[2]),
      xMax: Number(m[3]),
      yMax: Number(m[4]),
      text: m[5],
    })),
  );
}

function overlappingWords(pdf: Buffer, label: string): string[] {
  const bad: string[] = [];
  for (const [pageIndex, words] of wordsByPage(pdf).entries()) {
    for (const [i, a] of words.entries()) {
      for (const b of words.slice(i + 1)) {
        const x = Math.min(a.xMax, b.xMax) - Math.max(a.xMin, b.xMin);
        const y = Math.min(a.yMax, b.yMax) - Math.max(a.yMin, b.yMin);
        const shorter = Math.min(a.yMax - a.yMin, b.yMax - b.yMin);
        // PDF word boxes can touch the line under them without the letters doing so. A real printed collision has
        // the same left edge and covers most of the shorter word.
        if (x > 2 && y > shorter * 0.65 && Math.abs(a.xMin - b.xMin) < 5) {
          bad.push(`${label} page ${pageIndex + 1}: ${a.text} / ${b.text} (${x.toFixed(1)} x ${y.toFixed(1)} pt)`);
          if (bad.length === 80) return bad;
        }
      }
    }
  }
  return bad;
}

test('a printed report does not write texts over each other at 16, 24 and 32 px', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 420 } });
  const bad: string[] = [];
  const dir = join(OUT, 'print-pdf');
  mkdirSync(dir, { recursive: true });
  try {
    await page.goto(`${base}/index.html`);
    await page.evaluate(() => document.fonts.ready);
    await page.selectOption('#area', 'understanding');
    await page.click('button[data-name="fail-full-4hz"]');
    await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
    await page.emulateMedia({ media: 'print' });
    const session = await page.context().newCDPSession(page);
    for (const size of [16, 24, 32]) {
      await session.send('Page.setFontSizes', { fontSizes: { standard: size } });
      await page.waitForTimeout(450);
      for (const landscape of [false, true]) {
        const label = `${size}-${landscape ? 'landscape' : 'portrait'}`;
        const pdf = await page.pdf({ format: 'A4', landscape, printBackground: true });
        const pdfPath = join(dir, `report-${label}.pdf`);
        writeFileSync(pdfPath, pdf);
        execFileSync('pdftoppm', ['-png', '-r', '72', pdfPath, join(dir, `report-${label}`)]);
        bad.push(...overlappingWords(pdf, label));
      }
    }
  } finally {
    await page.close();
  }
  assert.deepEqual(bad, []);
});
