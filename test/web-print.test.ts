// Printed report pagination checks in Chromium, using Poppler to inspect the real PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { OUT } from './helpers.ts';
import { base, browser } from './web-page.ts';

interface Word {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  text: string;
}

interface PictureBox {
  page: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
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

function magenta(r: number, g: number, b: number): boolean {
  return r > 230 && g < 80 && b > 230;
}

/** Dark writing inside one magenta rectangle. The report's pictures and chart places are painted magenta for this check. */
function writingInsidePictures(pngPath: string, label: string, pageNumber: number): { bad: string[]; rectangles: number; boxes: PictureBox[] } {
  const png = PNG.sync.read(readFileSync(pngPath));
  const { width: w, height: h, data } = png;
  const seen = new Uint8Array(w * h);
  const bad: string[] = [];
  const boxes: PictureBox[] = [];
  let rectangles = 0;
  const ink = (i: number) => {
    const p = i * 4;
    return magenta(data[p], data[p + 1], data[p + 2]);
  };
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || !ink(start)) continue;
    const stack = [start];
    seen[start] = 1;
    let count = 0;
    let xMin = w;
    let xMax = -1;
    let yMin = h;
    let yMax = -1;
    while (stack.length) {
      const i = stack.pop()!;
      count++;
      const x = i % w;
      const y = Math.floor(i / w);
      xMin = Math.min(xMin, x);
      xMax = Math.max(xMax, x);
      yMin = Math.min(yMin, y);
      yMax = Math.max(yMax, y);
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (j < 0 || j >= w * h || seen[j] || !ink(j)) continue;
        // Do not join one pixel past the left or right edge.
        if (Math.abs((j % w) - x) > 1) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    if (count < 80) continue;
    rectangles++;
    boxes.push({ page: pageNumber, xMin, xMax, yMin, yMax });
    let dark = 0;
    for (let y = yMin + 2; y <= yMax - 2; y++) {
      for (let x = xMin + 2; x <= xMax - 2; x++) {
        const p = (y * w + x) * 4;
        if (data[p] < 120 && data[p + 1] < 120 && data[p + 2] < 120) dark++;
      }
    }
    if (dark >= 4) {
      bad.push(`${label} page ${pageNumber}: ${dark} dark pixels inside a picture or chart rectangle at x ${xMin}-${xMax}, y ${yMin}-${yMax}`);
    }
  }
  return { bad, rectangles, boxes };
}

function pictureOverlaps(dir: string, prefix: string, label: string): { bad: string[]; rectangles: number; boxes: PictureBox[]; pages: number } {
  const pages = readdirSync(dir)
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith('.png'))
    .sort((a, b) => Number(/-(\d+)\.png$/.exec(a)?.[1]) - Number(/-(\d+)\.png$/.exec(b)?.[1]));
  const scans = pages.map((f, i) => writingInsidePictures(join(dir, f), label, i + 1));
  return { bad: scans.flatMap((scan) => scan.bad), rectangles: scans.reduce((n, scan) => n + scan.rectangles, 0), boxes: scans.flatMap((scan) => scan.boxes), pages: pages.length };
}


function findPhrase(pages: Word[][], phrase: string): { page: number; word: Word } | undefined {
  const parts = phrase.split(' ');
  for (const [pageIndex, words] of pages.entries()) {
    for (let i = 0; i + parts.length <= words.length; i++) {
      if (parts.every((part, j) => words[i + j].text === part)) return { page: pageIndex + 1, word: words[i] };
    }
  }
  return undefined;
}

function headingsAwayFromPictures(label: string, pages: Word[][], scan: { boxes: PictureBox[] }): string[] {
  const bad: string[] = [];
  for (const phrase of [
    'Flashes per second over an area above the limit',
    'Area flashing more than 3 times a second, share of the limit',
    'Field at the worst moment',
  ]) {
    const found = findPhrase(pages, phrase);
    if (!found) {
      bad.push(`${label}: heading not found: ${phrase}`);
      continue;
    }
    const follows = scan.boxes.some((box) => box.page === found.page && box.yMin > found.word.yMax + 2);
    if (!follows) bad.push(`${label} page ${found.page}: heading stands without its picture or chart: ${phrase}`);
  }
  return bad;
}

const popplerMissing = ['pdftotext', 'pdftoppm'].some((command) => spawnSync(command, ['-v'], { stdio: 'ignore' }).error);
const popplerSkip = popplerMissing && !process.env.GITHUB_ACTIONS
  ? 'poppler-utils is not installed, so the printed report test is skipped on this machine'
  : false;

test('a printed report does not write texts or pictures over each other at 16, 24 and 32 px', { skip: popplerSkip }, async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 420 } });
  const bad: string[] = [];
  const dir = join(OUT, 'print-pdf');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    await page.goto(`${base}/index.html`);
    await page.evaluate(() => document.fonts.ready);
    await page.selectOption('#area', 'understanding');
    await page.click('button[data-name="fail-full-4hz"]');
    await page.waitForSelector('#report:not([hidden])', { timeout: 60000 });
    await page.emulateMedia({ media: 'print' });
    const session = await page.context().newCDPSession(page);

    async function paintInk(): Promise<void> {
      await page.evaluate(() => {
        const colour = 'rgb(255, 0, 255)';
        for (const canvas of document.querySelectorAll<HTMLCanvasElement>('#report canvas')) {
          const context = canvas.getContext('2d');
          if (!context) continue;
          context.save();
          context.setTransform(1, 0, 0, 1, 0, 0);
          context.fillStyle = colour;
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.restore();
        }
        for (const chart of document.querySelectorAll<HTMLElement>('#report .chart')) {
          chart.replaceChildren();
          chart.style.background = colour;
        }
      });
    }

    const normalWords = new Map<string, Word[][]>();

    async function printAll(ink: boolean): Promise<void> {
      for (const size of [16, 24, 32]) {
        await session.send('Page.setFontSizes', { fontSizes: { standard: size } });
        await page.waitForTimeout(450);
        for (const landscape of [false, true]) {
          const label = `${size}-${landscape ? 'landscape' : 'portrait'}`;
          // The page draws the charts and stills again when the text size changes, so paint after that work.
          if (ink) await paintInk();
          const pdf = await page.pdf({ format: 'A4', landscape, printBackground: true });
          if (!ink) {
            const pages = wordsByPage(pdf);
            normalWords.set(label, pages);
            bad.push(...overlappingWords(pdf, label));
            const flat = pages.flat();
            for (const piece of ['0:00.0', '0:02.9']) {
              if (flat.some((word) => word.text === piece)) bad.push(`${label}: worst-window time breaks inside a number at ${piece}`);
            }
            continue;
          }
          const prefix = `report-ink-${label}`;
          const pdfPath = join(dir, `${prefix}.pdf`);
          writeFileSync(pdfPath, pdf);
          execFileSync('pdftoppm', ['-png', '-r', '72', pdfPath, join(dir, prefix)]);
          const scan = pictureOverlaps(dir, prefix, label);
          if (scan.rectangles !== 7) bad.push(`${label}: ${scan.rectangles} painted picture or chart rectangles, not 7`);
          bad.push(...scan.bad);
          if (scan.rectangles === 7) {
            const stills = scan.boxes.slice(-2);
            for (const [which, box] of stills.entries()) {
              const width = box.xMax - box.xMin + 1;
              if (width > 250) bad.push(`${label} page ${box.page}: ${which === 0 ? 'Before' : 'After'} picture is ${width} paper px wide, over about 240`);
            }
            if (stills[0].page !== stills[1].page) bad.push(`${label}: Before and After are on different pages`);
          }
          if (size === 16 && scan.pages > 6) bad.push(`${label}: ${scan.pages} pages, more than about the 0.8.1 length`);
          const words = normalWords.get(label);
          if (words) bad.push(...headingsAwayFromPictures(label, words, scan));
        }
      }
    }

    await printAll(false);
    await printAll(true);
  } finally {
    await page.close();
  }
  assert.deepEqual(bad, []);
});
