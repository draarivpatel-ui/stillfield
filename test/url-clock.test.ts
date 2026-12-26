import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeClip } from './helpers.ts';
import { css, page, run } from './url-page.ts';

const options = ['--duration', '2', '--display', '320x240'];

test('page reports follow animation pauses, rate, delay and repeats', () => {
  const rates = [
    ['paused', 0.25, 'a.pause()'],
    ['double', 0.5, 'a.playbackRate = 2'],
    ['normal', 0.25, ''],
    ['slow', 0.5, ''],
    ['delayed', 0.25, 'a.effect.updateTiming({delay: 5000})'],
  ] as const;
  const reports = rates.map(([name, period, setup]) => {
    const file = page(name, `<div id="f"></div><script>const a = document.getAnimations()[0]; ${setup}</script>`, css(period));
    const r = run(file, options);
    assert.ok(r.general, JSON.stringify(r));
    console.log(name, r.wcag231, r.general.maxFlashesPerSecond);
    return [r.wcag231, r.general.maxFlashesPerSecond];
  });
  assert.deepEqual(reports, [['pass', 0], ['fail', 4], ['fail', 4], ['pass', 2], ['pass', 0]]);
});

test('a playback rate that the page changes later counts from then on', () => {
  // One second still, four flashes in the next one, then still. The page doubles the speed after one second.
  const reports = ['', 'setTimeout(() => { a.playbackRate = 2; }, 1000);'].map((change, i) => {
    const file = page(`clock-rate-${i}`, `<div id="f"></div><script>
      const at = (s, c) => ({ offset: s / 3, background: c, easing: 'steps(1, end)' });
      const frames = [at(0, '#000')];
      for (let n = 0; n < 8; n++) frames.push(at(1 + n / 8, n % 2 ? '#000' : '#fff'));
      const a = document.getElementById('f').animate([...frames, at(3, '#000')], { duration: 3000, fill: 'both' });
      ${change}</script>`, '#f { width: 100vw; height: 100vh; }');
    const r = run(file, options);
    assert.ok(r.general, JSON.stringify(r));
    return r.wcag231;
  });
  assert.deepEqual(reports, ['fail', 'fail']);
});

test('a paused video stays still while the same clip loops at its chosen speed', async () => {
  const clip = (await writeClip('fail-full-4hz', '.mp4')).split('/').pop();
  const reports = ['', 'v.playbackRate = 0.5; v.play()', 'v.play()'].map((setup, i) => {
    const file = page(`clock-video-${i}`, `<video id="v" muted loop src="${clip}" style="width:100%;height:100%;object-fit:fill"></video>
      <script>v.onloadedmetadata = () => { v.currentTime = v.duration - 0.4; ${setup} }</script>`);
    const r = run(file, options);
    assert.ok(r.general, JSON.stringify(r));
    console.log(`video ${i}`, r.wcag231, r.general.maxFlashesPerSecond);
    return r.general.maxFlashesPerSecond;
  });
  assert.equal(reports[0], 0, String(reports));
  assert.ok(reports[1] >= 2 && reports[1] <= 2.5, String(reports));
  assert.ok(reports[2] >= 4, String(reports));
});
