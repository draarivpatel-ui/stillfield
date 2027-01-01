// Analyzer behaviour on the synthetic proof set and on hand built edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLIPS, generateClip, FlashAnalyzer, ReducedFlashFilter } from '../src/core/index.ts';
import type { AnalyzerOptions, ClipSpec, Report } from '../src/core/index.ts';

function run(spec: ClipSpec, extra: Partial<AnalyzerOptions> = {}, measureFieldMean = true): Report {
  const a = new FlashAnalyzer({
    width: spec.width,
    height: spec.height,
    format: 'rgb',
    displayWidth: spec.displayWidth,
    displayHeight: spec.displayHeight,
    fps: spec.fps,
    ...extra,
  }, measureFieldMean);
  for (const fr of generateClip(spec)) a.push(fr.data, fr.t);
  return a.finish();
}

const clip = (name: string) => {
  const c = CLIPS.find((x) => x.name === name);
  if (!c) throw new Error(name);
  return c;
};

for (const spec of CLIPS.filter((c) => c.expect)) {
  test(`proof clip ${spec.name}: ${spec.description}`, () => {
    const r = run(spec);
    const e = spec.expect!;
    assert.equal(r.wcag231, e.wcag231, `wcag231 for ${spec.name}`);
    assert.equal(r.verdict, e.verdict, `verdict for ${spec.name}: ${r.reasons.map((x) => x.code).join(', ')}`);
    for (const code of e.codes ?? []) assert.ok(r.reasons.some((x) => x.code === code), `${spec.name} has ${code}`);
    if (e.verdict === 'pass') assert.equal(r.reasons.filter((x) => x.level !== 'info').length, 0);
  });
}

/** A uniform frame sequence from a luminance list (0 to 255 grey levels), one value per frame. */
function greys(levels: number[], fps: number, size = 64): { data: Uint8Array; t: number }[] {
  return levels.map((v, i) => ({ data: new Uint8Array(size * size * 3).fill(v), t: i / fps }));
}

function runFrames(frames: { data: Uint8Array; t: number }[], o: Partial<AnalyzerOptions> = {}): Report {
  const a = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 1024, displayHeight: 768, ...o });
  for (const f of frames) a.push(f.data, f.t);
  return a.finish();
}

test('field mean measurement: field, quarter and detail only outcomes', () => {
  const full = run(clip('fail-full-4hz'), { sampled: false });
  assert.equal(full.fieldMean, 'field');
  const fullReason = full.reasons.find((x) => x.code === 'general-flash');
  assert.ok(fullReason!.message.endsWith('At some point at least one whole field of 341 x 256 CSS px flashed as a whole. This does not change the result.'), fullReason!.message);

  // 172 x 128 CSS px is a quarter of a field and just over the area limit. The whole field mean moves by only
  // about 0.054 while the quarter mean crosses 0.1.
  const quarterClip: ClipSpec = {
    ...clip('fail-full-4hz'),
    name: 'quarter-field-threshold',
    regions: [{ x: 100, y: 100, w: 172, h: 128, kind: 'square', a: [0, 0, 0], b: [128, 128, 128], rate: 4 }],
  };
  const quarter = run(quarterClip, { sampled: false });
  assert.equal(quarter.wcag231, 'fail');
  assert.equal(quarter.fieldMean, 'quarter');
  const quarterReason = quarter.reasons.find((x) => x.code === 'general-flash');
  assert.ok(quarterReason!.message.endsWith('At some point a quarter of a field of 341 x 256 CSS px flashed as a whole, but no whole field that was measured did. This does not change the result.'), quarterReason!.message);

  const pan = run(clip('char-pan-stripes'), { sampled: false });
  assert.equal(pan.wcag231, 'fail');
  assert.equal(pan.fieldMean, 'none');
  const panReason = pan.reasons.find((x) => x.code === 'general-flash');
  assert.ok(panReason!.message.endsWith('No measured field of 341 x 256 CSS px, and no measured quarter of one, flashed as a whole. The flashes are counted in smaller parts of the picture. This does not change the result.'), panReason!.message);
});

test('field mean fixed answers from the independent judge', () => {
  // Fixed answers from the independent still-films-judge/judge.py run on the made clips in the 2026-12-31 proof.
  const judgeFieldAsWhole = { whole: true, quarter: true, lamps: false, pan: false, counterphase: false } as const;
  const expectedWord = { whole: 'field', quarter: 'quarter', lamps: 'none', pan: 'none', counterphase: 'none' } as const;
  const width = 512;
  const height = 384;
  const fps = 24;
  const frames = 25;

  function cellPicture(kind: keyof typeof expectedWord, frame: number): Float32Array {
    const data = new Float32Array(width * height);
    if (kind === 'whole') {
      if (frame % 2) data.fill(1);
      return data;
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let v = 0;
        if (kind === 'quarter') {
          v = frame % 2 && x >= 50 && x < 136 && y >= 50 && y < 114 ? 0.2 : 0;
        } else if (kind === 'lamps') {
          const group = (((x / 2) | 0) + ((y / 2) | 0)) % 3;
          v = group === frame % 3 ? 1 : 0;
        } else if (kind === 'pan') {
          v = Math.floor((x + frame * 4) / 8) % 2;
        } else {
          v = (x + y + frame) % 2;
        }
        data[y * width + x] = v;
      }
    }
    return data;
  }

  for (const kind of ['whole', 'quarter', 'lamps', 'pan', 'counterphase'] as const) {
    const a = new FlashAnalyzer({ width, height, format: 'luminance', displayWidth: 1024, displayHeight: 768, fps, sampled: false });
    for (let frame = 0; frame < frames; frame++) a.push(cellPicture(kind, frame), frame / fps);
    const report = a.finish();
    assert.equal(report.wcag231, 'fail', kind);
    assert.equal(report.fieldMean, expectedWord[kind], kind);
    assert.equal(report.fieldMean !== 'none', judgeFieldAsWhole[kind], kind);
  }
});

test('field mean measurement is not added to passes or red only failures', () => {
  assert.equal(run(clip('pass-full-2hz')).fieldMean, undefined);
  const red = run(clip('fail-red-4hz'));
  assert.equal(red.wcag231, 'fail');
  assert.equal(red.fieldMean, undefined);
  assert.ok(!red.reasons.some((x) => x.message.includes('This does not change the result.')));
});

test('field mean measurement changes no other part of the report', () => {
  const stripFact = (r: Report): Report => ({
    ...r,
    fieldMean: undefined,
    reasons: r.reasons.map((x) => ({
      ...x,
      message: x.message.replace(/ (At some point|No measured field)[\s\S]*This does not change the result\.$/, ''),
    })),
  });
  for (const name of ['fail-full-4hz', 'borderline-area-over', 'fail-counterphase', 'char-pan-stripes', 'fail-red-4hz', 'pass-full-2hz']) {
    const spec = clip(name);
    const measured = run(spec);
    const unmeasured = run(spec, {}, false);
    assert.equal(unmeasured.fieldMean, undefined);
    assert.deepEqual(stripFact(measured), stripFact(unmeasured), name);
  }
});

test('field mean positions include the flush right and lower edges', () => {
  // Linear luminance input, shown four times larger. The rectangles end in the last block columns and rows. Their
  // 0.102 step is over the threshold only when measured in the flush position: one or two blocks away, the still
  // strip inside the window brings the mean step under 0.1.
  function runEdgeFlash(rect: { x: number; y: number; w: number; h: number }): Report {
    const srcW = 256;
    const srcH = 192;
    const scale = 4;
    const off = new Float32Array(srcW * srcH);
    const on = new Float32Array(srcW * srcH);
    for (let y = rect.y / scale; y < (rect.y + rect.h) / scale; y++) {
      for (let x = rect.x / scale; x < (rect.x + rect.w) / scale; x++) on[y * srcW + x] = 0.102;
    }
    const a = new FlashAnalyzer({
      width: srcW,
      height: srcH,
      format: 'luminance',
      displayWidth: 1024,
      displayHeight: 768,
      fps: 10,
      sampled: false,
    });
    a.push(off, 0);
    for (let i = 1; i <= 11; i++) a.push(i % 2 ? on : off, i / 10);
    return a.finish();
  }

  const field = runEdgeFlash({ x: 1024 - 344, y: 768 - 256, w: 344, h: 256 });
  assert.equal(field.wcag231, 'fail');
  assert.equal(field.fieldMean, 'field');

  const quarter = runEdgeFlash({ x: 1024 - 172, y: 768 - 128, w: 172, h: 128 });
  assert.equal(quarter.wcag231, 'fail');
  assert.equal(quarter.fieldMean, 'quarter');
});

test('field mean positive words are true when the picture is exactly one field', () => {
  const width = 171;
  const height = 128;
  const a = new FlashAnalyzer({ width, height, format: 'luminance', displayWidth: 341, displayHeight: 256, fps: 10, sampled: false });
  for (let frame = 0; frame < 14; frame++) {
    const data = new Float32Array(width * height);
    if (frame % 2) data.fill(1);
    a.push(data, frame / 10);
  }
  const report = a.finish();
  assert.equal(report.wcag231, 'fail');
  assert.equal(report.fieldMean, 'field');
  const message = report.reasons.find((x) => x.code === 'general-flash')!.message;
  assert.ok(message.endsWith('At some point at least one whole field of 341 x 256 CSS px flashed as a whole. This does not change the result.'), message);
});

test('field mean words use the true smaller size and say when pictures are samples', () => {
  // The flashing 200 x 120 CSS px part is over the area limit. A measured quarter of the small field is
  // 160 x 120 and can flash, while the mean of the whole 320 x 240 picture moves by only 0.09375.
  function smallQuarter(sampled: boolean): Report {
    const srcW = 80;
    const srcH = 60;
    const off = new Float32Array(srcW * srcH);
    const on = new Float32Array(srcW * srcH);
    for (let y = 15; y < 45; y++) for (let x = 25; x < 75; x++) on[y * srcW + x] = 0.3;
    const a = new FlashAnalyzer({
      width: srcW,
      height: srcH,
      format: 'luminance',
      displayWidth: 320,
      displayHeight: 240,
      fps: 10,
      sampled,
    });
    a.push(off, 0);
    for (let i = 1; i <= 11; i++) a.push(i % 2 ? on : off, i / 10);
    return a.finish();
  }

  const complete = smallQuarter(false);
  assert.equal(complete.wcag231, 'fail');
  assert.equal(complete.fieldMean, 'quarter');
  const message = complete.reasons.find((x) => x.code === 'general-flash')!.message;
  assert.ok(message.endsWith('At some point a quarter of a field of 320 x 240 CSS px flashed as a whole, but no whole field that was measured did. This does not change the result.'), message);

  const sampled = smallQuarter(true);
  const sampledMessage = sampled.reasons.find((x) => x.code === 'general-flash')!.message;
  assert.ok(sampledMessage.endsWith('At some point in the pictures screened, a quarter of a field of 320 x 240 CSS px flashed as a whole, but no whole field that was measured did. This does not change the result.'), sampledMessage);

  const pan = run(clip('char-pan-stripes'));
  const noneMessage = pan.reasons.find((x) => x.code === 'general-flash')!.message;
  assert.ok(noneMessage.endsWith('No measured field of 341 x 256 CSS px, and no measured quarter of one, flashed as a whole in the pictures screened. The flashes are counted in smaller parts of the picture. This does not change the result.'), noneMessage);
});

test('field mean restart after still rows matches a plain frame by frame calculation', () => {
  const width = 64;
  const height = 64;
  const fps = 20;
  const black = new Uint8Array(width * height * 3);
  const white = new Uint8Array(width * height * 3).fill(255);
  const frames: { data: Uint8Array; t: number }[] = [];
  const add = (data: Uint8Array, count: number) => {
    for (let k = 0; k < count; k++) frames.push({ data, t: frames.length / fps });
  };

  add(black, 10);
  for (let k = 0; k < 6; k++) add(k % 2 ? black : white, 2);
  add(black, 50);
  for (let k = 0; k < 8; k++) add(k % 2 ? black : white, 2);
  add(black, 10);

  // Plain calculation written for this test: average the linear light of every pixel of every frame, then count
  // changes in the last second. It has no kept row sums or other analyzer state.
  const linear = (byte: number): number => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const means = frames.map(({ data }) => {
    let sum = 0;
    for (let p = 0; p < data.length; p += 3) sum += 0.2126 * linear(data[p]) + 0.7152 * linear(data[p + 1]) + 0.0722 * linear(data[p + 2]);
    return sum / (width * height);
  });
  const changes: number[] = [];
  for (let i = 1; i < means.length; i++) if (means[i] !== means[i - 1]) changes.push(frames[i].t);
  let plainPeak = 0;
  for (const { t } of frames) plainPeak = Math.max(plainPeak, changes.filter((x) => x > t - 1 + 1e-6 && x <= t).length);
  assert.equal(plainPeak, 8);

  const a = new FlashAnalyzer({ width, height, format: 'rgb', displayWidth: 1024, displayHeight: 768, fps, sampled: false });
  for (const f of frames) a.push(f.data, f.t);
  const report = a.finish();
  const measuredPeak = (a as unknown as { meanField?: { peakCount: number } }).meanField?.peakCount;
  assert.equal(measuredPeak, plainPeak);
  assert.equal(report.wcag231, 'fail');
  assert.equal(report.fieldMean, 'field');
});


test('ten pictures of 0.1 s are one second apart from floating point rounding', () => {
  const width = 6;
  const height = 6;
  const frames = Array.from({ length: 10 }, () => new Uint8Array(width * height).fill(255));
  const a = new FlashAnalyzer({ width, height, format: 'luminance', fps: 10, timeline: false });
  let t = 0;
  for (const frame of frames) {
    a.push(frame, t);
    t += 0.1;
  }
  const r = a.finish(t);
  assert.equal(t < 1, true, 'the accumulated floating point end really is just below one second');
  assert.ok(!r.reasons.some((x) => x.code === 'too-short'), JSON.stringify(r.reasons));
});

test('6 transitions in one second is at the limit, 7 fails', () => {
  // 10 fps: toggles on frames 1..6 then hold: transitions at 0.1 .. 0.6 s
  const six = [0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0, 0, 0];
  const seven = [0, 255, 0, 255, 0, 255, 0, 255, 255, 255, 255, 255, 255];
  const r6 = runFrames(greys(six, 10), { fps: 10 });
  const r7 = runFrames(greys(seven, 10), { fps: 10 });
  assert.equal(r6.wcag231, 'pass');
  assert.ok(r6.reasons.some((x) => x.code === 'general-at-limit'));
  assert.equal(r7.wcag231, 'fail');
  assert.equal(r7.general.maxFlashesPerSecond, 3.5);
});

test('the one second window is half open: transitions exactly 1 s apart are not in one window', () => {
  // 7 transitions spread so the first and the seventh are exactly 1.0 s apart (frames at 0..1.0 s, step 1/6)
  const frames = greys([0, 255, 0, 255, 0, 255, 0, 255, 255, 255], 6);
  const r = runFrames(frames, { fps: 6 });
  // transitions at 1/6 .. 7/6 s; any window (t - 1, t] holds at most 6 of them
  assert.equal(r.wcag231, 'pass');
  assert.equal(r.general.maxFlashesPerSecond, 3);
});

/** Black frames (128 x 96, shown at 1024 x 768) with white squares lit in turn, one every `step` frames, for a second and a half. */
function inTurn(squares: [number, number, number, number][][], step: number, fps = 24, color = [255, 255, 255]): Report {
  const a = new FlashAnalyzer({ width: 128, height: 96, format: 'rgb', displayWidth: 1024, displayHeight: 768, fps });
  for (let i = 0; i < fps * 1.5; i++) {
    const data = new Uint8Array(128 * 96 * 3);
    if (i % step >= step / 2) {
      for (const [x, y, w, h] of squares[Math.floor(i / step) % squares.length]) {
        for (let r = y; r < y + h; r++) for (let c = x; c < x + w; c++) data.set(color, (r * 128 + c) * 3);
      }
    }
    a.push(data);
  }
  return a.finish();
}

test('flashes that change place inside one field warn, but do not decide the WCAG result', () => {
  // Two halves of one 10 degree field (20 x 32 pixels, 160 x 256 CSS px each) flash in turn, 4 flashes a second in the
  // field and 2 in each half; each half alone is 40,960 CSS px, over the limit of 21,824.
  const halves: [number, number, number, number][][] = [[[40, 32, 20, 32]], [[60, 32, 20, 32]]];
  const r = inTurn(halves, 6);
  assert.equal(r.wcag231, 'pass');
  assert.equal(r.verdict, 'warn');
  assert.equal(r.general.maxFlashesPerSecond, 2);
  const w = r.reasons.find((x) => x.code === 'general-spatial-flash');
  assert.ok(w && w.level === 'warn', r.reasons.map((x) => x.code).join(', '));
  assert.equal(w.peakFlashesPerSecond, 4);
  assert.equal(w.peakArea, 40960);
  assert.match(w.message, /WCAG 2\.3\.1 does not say/);
  assert.ok(w.start !== undefined && w.end !== undefined);
  const win = r.worstWindows.find((x) => x.level === 'warn' && x.peakFlashesPerSecond === 4);
  assert.ok(win, JSON.stringify(r.worstWindows));
  assert.equal(win.code, 'general-spatial-flash');
  assert.equal(win.peakArea, 40960);
  assert.ok(win.region.x <= 320 && win.region.x + win.region.width >= 640, JSON.stringify(win.region));
  const red = inTurn(halves, 6, 24, [255, 0, 0]);
  assert.equal(red.wcag231, 'pass');
  assert.ok(red.reasons.some((x) => x.code === 'red-spatial-flash' && x.peakFlashesPerSecond === 4));
  assert.equal(red.red.maxFlashesPerSecond, 2);
  // 3 flashes a second in the field are not over the limit
  const three = inTurn(halves, 8);
  assert.equal(three.wcag231, 'pass');
  assert.ok(!three.reasons.some((x) => x.code === 'general-spatial-flash'));
  // each square under the limit (16 x 16 pixels, 16,384 CSS px): every single flash is small enough
  assert.ok(!inTurn([[[40, 32, 16, 16]], [[60, 32, 16, 16]]], 6).reasons.some((x) => x.code === 'general-spatial-flash'));
  // corners of the screen: 2 flashes a second in any one field
  assert.ok(!inTurn([[[0, 0, 20, 32]], [[108, 64, 20, 32]]], 6).reasons.some((x) => x.code === 'general-spatial-flash'));
});

test('an adjacent counterphase handover is not noticed by the signed whole field count', () => {
  // The signed count keeps ordinary motion quiet, at the cost of cancelling these equal simultaneous opposite areas.
  const a = new FlashAnalyzer({ width: 128, height: 96, format: 'rgb', displayWidth: 1024, displayHeight: 768, fps: 24 });
  for (let i = 0; i < 36; i++) {
    const data = new Uint8Array(128 * 96 * 3);
    const x = Math.floor(i / 6) % 2 ? 60 : 40;
    for (let y = 32; y < 64; y++) for (let xx = x; xx < x + 20; xx++) data.fill(255, (y * 128 + xx) * 3, (y * 128 + xx) * 3 + 3);
    a.push(data);
  }
  const r = a.finish();
  assert.equal(r.wcag231, 'pass');
  assert.ok(!r.reasons.some((x) => x.code === 'general-spatial-flash'));
});

test('something bright that moves without flashing is not a flash of the field', () => {
  const a = new FlashAnalyzer({ width: 128, height: 96, format: 'rgb', displayWidth: 1024, displayHeight: 768, fps: 24 });
  for (let i = 0; i < 36; i++) {
    const data = new Uint8Array(128 * 96 * 3);
    for (let y = 32; y < 64; y++) data.fill(255, (y * 128 + i * 3) * 3, (y * 128 + i * 3 + 20) * 3);
    a.push(data);
  }
  assert.ok(a.finish().general.maxFlashesPerSecond <= 1);
});

test('variable frame rate timestamps are used, not frame indices', () => {
  // the same 8 toggles, once squeezed into 0.8 s and once spread over 2.4 s
  const lv = [0, 255, 0, 255, 0, 255, 0, 255, 0];
  const fast = lv.map((v, i) => ({ data: new Uint8Array(64 * 64 * 3).fill(v), t: i * 0.1 }));
  const slow = lv.map((v, i) => ({ data: new Uint8Array(64 * 64 * 3).fill(v), t: i * 0.3 }));
  assert.equal(runFrames(fast).wcag231, 'fail');
  assert.equal(runFrames(slow).wcag231, 'pass');
});

test('a fall from above 0.8 counts once it goes below 0.8; changes entirely above 0.8 never count', () => {
  // 255 (L=1) to 200 (L=0.578): darker below 0.8, counts
  const r = runFrames(greys([255, 200, 255, 200, 255, 200, 255, 200, 255], 24), { fps: 24 });
  assert.equal(r.wcag231, 'fail');
  // 255 to 240 (L=0.871): darker above 0.8, never a flash
  const q = runFrames(greys([255, 240, 255, 240, 255, 240, 255, 240, 255], 24), { fps: 24 });
  assert.equal(q.wcag231, 'pass');
  assert.equal(q.general.maxFlashesPerSecond, 0);
});

test('wobbles under 0.1 inside a slow ramp do not add transitions', () => {
  const lv: number[] = [];
  for (let i = 0; i < 60; i++) lv.push(Math.round(40 + i * 3 + (i % 2 ? 4 : 0)));
  const r = runFrames(greys(lv, 30), { fps: 30 });
  assert.equal(r.general.maxFlashesPerSecond, 0.5);
});

test('area rules: understanding reading and frame reading are selectable', () => {
  const over = clip('borderline-area-over'); // 25,600 CSS px
  assert.equal(run(over).wcag231, 'fail');
  assert.equal(run(over, { areaRule: 'understanding' }).wcag231, 'pass');
  const half = clip('fail-half-field'); // 43,520 CSS px inside a 1024 x 768 frame
  assert.equal(run(half, { areaRule: 'frame' }).wcag231, 'pass');
  const r = run(half);
  assert.equal(r.settings.areaLimit, 21824);
  assert.equal(r.settings.window.width, 344);
  assert.equal(r.settings.window.height, 256);
});

test('display size scales the area: a passing small flash fails when shown four times larger', () => {
  const small = clip('pass-small-4hz');
  assert.equal(run(small).wcag231, 'pass');
  assert.equal(run(small, { displayWidth: 2048, displayHeight: 1536 }).wcag231, 'fail');
});

test('black floor: without it, dark chroma noise reads as red flashing', () => {
  const noise = clip('pass-dark-chroma-noise');
  assert.equal(run(noise).wcag231, 'pass');
  assert.equal(run(noise, { redBlackFloor: 0 }).wcag231, 'fail');
});

test('luminance only input skips red and says so', () => {
  const spec = clip('fail-full-4hz');
  const a = new FlashAnalyzer({ width: spec.width, height: spec.height, format: 'luminance', displayWidth: 1024, displayHeight: 768 });
  for (const fr of generateClip(spec)) {
    const l = new Float32Array(spec.width * spec.height);
    for (let i = 0; i < l.length; i++) l[i] = fr.data[i * 3] / 255;
    a.push(l, fr.t);
  }
  const r = a.finish();
  assert.equal(r.wcag231, 'fail');
  assert.ok(r.media.notes.some((n) => n.includes('red flashes were not checked')));
});

test('worst window locates the flashing square', () => {
  const r = run(clip('borderline-area-over')); // square at 400,300 size 160
  const w = r.worstWindows[0];
  assert.equal(w.kind, 'general');
  assert.equal(w.level, 'fail');
  assert.ok(w.region.x <= 400 && w.region.x + w.region.width >= 560, JSON.stringify(w.region));
  assert.ok(w.region.y <= 300 && w.region.y + w.region.height >= 460, JSON.stringify(w.region));
  assert.ok(w.start >= 0 && w.end <= 3);
});

test('report has schema, disclaimer, per second counts and a timeline', () => {
  const r = run(clip('fail-full-4hz'));
  assert.equal(r.schema, 'stillfield/report@1');
  assert.match(r.disclaimer, /not medical advice/);
  assert.equal(r.perSecond.length, 3);
  assert.equal(r.perSecond[1].general, 4);
  assert.equal(r.timeline!.t.length, 72);
  assert.ok(r.general.failSeconds > 1.5);
});

test('reduced flash filter: a failing clip passes after filtering, a calm clip is untouched', () => {
  for (const name of ['fail-full-4hz', 'fail-red-4hz', 'fail-smooth-4hz', 'borderline-area-over']) {
    const spec = clip(name);
    const f = new ReducedFlashFilter({ width: spec.width, height: spec.height, displayWidth: 1024, displayHeight: 768 });
    const a = new FlashAnalyzer({ width: spec.width, height: spec.height, format: 'rgb', displayWidth: 1024, displayHeight: 768 });
    for (const fr of generateClip(spec)) a.push(f.process(fr.data, fr.t), fr.t);
    const r = a.finish();
    assert.equal(r.wcag231, 'pass', `${name} after filtering: ${r.reasons.map((x) => x.message).join(' | ')}`);
  }
  const calm = clip('pass-single-cut');
  const f = new ReducedFlashFilter({ width: calm.width, height: calm.height, displayWidth: 1024, displayHeight: 768 });
  let changed = 0;
  for (const fr of generateClip(calm)) {
    const out = f.process(fr.data, fr.t);
    for (let i = 0; i < out.length; i++) if (out[i] !== fr.data[i]) changed++;
  }
  assert.equal(changed, 0);
});

// ---------------------------------------------------------------- regressions

function square(size: number, levels: number[], fps: number): { data: Uint8Array; t: number }[] {
  return levels.map((v, i) => ({ data: new Uint8Array(size * size * 3).fill(v), t: i / fps }));
}

const strobe = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? 255 : 0));

test('a frame smaller than the area limit that flashes fast warns that it cannot fail at this size', () => {
  // 128 x 128 = 16,384 CSS px at its own size, full frame black and white at 10 Hz (20 fps, every frame toggles)
  const r = runFrames(square(128, strobe(60), 20), { width: 128, height: 128, displayWidth: 128, displayHeight: 128, fps: 20 });
  assert.equal(r.wcag231, 'pass');
  assert.equal(r.verdict, 'warn');
  const w = r.reasons.find((x) => x.code === 'small-frame');
  assert.ok(w && w.level === 'warn', r.reasons.map((x) => x.code).join(', '));
  assert.match(w!.message, /--display/);
  // the same frame shown at 1024 x 768 fails
  assert.equal(runFrames(square(128, strobe(60), 20), { width: 128, height: 128, fps: 20 }).wcag231, 'fail');
  // a small frame that does not flash fast gets no such warning
  const calm = runFrames(square(128, strobe(60).map((v, i) => (Math.floor(i / 10) % 2 ? 255 : 0)), 20), {
    width: 128, height: 128, displayWidth: 128, displayHeight: 128, fps: 20,
  });
  assert.ok(!calm.reasons.some((x) => x.code === 'small-frame'));
});

test('a tiny blinking detail in a small frame does not trigger the small frame warning', () => {
  // 128 x 128 grey frame with a 4 x 4 px dot blinking at 10 Hz: even shown at 768 x 768 it covers about 576 CSS px
  const size = 128;
  const frames = strobe(60).map((v, i) => {
    const d = new Uint8Array(size * size * 3).fill(128);
    for (let y = 60; y < 64; y++) for (let x = 60; x < 64; x++) d.fill(v, (y * size + x) * 3, (y * size + x) * 3 + 3);
    return { data: d, t: i / 20 };
  });
  const r = runFrames(frames, { width: size, height: size, displayWidth: size, displayHeight: size, fps: 20 });
  assert.equal(r.wcag231, 'pass');
  assert.ok(!r.reasons.some((x) => x.code === 'small-frame'), r.reasons.map((x) => x.message).join(' | '));
  assert.equal(r.verdict, 'pass');
});

test('low frame rate warns only for sampled frames; native frames are noted', () => {
  const still = square(64, new Array(30).fill(128), 10);
  const sampled = runFrames(still, { fps: 10 });
  assert.equal(sampled.verdict, 'warn');
  assert.equal(sampled.reasons.find((x) => x.code === 'low-frame-rate')!.level, 'warn');
  const native = runFrames(still, { fps: 10, sampled: false });
  assert.equal(native.verdict, 'pass');
  assert.equal(native.reasons.find((x) => x.code === 'low-frame-rate')!.level, 'info');
});

test('no frames is not a pass', () => {
  const r = new FlashAnalyzer({ width: 8, height: 8, format: 'rgb' }).finish();
  assert.equal(r.verdict, 'warn');
  assert.equal(r.complete, false);
  assert.ok(r.reasons.some((x) => x.code === 'no-frames'));
});

test('a coverage reason from the source makes the report incomplete and at least a warning', () => {
  const pass = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 1024, displayHeight: 768, sampled: false });
  for (const f of square(64, new Array(60).fill(128), 30)) pass.push(f.data, f.t);
  assert.equal(pass.finish().complete, true);
  const a = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 1024, displayHeight: 768, sampled: false });
  for (const f of square(64, new Array(60).fill(128), 30)) a.push(f.data, f.t);
  a.addReason({ code: 'incomplete', level: 'warn', message: 'Decoding stopped at 2.00 s of 10.00 s.' });
  const r = a.finish();
  assert.equal(r.verdict, 'warn');
  assert.equal(r.wcag231, 'pass');
  assert.equal(r.complete, false);
  // a failure found in the part that was read stays a failure
  const b = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 1024, displayHeight: 768 });
  for (const f of square(64, strobe(48), 24)) b.push(f.data, f.t);
  b.addReason({ code: 'incomplete', level: 'warn', message: 'x' });
  assert.equal(b.finish().verdict, 'fail');
});

test('a coverage warning stops a native rate note claiming every frame was screened', () => {
  const a = new FlashAnalyzer({ width: 64, height: 64, format: 'rgb', displayWidth: 1024, displayHeight: 768, fps: 10, sampled: false });
  for (const f of greys(new Array(30).fill(128), 10)) a.push(f.data, f.t);
  a.addReason({ code: 'incomplete', level: 'warn', message: 'Only the first 2 s of 30 s were screened.' });
  const r = a.finish();
  assert.equal(r.complete, false);
  assert.ok(r.reasons.some((x) => x.code === 'incomplete'));
  assert.ok(!r.reasons.some((x) => x.message.includes('every frame was screened')));
});

test('an earlier red shade cannot mask later red flashes at nearly constant luminance', () => {
  const initial = [255, 0, 120];
  const orange = [220, 110, 0];
  const purple = [225, 0, 255];
  const a = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', displayWidth: 200, displayHeight: 200, fps: 24 });
  a.push([127, 127, 127], 0);
  a.push(initial, 0.1);
  for (let i = 0; i < 9; i++) a.push(i % 2 ? orange : purple, 2 + i / 24);
  const r = a.finish();
  assert.equal(r.general.maxFlashesPerSecond, 0);
  assert.equal(r.red.maxFlashesPerSecond, 4);
  assert.equal(r.wcag231, 'fail');
});

function alternatingColours(a: number[], b: number[], hold = 1): Report {
  const analyzer = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', displayWidth: 200, displayHeight: 200, fps: 24 });
  for (let i = 0; i < 48; i++) analyzer.push(Math.floor(i / hold) % 2 ? b : a, i / 24);
  return analyzer.finish();
}

test('red flash near misses below the chromaticity and saturation limits stay safe', () => {
  // These saturated red and non red states are 0.194 apart in u'v', under the strict more than 0.2 rule. Their
  // luminance difference is 0.006, so the general flash rule is quiet too.
  const underUv = alternatingColours([255, 0, 120], [225, 0, 255]);
  assert.equal(underUv.general.maxFlashesPerSecond, 0);
  assert.equal(underUv.red.maxFlashesPerSecond, 0);
  assert.equal(underUv.wcag231, 'pass');

  // These states are 0.203 apart, but neither is saturated red: the first has R/(R+G+B) = 0.797, just under 0.8.
  // Their luminance difference is 0.081, also under the general flash threshold.
  const underSaturation = alternatingColours([255, 100, 100], [225, 0, 255]);
  assert.equal(underSaturation.general.maxFlashesPerSecond, 0);
  assert.equal(underSaturation.red.maxFlashesPerSecond, 0);
  assert.equal(underSaturation.wcag231, 'pass');

  // The same red as above against grey is 0.205 apart, just over the chromaticity limit, and still nearly constant
  // in luminance. It must not be lost with the near misses.
  const overUv = alternatingColours([255, 0, 120], [127, 127, 127]);
  assert.equal(overUv.general.maxFlashesPerSecond, 0);
  assert.ok(overUv.red.maxFlashesPerSecond > 3);
  assert.equal(overUv.wcag231, 'fail');
});

test('exactly three opposing red flashes a second stays at the limit', () => {
  // A change every four frames at 24 fps makes six opposing transitions, three flashes, in one second.
  const r = alternatingColours([255, 0, 120], [127, 127, 127], 4);
  assert.equal(r.general.maxFlashesPerSecond, 0);
  assert.equal(r.red.maxFlashesPerSecond, 3);
  assert.equal(r.wcag231, 'pass');
  assert.ok(r.reasons.some((x) => x.code === 'red-at-limit' && x.level === 'warn'));
});

test('a short step between two reds or two other colours does not hide the change around it', () => {
  // Each step is under 0.2 in u'v', so only a colour seen earlier in the same second is far enough away.
  const RED = [255, 0, 0];
  const GREY = [127, 127, 127];
  const LIGHT = [255, 100, 100]; // just under the saturated red ratio
  const PALE = [255, 89, 89]; // just over it
  const cycles: [number, number[][], number][] = [
    [24, [RED, LIGHT, PALE, GREY, PALE, LIGHT], 4],
    [24, [RED, LIGHT, PALE, GREY, GREY, RED], 4],
    [24, [GREY, PALE, LIGHT, RED, RED, GREY], 4],
    [32, [GREY, [255, 150, 150], PALE, LIGHT, RED, LIGHT, PALE, [255, 150, 150]], 4],
  ];
  for (const [fps, cycle, flashes] of cycles) {
    const a = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', displayWidth: 200, displayHeight: 200, fps });
    for (let i = 0; i < fps * 2; i++) a.push(cycle[i % cycle.length], i / fps);
    const r = a.finish();
    assert.equal(r.red.maxFlashesPerSecond, flashes, JSON.stringify(cycle));
    assert.equal(r.wcag231, 'fail');
  }
});

/** Counts red transitions of one pixel with every state kept, straight from SPEC.md section 5 step 3. */
function slowRedCount(frames: number[][], fps: number): number {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const times: number[] = [];
  let reds: number[][] = [];
  let others: number[][] = [];
  let side = 0;
  let most = 0;
  frames.forEach((c, i) => {
    const t = i / fps;
    while (times.length && times[0] <= t - 1 + 1e-6) times.shift();
    if (!times.length) side = 0;
    const [r, g, b] = c.map(lin);
    const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
    const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
    const Z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
    const d = X + 15 * Y + 3 * Z;
    const uv = [(4 * X) / d, (9 * Y) / d];
    const red = r / (r + g + b) >= 0.8;
    const now = red ? 1 : 2;
    const far = (red ? others : reds).some((p) => Math.hypot(p[0] - uv[0], p[1] - uv[1]) > 0.2);
    if (far && side !== now) {
      side = now;
      reds = [];
      others = [];
      times.push(t);
      most = Math.max(most, times.length);
    }
    (red ? reds : others).push(uv);
  });
  return most;
}

test('the red tracker counts what a tracker that keeps every state counts', () => {
  let seed = 7;
  const next = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const palette = [
    [255, 0, 0], [255, 100, 100], [255, 89, 89], [255, 150, 150], [127, 127, 127], [255, 0, 120], [225, 0, 255],
    [220, 110, 0], [200, 30, 40], [255, 255, 255], [90, 0, 0], [0, 80, 200],
  ];
  const wrong: string[] = [];
  for (let n = 0; n < 600; n++) {
    const fps = [24, 30, 60][next(3)];
    const colour = () => (n % 2 ? palette[next(palette.length)] : [40 + next(216), next(256), next(256)]);
    const cycle = Array.from({ length: 2 + next(7) }, colour);
    const frames = Array.from({ length: fps * 2 }, (_, i) => cycle[i % cycle.length]);
    const a = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', displayWidth: 4, displayHeight: 4, fps, areaRule: 'frame' });
    frames.forEach((c, i) => a.push(c, i / fps));
    const got = a.finish().red.maxFlashesPerSecond;
    // The history of a cell is limited, so high rates are reported as minimums.
    const want = slowRedCount(frames, fps) / 2;
    if (want <= 5 ? got !== want : got < 4) wrong.push(`${fps} fps, ${JSON.stringify(cycle)}: ${got}, not ${want}`);
  }
  assert.deepEqual(wrong, []);
});

test('two flashing strips fit in one field starting halfway between block rows', () => {
  const width = 172, height = 260;
  const on = new Uint8Array(width * height * 3);
  for (const y of [2, 194]) on.fill(255, y * width * 3, (y + 64) * width * 3);
  const off = new Uint8Array(on.length);
  const a = new FlashAnalyzer({ width, height, format: 'rgb', fps: 24 });
  for (let i = 0; i < 24; i++) a.push(Math.floor(i / 3) % 2 ? on : off);
  // Directly count the lit pixels at every possible vertical field position.
  let best = 0;
  for (let top = 0; top + 256 <= height; top++) {
    let area = 0;
    for (let p = top * width; p < (top + 256) * width; p++) if (on[3 * p]) area++;
    best = Math.max(best, area);
  }
  const r = a.finish();
  assert.equal(best, 22016);
  assert.equal(r.general.maxAreaOverRate, best);
  assert.equal(r.wcag231, 'fail');
  assert.equal(r.worstWindows[0].region.y, 2);
});

test('a long hold before the fourth transition is not sustained flashing', () => {
  const a = new FlashAnalyzer({ width: 1, height: 1, format: 'luminance', areaRule: 'frame', sampled: false });
  a.push([0], 0);
  for (let i = 0; i < 5; i++) {
    // Four transitions fit only near the end of the hold and briefly at the next burst.
    const start = 1.1 * i;
    a.push([1], start + 0.01);
    a.push([0], start + 0.02);
    a.push([1], start + 0.03);
    a.push([0], start + 0.9);
  }
  assert.equal(a.finish().reasons.some((r) => r.code === 'extended-flashing'), false);
});

test('a qualifying rate can reach four seconds between frames', () => {
  const a = new FlashAnalyzer({ width: 1, height: 1, format: 'luminance', areaRule: 'frame', sampled: false });
  for (let i = 0; i <= 19; i++) a.push([i % 2], i / 4);
  // The fourth transition at 1 s starts the run. The transition at 4 s
  // expires at 5 s, before the next frame arrives.
  a.push([1], 5.5);
  assert.ok(a.finish().reasons.some((r) => r.code === 'extended-flashing' && r.end === 5));
});

test('the hold of the last frame counts toward sustained flashing', () => {
  for (const fps of [24, 25, 30, 50, 60]) {
    const a = new FlashAnalyzer({ width: 1, height: 1, format: 'luminance', areaRule: 'frame', fps });
    // Two flashes a second. The fourth transition comes at 1 s, and the clip ends four seconds later.
    for (let i = 0; i < 5 * fps; i++) a.push([Math.floor((4 * i) / fps + 1e-9) % 2], i / fps);
    assert.ok(a.finish().reasons.some((r) => r.code === 'extended-flashing'), `${fps} fps`);
  }
});

test('a luminance change of exactly 0.1 counts in both directions', () => {
  function screen(low: number, high: number) {
    const a = new FlashAnalyzer({ width: 1, height: 1, format: 'luminance', areaRule: 'frame', fps: 10 });
    for (let i = 0; i < 8; i++) a.push([i % 2 ? high : low]);
    return a.finish().wcag231;
  }
  assert.equal(screen(0.4, 0.499999), 'pass');
  assert.equal(screen(0.8, 0.9), 'pass');
  assert.equal(screen(0.4, 0.5), 'fail');
  assert.equal(screen(0.7, 0.6), 'fail');
});

test('fast flashing at exactly 80 percent of the area limit warns', () => {
  const screen = (width: number) => {
    const a = new FlashAnalyzer({ width: 100, height: 100, format: 'rgb', areaRule: 'frame', fps: 24 });
    const on = new Uint8Array(100 * 100 * 3);
    for (let y = 0; y < 100; y++) on.fill(255, 300 * y, 300 * y + width * 3);
    const off = new Uint8Array(on.length);
    for (let i = 0; i < 8; i++) a.push(i % 2 ? on : off);
    return a.finish();
  };
  assert.equal(screen(18).verdict, 'pass');
  const report = screen(20);
  assert.equal(report.general.maxAreaRatio, 0.8);
  assert.equal(report.verdict, 'warn');
  assert.ok(report.reasons.some((r) => r.code === 'general-near-area'));
});

test('exactly 80 percent also warns at an odd frame size', () => {
  // The area is a sum of cells that are not a whole number of pixels here.
  const a = new FlashAnalyzer({ width: 101, height: 89, format: 'rgb', areaRule: 'frame', fps: 24 });
  const on = new Uint8Array(101 * 89 * 3);
  on.fill(255, 0, 101 * 17 * 3);
  const off = new Uint8Array(on.length);
  for (let i = 0; i < 8; i++) a.push(i % 2 ? on : off);
  const report = a.finish();
  assert.equal(report.general.maxAreaRatio, 0.8);
  assert.equal(report.verdict, 'warn');
});

test('failure duration starts at the seventh transition and ends when the first expires', () => {
  const a = new FlashAnalyzer({ width: 1, height: 1, format: 'luminance', areaRule: 'frame', sampled: false });
  for (let i = 0; i <= 6; i++) a.push([i % 2], i / 10);
  a.push([1], 0.9);
  // The first transition at 0.1 s expires at 1.1 s during the final hold.
  assert.equal(a.finish(2).general.failSeconds, 0.2);
});

test('red failure time includes the last hold only while seven changes remain', () => {
  const a = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', areaRule: 'frame', sampled: false });
  for (let i = 0; i <= 9; i++) a.push(i % 2 ? [255, 0, 0] : [0, 0, 0], i / 10);
  // The interval starts at 0.7 s. Nine transitions fall to six at 1.3 s.
  assert.equal(a.finish(2).red.failSeconds, 0.6);
});

test('time over either rule includes separate failures and counts shared holds once', () => {
  for (const overlap of [false, true]) {
    const a = new FlashAnalyzer({ width: 1, height: 1, format: 'rgb', areaRule: 'frame', timeline: false });
    const black = [0, 0, 0], red = [255, 0, 0], white = [255, 255, 255], grey = [127, 127, 127];
    // Seven changes from 0.1 to 0.7 s qualify until 1.1 s, including the hold after the last change.
    for (let i = 0; i <= 7; i++) a.push(i % 2 ? (overlap ? red : white) : black, i / 10);
    a.push(grey, 1.5); // Let the change away from red expire before the next burst reaches seven.
    // Red and grey have nearly equal luminance. Only red fails from 2.7 to 3.1 s.
    for (let i = 0; i <= 7; i++) a.push(i % 2 ? red : grey, 2 + i / 10);
    const report = a.finish(4);
    assert.equal(report.general.failSeconds, 0.4);
    assert.equal(report.red.failSeconds, overlap ? 0.8 : 0.4);
    assert.equal(report.failSeconds, 0.8);
  }
});

test('exactly a quarter of an odd display never exceeds the frame limit', () => {
  // One source value per cell. Exactly 17 of the 68 rows flash on a 95 by 135 CSS pixel display.
  for (const extra of [0, 1]) {
    const a = new FlashAnalyzer({
      width: 48, height: 68, displayWidth: 95, displayHeight: 135,
      areaRule: 'frame', format: 'luminance', sampled: false,
    });
    const data = new Float32Array(48 * 68);
    for (let i = 0; i < 8; i++) a.push(data.fill(i % 2, 0, data.length / 4 + extra), i / 10);
    const r = a.finish(2);
    assert.equal(r.verdict, extra ? 'fail' : 'warn');
    assert.equal(r.wcag231, extra ? 'fail' : 'pass');
    assert.equal(r.general.failSeconds, extra ? 0.4 : 0);
    assert.deepEqual(r.reasons.filter((x) => x.level !== 'info').map((x) => x.code),
      [extra ? 'general-flash' : 'general-near-area']);
  }
});


test('field mean direction is not chosen by Float32 rounding at the 22 rational boundary widths', () => {
  // From the 2026-12-31 boundary proof: the bright mean is k / 86. In Float32 that endpoint can round up,
  // so the exact next high once read as lower and chose the first direction backwards. Check every width the
  // hunter tried, first dark and first bright.
  const width = 172;
  const height = 128;
  for (let k = 22; k <= 43; k++) {
    const dark = new Float32Array(width * height);
    const light = new Float32Array(width * height);
    for (let i = 0; i < light.length; i++) light[i] = i % width < 2 * k ? 1 : 0;
    for (const invert of [false, true]) {
      const a = new FlashAnalyzer({ width, height, displayWidth: 344, displayHeight: 256, format: 'luminance', sampled: false });
      for (let i = 0; i < 8; i++) a.push((i % 2 ^ Number(invert)) ? light : dark, i / 10);
      const report = a.finish(1);
      assert.equal(report.fieldMean, 'field', `k ${k}, inverted ${invert}`);
      assert.equal(report.wcag231, 'fail', `k ${k}, inverted ${invert}`);
    }
  }
});

test('sparse field mean sums refresh exactly over repeated random changes', () => {
  const width = 344;
  const height = 256;
  const a = new FlashAnalyzer({ width, height, displayWidth: width, displayHeight: height, format: 'luminance', fps: 30, timeline: false });
  const frame = new Uint8Array(width * height);
  let seed = 1;
  const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let f = 0; f < 1200; f++) {
    // Thirty small random writes in one corner keep most rows unchanged, exercising the sparse path. Decimal luminance
    // values are used so exact readdition is what periodic refreshing preserves.
    for (let j = 0; j < 30; j++) {
      const x = Math.floor(random() * 24);
      const y = Math.floor(random() * 24);
      frame[y * width + x] = Math.floor(random() * 256);
    }
    a.push(frame);
  }
  const inner = a as unknown as { lumBlocks: Float64Array; meanField: { sums: Float64Array } };
  let exact = 0;
  for (const sum of inner.lumBlocks) exact += sum;
  assert.ok(Math.abs(inner.meanField.sums[0] - exact) < 1e-9, `${inner.meanField.sums[0]} != ${exact}`);
});
