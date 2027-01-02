// The numbers on the time axis of the charts, over many widths, lengths and sizes of text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Report } from '../src/core/index.ts';
import { rateChart, setChartSize } from '../web/src/charts.ts';

/** The labels under the time axis of a clip of this length, each with the place of its middle. */
function labels(duration: number): { text: string; x: number }[] {
  const side = { maxFlashesPerSecond: 0 };
  const report = {
    media: { duration }, worstWindows: [], general: side, red: side,
    timeline: { t: [0], generalFlashes: [0], redFlashes: [0] },
  } as unknown as Report;
  return [...rateChart(report, 0).matchAll(/<text class="tick" x="([\d.]+)"[^>]*text-anchor="middle">([^<]*)</g)].map((m) => ({ text: m[2], x: Number(m[1]) }));
}

// every quarter of a second up to five minutes, then up to three hours
const LENGTHS = [...Array.from({ length: 1197 }, (_, i) => 1 + i / 4), 28.25, 29.95, 59.95, 119.95, 299.95, ...Array.from({ length: 180 }, (_, i) => 300.5 + i * 58)];

test('the time axis has at least two numbers, and none touches another or the end', () => {
  const bad: string[] = [];
  for (const scale of [1.1, 1.25, 1.5, 1.75, 2]) {
    for (const width of [254, 294, 324, 430, 600, 702, 942, 1100, 1342]) {
      setChartSize(width, scale);
      for (const duration of LENGTHS) {
        const at = labels(duration);
        const where = `${width} px, ${scale} times, ${duration} s: ${at.map((l) => l.text).join(', ')}`;
        // the numbers are set in a mono of 11 px, each letter 0.6 of that wide
        const half = (l: { text: string }) => (l.text.length * 6.6 * scale) / 2;
        if (at.length < 2) bad.push(`too few, ${where}`);
        if (at.some((l, i) => i > 0 && l.x - half(l) <= at[i - 1].x + half(at[i - 1]))) bad.push(`touching, ${where}`);
        if (at.some((l) => l.x > width - 22 * scale + 0.01 || l.x + half(l) > width)) bad.push(`past the end, ${where}`);
      }
    }
  }
  setChartSize(1000, 1);
  assert.deepEqual(bad.slice(0, 20), [], `${bad.length} in all`);
});

test('the time axis at the usual text size keeps its steps', () => {
  for (const [width, duration, expected] of [
    [254, 3, '0 s, 1 s, 2 s, 3 s'], [254, 29, '0 s, 10 s, 20 s'], [254, 240, '0 s, 2:00, 4:00'],
    [942, 29, '0 s, 5 s, 10 s, 15 s, 20 s, 25 s'], [942, 240, '0 s, 30 s, 1:00, 1:30, 2:00, 2:30, 3:00, 3:30, 4:00'],
  ] as const) {
    setChartSize(width, 1);
    assert.equal(labels(duration).map((l) => l.text).join(', '), expected, `${width} px, ${duration} s`);
  }
  setChartSize(1000, 1);
});
