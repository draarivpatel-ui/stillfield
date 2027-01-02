// The first screen on a phone, and where a visitor is left when a job ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Page } from 'playwright-core';
import { writeClip } from './helpers.ts';
import { base, browser } from './web-page.ts';

const phone = { width: 390, height: 844 };
const clip = 'button[data-name="fail-full-4hz"]';

async function inView(page: Page, heading: string) {
  await page.locator(heading).waitFor();
  assert.ok(await page.locator(heading).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.top >= document.querySelector('.rail')!.getBoundingClientRect().bottom && box.bottom <= innerHeight;
  }), `${heading} below the rail and in view`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'result');
}

test('a clip brings the result into focus once, only in one column and only on request', async () => {
  const page = await browser.newPage({ viewport: phone, reducedMotion: 'reduce' });
  await page.goto(`${base}/index.html#sample=fail-full-4hz`);
  await page.waitForSelector('#verdict');
  assert.equal(await page.evaluate(() => scrollY), 0, 'opening a demo');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
  const focused = await page.evaluateHandle(() => {
    const ids: string[] = [];
    document.querySelector('#result')!.addEventListener('focusin', (event) => {
      ids.push((event.target as HTMLElement).id);
    });
    return ids;
  });
  await page.click(clip);
  await inView(page, '#verdict');
  assert.deepEqual(await focused.jsonValue(), ['result']);
  assert.equal(await page.textContent('#verdict'), 'Fail');
  assert.equal(await page.getAttribute('#result', 'aria-live'), 'polite');
  assert.equal(await page.getAttribute('#result', 'aria-busy'), 'false');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click(clip);
  await page.waitForSelector('#verdict');
  assert.ok(await page.locator(clip).evaluate((el) => el === document.activeElement));
  // A click on the report and a key must not draw a ring round all of it.
  await page.click('#verdict');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('#result').evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  await page.close();
});

test('choosing a file and stopping a download leave the result in view', async () => {
  const page = await browser.newPage({ viewport: phone });
  await page.goto(`${base}/index.html`);
  const picker = page.waitForEvent('filechooser');
  await page.click('.drop-target .button');
  await (await picker).setFiles(await writeClip('fail-red-4hz', '.gif'));
  await inView(page, '#verdict');
  await page.route('**/pending.gif', () => {});
  await page.fill('#url', `${base}/pending.gif`);
  await page.click('#url-form button');
  await inView(page, '#busy-title');
  await page.click('#cancel');
  await inView(page, '#verdict');
  assert.equal(await page.textContent('#verdict'), 'Fail');
  await page.close();
});

test('finishing a request does not pull a visitor back from a setting or a scroll', async () => {
  const page = await browser.newPage({ viewport: phone });
  await page.goto(`${base}/index.html`);
  for (const action of ['setting', 'scroll']) {
    const pending = Promise.withResolvers<void>();
    await page.route(`**/${action}.gif`, async (route) => {
      await pending.promise;
      await route.fulfill({ status: 404 });
    });
    await page.fill('#url', `${base}/${action}.gif`);
    await page.press('#url', 'Enter');
    await page.waitForSelector('#busy');
    if (action === 'setting') {
      await page.focus('#area');
      await page.keyboard.press('ArrowDown');
    } else {
      await page.evaluate(() => scrollTo(0, 0));
    }
    const y = await page.evaluate(() => scrollY);
    pending.resolve();
    await page.waitForSelector('#error');
    assert.equal(await page.evaluate(() => scrollY), y, action);
    if (action === 'setting') assert.equal(await page.evaluate(() => document.activeElement?.id), 'area');
  }
  await page.close();
});

test('phone and coarse pointer controls are at least 44 px high', async () => {
  for (const [width, hasTouch] of [[320, false], [1280, true]] as const) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch });
    await page.goto(`${base}/index.html`);
    await page.route('**/pending.gif', () => {});
    await page.fill('#url', `${base}/pending.gif`);
    await page.click('#url-form button');
    await page.waitForSelector('#cancel');
    const short = await page.locator('.rail a, .samples button, .intake .button, #cancel').evaluateAll((controls) =>
      controls.filter((el) => el.getBoundingClientRect().height < 44).map((el) => el.textContent));
    assert.deepEqual(short, [], `${width} px`);
    await page.close();
  }
});

test('the privacy note applies to phones too', async () => {
  const page = await browser.newPage({ viewport: phone });
  await page.goto(`${base}/index.html`);
  assert.match(await page.innerText('.privacy'), /screened on this device/);
  assert.doesNotMatch(await page.innerText('body'), /on this computer/i);
  await page.close();
});

test('a dropped GIF and a readable Media URL show the verdict on a phone', async () => {
  const gif = await readFile(await writeClip('fail-red-4hz', '.gif'));
  const page = await browser.newPage({ viewport: phone });
  await page.goto(`${base}/index.html`);
  await page.evaluate((bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'dropped.gif', { type: 'image/gif' }));
    document.querySelector('#drop')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, new Uint8Array(gif));
  await inView(page, '#verdict');
  assert.equal(await page.textContent('#verdict'), 'Fail');
  await page.route('**/remote.gif', (route) => route.fulfill({ contentType: 'image/gif', body: gif }));
  await page.fill('#url', `${base}/remote.gif`);
  await page.press('#url', 'Enter');
  await inView(page, '#verdict');
  assert.match(await page.innerText('#media-line'), /remote\.gif/);
  assert.equal(await page.textContent('#verdict'), 'Fail');
  await page.close();
});

test('an unreachable server and a server without cross origin permission show a readable error', async (t) => {
  const gif = await readFile(await writeClip('pass-full-2hz', '.gif'));
  // Another port makes a different origin. Let Chromium enforce the missing permission.
  const server = createServer((_, res) => res.writeHead(200, { 'Content-Type': 'image/gif' }).end(gif));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const other = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const url of [`${base}/offline.gif`, `${other}/denied.gif`]) {
    const page = await browser.newPage({ viewport: phone });
    await page.goto(`${base}/index.html`);
    await page.route('**/offline.gif', (route) => route.abort('connectionrefused'));
    await page.fill('#url', url);
    await page.click('#url-form button');
    await inView(page, '.error-title');
    assert.match(await page.innerText('#error-text'), /unreachable.*cross origin.*Download the file/);
    assert.equal(await page.innerText('#error-cli'), `stillfield ${url}`);
    await page.close();
  }
});
