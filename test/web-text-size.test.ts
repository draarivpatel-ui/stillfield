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
    await page.waitForSelector('#report:not([hidden])', { timeout: 90000 });
  },
  refused: async (page) => {
    await page.setInputFiles('#file', refused);
    await page.waitForSelector('#error:not([hidden])', { timeout: 90000 });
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

test('all three section links are reachable and land below the rail, also at 200%', async () => {
  for (const from of [browser, large]) {
    const page = await from.newPage();
    for (const [width, height] of [[320, 800], [390, 844], [768, 1024], [844, 390]]) {
      await page.setViewportSize({ width, height });
      await page.goto(`${base}/index.html`);
      await page.evaluate(() => document.fonts.ready);
      const rail = await page.locator('.rail').evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(rail < height / 3, `rail takes ${rail} of ${height} px`);
      if (width === 390 && from === browser) assert.ok(rail <= 61, 'one row');
      for (const id of ['how', 'cli', 'top']) {
        const link = page.locator(`nav a[href="#${id}"]`);
        assert.ok(await link.isVisible(), `${id} at ${width} px`);
        await link.focus();
        assert.ok(await link.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth;
        }), `${id} can be read`);
        await page.keyboard.press('Enter');
        await page.waitForURL(`**/index.html#${id}`);
        const top = await page.locator(`#${id}`).evaluate((el) => el.getBoundingClientRect().top);
        assert.ok(top >= rail - 1 && top < height, `${id} at ${top}, rail ${rail}`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
    }
    await page.close();
  }
});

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

test('the Stop control keeps its place when a long progress line comes in', async () => {
  for (const [name, from] of [['100%', browser], ['200%', large]] as const) {
    const page = await from.newPage({ viewport: { width: 320, height: 800 } });
    await page.goto(`${base}/index.html`);
    // the page's own progress line, before the first details and with them
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('#empty')!.hidden = true;
      document.querySelector<HTMLElement>('#busy')!.hidden = false;
    });
    const moved: string[] = [];
    for (let width = 320; width <= 1440; width += 20) {
      await page.setViewportSize({ width, height: 800 });
      const places = await page.evaluate(() => ['Starting', '4:59.99 of 5:00.00 screened, 9000 frames, 312.4 s'].map((text) => {
        document.querySelector('#busy-detail')!.textContent = text;
        const busy = document.querySelector('#busy')!.getBoundingClientRect();
        return document.querySelector('#cancel')!.getBoundingClientRect().y - busy.y;
      }));
      if (places[1] !== places[0]) moved.push(`${width} px: from ${places[0]} to ${places[1]}`);
    }
    assert.deepEqual(moved, [], name);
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
          // the left column scrolls by itself and cuts what is outside
          const column = el.closest('.intake')?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, innerHeight);
          if (box.top < Math.max(rail, column.top) - 1 || box.bottom > Math.min(innerHeight, column.bottom) + 1) bad.push(`${way}: ${el.id || el.dataset.name || el.textContent}`);
        }
      }
      return bad;
    });
    assert.deepEqual(hidden, [], `${width} x ${height}`);
    await page.close();
  }
});

test('the left column stays in view beside a report, and all of it can be scrolled to', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await STATES.report(page);
  const column = () => page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('.intake')!;
    const box = el.getBoundingClientRect();
    const rail = document.querySelector('.rail')!.getBoundingClientRect().bottom;
    return { inView: box.top >= rail && box.bottom <= innerHeight, scrolls: el.scrollHeight > el.clientHeight, sideways: el.scrollWidth > el.clientWidth };
  });
  await page.evaluate(() => scrollTo(0, 700));
  assert.deepEqual(await column(), { inView: true, scrolls: true, sideways: false }, '900 px high');
  await page.evaluate(() => document.querySelector('.intake')!.scrollTo(0, 1e6));
  const last = await page.evaluate(() => document.querySelector('.privacy')!.getBoundingClientRect().bottom <= innerHeight);
  assert.ok(last, 'the end of the column');
  // no scroll bar of its own where everything fits
  await page.setViewportSize({ width: 1440, height: 1200 });
  assert.deepEqual(await column(), { inView: true, scrolls: false, sideways: false }, '1200 px high');
  await page.close();
});

test('on paper the left column is printed whole', async () => {
  // a landscape sheet has two columns too, and nothing on it can scroll
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.goto(`${base}/index.html`);
  await page.emulateMedia({ media: 'print' });
  const column = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('.intake')!;
    return { cut: el.scrollHeight - el.clientHeight, overflow: getComputedStyle(el).overflowY };
  });
  assert.deepEqual(column, { cut: 0, overflow: 'visible' });
  await page.close();
});

test('a finished report is drawn once', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/index.html`);
  await page.evaluate(() => {
    const w = window as unknown as { __drawn: number };
    w.__drawn = 0;
    new MutationObserver(() => { w.__drawn++; }).observe(document.querySelector('#rate-chart')!, { childList: true });
  });
  await STATES.report(page);
  await page.waitForTimeout(600);
  const drawn = () => page.evaluate(() => (window as unknown as { __drawn: number }).__drawn);
  assert.equal(await drawn(), 1);
  // another width is a reason to draw again
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.waitForFunction(() => (window as unknown as { __drawn: number }).__drawn === 2, undefined, { timeout: 10000 });
  await page.close();
});
