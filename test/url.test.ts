// Web page mode: Chromium under a controlled clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, writeClip } from './helpers.ts';
import { css, msgs, page, run, short, stillPng } from './url-page.ts';

test('CSS keyframes at 4 flashes a second fail, at 2 a second pass (stepped animation time)', () => {
  const f4 = run(page('css-4hz', '<div id="f"></div>', css(0.25)));
  const f2 = run(page('css-2hz', '<div id="f"></div>', css(0.5)));
  assert.equal(f4.wcag231, 'fail');
  assert.equal(f4.general.maxFlashesPerSecond, 4);
  assert.equal(f2.wcag231, 'pass');
  assert.equal(f2.general.maxFlashesPerSecond, 2);
  assert.equal(f4.media.kind, 'url');
  assert.equal(f4.settings.display.width, 1024);
});

test('requestAnimationFrame animation driven by performance.now() follows the page clock', () => {
  const js = (hz: number) =>
    `<canvas id="c" width="1024" height="768" style="position:fixed;inset:0"></canvas><script>const c=document.getElementById('c').getContext('2d');function d(){const s=Math.floor(performance.now()/1000*${2 * hz})%2;c.fillStyle=s?'#fff':'#000';c.fillRect(0,0,1024,768);requestAnimationFrame(d)}requestAnimationFrame(d)</script>`;
  const r5 = run(page('raf-5hz', js(5)));
  const r1 = run(page('raf-1hz', js(1)));
  assert.equal(r5.wcag231, 'fail');
  // the page draws on its own 16 ms animation ticks and is sampled at 30 fps, so a toggle can land one frame early
  // or late: the measured rate may read half a flash high
  assert.ok(r5.general.maxFlashesPerSecond >= 5 && r5.general.maxFlashesPerSecond <= 5.5, String(r5.general.maxFlashesPerSecond));
  assert.equal(r1.wcag231, 'pass');
});

test('setInterval flashing a 100 x 100 CSS px box is measured at 10,000 CSS px and passes on area', () => {
  const body = `<div id="b" style="position:fixed;left:200px;top:200px;width:100px;height:100px;background:#000"></div><script>let s=0;setInterval(()=>{s^=1;document.getElementById('b').style.background=s?'#fff':'#000'},100)</script>`;
  const f = page('interval-small', body);
  const small = run(f);
  assert.equal(small.wcag231, 'pass');
  assert.equal(small.general.maxAreaOverRate, 10000);
});

test('a playing <video> is stepped by seeking', async () => {
  const clip = await writeClip('fail-full-4hz', '.mp4');
  const f = page('video', `<video src="${clip.split('/').pop()}" muted autoplay loop playsinline style="position:fixed;inset:0;width:100%;height:100%;object-fit:fill"></video>`);
  const r = run(f);
  assert.equal(r.wcag231, 'fail');
  // a video in a page is sampled at the capture rate, which is said as a warning
  assert.ok(r.reasons.some((x: { code: string }) => x.code === 'sample-rate'));
});

test('a CSS animation and a <video> inside shadow roots (open and closed) are stepped like the rest of the page', async () => {
  const anim = run(
    page(
      'shadow-css',
      `<div id="h"></div><script>const r=document.getElementById('h').attachShadow({mode:'open'});r.innerHTML='<style>${css(0.25)}</style><div id="f"></div>'</script>`,
    ),
  );
  assert.equal(anim.wcag231, 'fail', msgs(anim));
  assert.equal(anim.general.maxFlashesPerSecond, 4);
  const clip = (await writeClip('fail-full-4hz', '.mp4')).split('/').pop();
  const vid = run(
    page(
      'shadow-video',
      `<flash-player></flash-player><script>customElements.define('flash-player',class extends HTMLElement{constructor(){super();const r=this.attachShadow({mode:'closed'});r.innerHTML='<video src="${clip}" muted autoplay loop playsinline style="position:fixed;inset:0;width:100%;height:100%;object-fit:fill"></video>'}})</script>`,
    ),
  );
  assert.equal(vid.wcag231, 'fail', msgs(vid));
  assert.ok(vid.reasons.some((x: { code: string }) => x.code === 'sample-rate'), msgs(vid));
});

test('a closed shadow root the page clock cannot reach is named, not passed', () => {
  stillPng();
  const r = short(page('shadow-declarative', '<div><template shadowrootmode="closed"><img src="still.png"></template></div>'));
  assert.equal(r.complete, false, msgs(r));
  assert.notEqual(r.verdict, 'pass');
  assert.ok(r.reasons.some((x) => x.code === 'uncontrolled-content' && /shadow root/.test(x.message)), msgs(r));
});

test('a declared closed shadow root is named even when script made closed roots are gone by the end', () => {
  const r = short(
    page(
      'shadow-closed-gone',
      `<div><template shadowrootmode="closed"><span>hi</span></template></div><div id="h"></div><script>document.getElementById('h').attachShadow({mode:'closed'});setTimeout(()=>document.getElementById('h').remove(),600)</script>`,
    ),
  );
  assert.equal(r.complete, false, msgs(r));
  assert.ok(r.reasons.some((x) => x.code === 'uncontrolled-content' && /1 closed shadow root/.test(x.message)), msgs(r));
});

test('a local page that navigates elsewhere keeps the folder of the page given', async () => {
  const a = join(OUT, 'nav-a');
  const b = join(OUT, 'nav-b');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  const { copyFileSync } = await import('node:fs');
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), join(b, 'anim.gif'));
  writeFileSync(join(b, 'index.html'), '<!doctype html><body style="margin:0;background:#000"><img src="anim.gif" width="40" height="40"></body>');
  const f = join(a, 'index.html');
  writeFileSync(f, `<!doctype html><body style="margin:0;background:#000"><script>location.href='../nav-b/index.html'</script></body>`);
  const rep = short(f, ['--settle', '0.5']);
  assert.equal(rep.complete, false, msgs(rep));
  // the image beside the page it went to is outside the folder of the page given, so it is not read
  assert.ok(rep.reasons.some((x) => /not read/.test(x.message) && /anim\.gif/.test(x.message) && /outside/.test(x.message)), msgs(rep));
  assert.ok(!rep.reasons.some((x) => /animated image/.test(x.message)), msgs(rep));
});

test('a temporary SVG animation leaves a coverage warning', () => {
  const r = short(page('temporary-svg', `<script>
    setTimeout(() => document.body.innerHTML = '<svg><set attributeName="fill" to="red"/></svg>', 400);
    setTimeout(() => document.querySelector('svg').remove(), 1100);
  </script>`));
  assert.equal(r.complete, false, msgs(r));
  assert.match(msgs(r), /1 SVG animation element/);
});

test('an iframe added and removed during capture leaves a coverage warning', () => {
  const r = short(page('temporary-frame', `<script>
    const frame = document.createElement('iframe');
    setTimeout(() => document.body.append(frame), 400);
    setTimeout(() => frame.remove(), 1100);
  </script>`));
  assert.equal(r.complete, false, msgs(r));
  assert.ok(r.reasons.some((x) => x.code === 'uncontrolled-content' && /iframe/.test(x.message)), msgs(r));
});
