// The page with the browser's text size at 200%, on phones and on a wide screen, and where the keyboard focus lands.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { OUT } from './helpers.ts';
import { base, browser } from './web-page.ts';

let large: Browser;
before(async () => {
  // the text size a person sets in Chromium, 32 px where the usual is 16
  large = await chromium.launch({ headless: true, args: ['--blink-settings=defaultFontSize=32'] });
});
after(async () => {
  await large?.close();
});

const refused = join(OUT, 'not-a-video.txt');
writeFileSync(refused, 'not a video');

const STATES: Record<string, (page: Page) => Promise<unknown>> = {
  empty: async () => undefined,
  report: async (page) => {
    await page.click('button[data-name="fail-full-4hz"]');
    await page.waitForSelector('#report:not([hidden])', { timeout: 0 });
  },
  refused: async (page) => {
    await page.setInputFiles('#file', refused);
    await page.waitForSelector('#error:not([hidden])', { timeout: 0 });
  },
};

/** What is wrong with the page as it stands: sideways scroll, text past the window or cut off, texts over each other. */
function faults(): string[] {
  const bad: string[] = [];
  const width = document.documentElement.clientWidth;
  const more = document.documentElement.scrollWidth - width;
  if (more > 0) bad.push(`the page scrolls sideways by ${more} px`);
  const size = parseFloat(getComputedStyle(document.body).fontSize);
  if (size !== 32) bad.push(`the text is ${size} px, not the 32 px set in the browser`);
  const seen: { text: string; rects: DOMRect[] }[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const el = node.parentElement!;
    const text = node.textContent!.trim();
    // long commands and the table of windows scroll in boxes of their own; the rail stays over the page
    if (!text || !el.checkVisibility() || el.closest('.sr-only, .code, .table-wrap, .rail, select, title, script')) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = el.closest('svg') ? [el.getBoundingClientRect()] : [...range.getClientRects()];
    if (rects.some((r) => r.right > width + 1 || r.left < -1)) bad.push(`past the window: ${text}`);
    for (let box: HTMLElement | null = el; box; box = box.parentElement) {
      if (getComputedStyle(box).overflowX === 'hidden' && rects.some((r) => r.right > box!.getBoundingClientRect().right + 1)) bad.push(`cut off: ${text}`);
    }
    // a line box is higher than its letters
    const letters = rects.map((r) => new DOMRect(r.x, r.y + r.height * 0.17, r.width, r.height * 0.66));
    for (const other of seen) {
      if (other.rects.some((a) => letters.some((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1))) {
        bad.push(`over each other: ${other.text} / ${text}`);
      }
    }
    seen.push({ text, rects: letters });
  }
  return bad;
}

for (const [state, reach] of Object.entries(STATES)) {
  test(`text at 200% fits the page: ${state}`, async () => {
    for (const width of [320, 390, 1440]) {
      const page = await large.newPage({ viewport: { width, height: 800 } });
      await page.goto(`${base}/index.html`);
      await page.evaluate(() => document.fonts.ready);
      await reach(page);
      assert.deepEqual(await page.evaluate(faults), [], `${width} px`);
      await page.close();
    }
  });
}

test('a phone with text at 200% shows the whole value of a setting, also after a new choice', async () => {
  const page = await large.newPage({ viewport: { width: 320, height: 800 } });
  await page.goto(`${base}/index.html`);
  await page.selectOption('#area', 'understanding');
  const shown = await page.evaluate(() => {
    const pick = document.querySelector('#area')!.parentElement!;
    const style = getComputedStyle(pick, '::after');
    return { text: style.content, lines: Math.round((parseFloat(style.height) - 20) / parseFloat(style.lineHeight)), fits: pick.scrollWidth <= pick.clientWidth };
  });
  assert.match(shown.text, /Understanding note: 87,296 CSS px/);
  assert.ok(shown.lines > 1, 'broken over lines');
  assert.ok(shown.fits);
  await page.close();
});

test('the Stop control keeps its place with text at 200%', async () => {
  for (const width of [320, 1440]) {
    const page = await large.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${base}/index.html`);
    // the page's own progress line, before the first details and with them
    const places = await page.evaluate(() => {
      document.querySelector<HTMLElement>('#empty')!.hidden = true;
      document.querySelector<HTMLElement>('#busy')!.hidden = false;
      return ['Starting', '0:04.33 of 0:08.00 screened, 105 frames, 3.8 s'].map((text) => {
        document.querySelector('#busy-detail')!.textContent = text;
        return document.querySelector('#cancel')!.getBoundingClientRect().y;
      });
    });
    assert.equal(places[1], places[0], `${width} px`);
    await page.close();
  }
});

test('the charts are drawn again when the text size changes under an open report', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await page.goto(`${base}/index.html`);
  await STATES.report(page);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.waitForFunction(() => ['#rate-chart', '#area-chart', '#fix-chart'].every((id) => {
    const box = document.querySelector(id)!;
    return box.clientHeight > 160 && Math.abs(box.querySelector('svg')!.viewBox.baseVal.height - box.clientHeight) <= 1;
  }), undefined, { timeout: 10000 });
  await page.close();
});

test('a control that gets the keyboard focus is in view, going forwards and back', async () => {
  for (const [width, height] of [[390, 800], [1024, 768], [1440, 900]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(`${base}/index.html`);
    await STATES.report(page);
    const hidden = await page.evaluate(() => {
      const bad: string[] = [];
      const controls = [...document.querySelectorAll<HTMLElement>('main button, main select, main input, main tr[tabindex]')].filter((el) => el.checkVisibility());
      for (const way of ['forwards', 'back']) {
        (document.activeElement as HTMLElement | null)?.blur();
        scrollTo(0, way === 'back' ? document.documentElement.scrollHeight : 0);
        for (const el of way === 'back' ? [...controls].reverse() : controls) {
          el.focus();
          const box = (el.id === 'file' ? document.querySelector('.drop-target')! : el).getBoundingClientRect();
          const rail = document.querySelector('.rail')!.getBoundingClientRect().bottom;
          if (box.top < rail - 1 || box.bottom > innerHeight + 1) bad.push(`${way}: ${el.id || el.dataset.name || el.textContent}`);
        }
      }
      return bad;
    });
    assert.deepEqual(hidden, [], `${width} x ${height}`);
    await page.close();
  }
});
