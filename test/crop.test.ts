// Crop screening: the cut-out is measured as the picture a viewer sees, never the whole master.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, runCli } from './helpers.ts';
import { parseCrop, resolveCrop } from '../src/node/crop.ts';

const FPS = 24;
const FLASH = "lt(mod(n\\,6)\\,3)"; // 4 flashes a second at 24 frames a second

const ff = (args: string[]) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, String(r.stderr));
};

function flashingVideo(name: string, x: number, w = 18, y = 40, h = 60): string {
  const file = join(OUT, name);
  ff(['-f', 'lavfi', '-i', `color=black:s=256x144:r=${FPS}:d=3,drawbox=x=${x}:y=${y}:w=${w}:h=${h}:c=white:t=fill:enable='${FLASH}'`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
  return file;
}

const inside = () => flashingVideo('crop-inside.mp4', 100);
const outside = () => flashingVideo('crop-outside.mp4', 10);
const json = (file: string, args: string[]) => {
  const r = runCli([file, '--json', ...args]);
  assert.ok(r.stdout, r.stderr);
  return { report: JSON.parse(r.stdout), code: r.code, stderr: r.stderr };
};

test('crop geometry: centred aspects, exact rectangles and plain errors', () => {
  assert.deepEqual(resolveCrop(parseCrop('9:16'), 1920, 1080), {
    option: '9:16', x: 656, y: 0, width: 608, height: 1080, frameWidth: 1920, frameHeight: 1080,
  });
  assert.deepEqual(resolveCrop(parseCrop('9:16'), 256, 144), {
    option: '9:16', x: 88, y: 0, width: 81, height: 144, frameWidth: 256, frameHeight: 144,
  });
  assert.deepEqual(resolveCrop(parseCrop('81x144+88+0'), 256, 144).width, 81);
  assert.throws(() => parseCrop('0:16'), /--crop must be/);
  assert.throws(() => parseCrop('1x0+0+0'), /--crop must be/);
  assert.throws(() => resolveCrop(parseCrop('200x100+100+50'), 256, 144), /outside the shown picture/);
});

test('a flash inside a centred vertical crop fails there while the whole picture passes', () => {
  const file = inside();
  assert.equal(json(file, []).report.wcag231, 'pass');
  const cropped = json(file, ['--crop', '9:16']);
  assert.equal(cropped.report.wcag231, 'fail', cropped.stderr);
  assert.equal(cropped.code, 1);
  assert.deepEqual(cropped.report.settings.crop, {
    option: '9:16', x: 88, y: 0, width: 81, height: 144, frameWidth: 256, frameHeight: 144,
  });
  assert.deepEqual(cropped.report.settings.display, { width: 432, height: 768 });
  assert.deepEqual([cropped.report.media.width, cropped.report.media.height], [256, 144]);
  assert.ok(cropped.report.media.notes.some((n: string) => /a pass says nothing about the rest/.test(n)), cropped.report.media.notes.join(' | '));
  const exact = json(file, ['--crop', '81x144+88+0']);
  assert.equal(exact.report.wcag231, 'fail');
  assert.equal(exact.report.settings.crop.option, '81x144+88+0');
  const odd = json(file, ['--crop', '80x143+89+1']);
  assert.equal(odd.report.wcag231, 'fail', odd.stderr);
  assert.deepEqual([odd.report.settings.crop.x, odd.report.settings.crop.y, odd.report.settings.crop.width, odd.report.settings.crop.height], [89, 1, 80, 143]);
});

test('the same flash outside the crop is not screened', () => {
  const file = outside();
  assert.equal(json(file, []).report.wcag231, 'pass');
  const cropped = json(file, ['--crop', '9:16']);
  assert.equal(cropped.report.wcag231, 'pass', cropped.stderr);
  assert.equal(cropped.report.verdict, 'pass', cropped.report.reasons.map((x: { message: string }) => x.message).join(' | '));
  assert.equal(cropped.code, 0);
});

test('a large flash outside the crop still fails the whole picture but passes the crop', () => {
  const file = flashingVideo('crop-outside-large.mp4', 0, 81, 0, 144);
  assert.equal(json(file, []).report.wcag231, 'fail');
  const cropped = json(file, ['--crop', '9:16']);
  assert.equal(cropped.report.wcag231, 'pass', cropped.stderr);
  assert.equal(cropped.report.verdict, 'pass', cropped.report.reasons.map((x: { message: string }) => x.message).join(' | '));
});

test('crop geometry follows display rotation before the rectangle is chosen', () => {
  const base = flashingVideo('crop-turn-base.mp4', 0, 70, 20, 104);
  const turned = join(OUT, 'crop-turned.mp4');
  ff(['-display_rotation', '90', '-i', base, '-c', 'copy', turned]);
  const rep = json(turned, ['--crop', '72x256+72+0']).report;
  assert.deepEqual([rep.media.width, rep.media.height], [144, 256]);
  assert.equal(rep.wcag231, 'fail', rep.reasons.map((x: { message: string }) => x.message).join(' | '));
});

test('crop geometry uses pixels of the shown picture when pixels are not square', () => {
  const file = join(OUT, 'crop-sar.mp4');
  ff(['-f', 'lavfi', '-i', `color=black:s=256x144:r=${FPS}:d=3,drawbox=x=140:y=40:w=18:h=60:c=white:t=fill:enable='${FLASH}',setsar=2/1`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
  const rep = json(file, ['--crop', '256x144+256+0']).report;
  assert.deepEqual([rep.media.width, rep.media.height], [512, 144]);
  assert.equal(rep.wcag231, 'fail', rep.reasons.map((x: { message: string }) => x.message).join(' | '));
});

test('a crop that starts at an odd column keeps the colours of 10 and 12 bit video', () => {
  // Pure red against a grey of the same light: only the colour flashes. ffmpeg's crop reads the colour planes of
  // 10 and 12 bit video from half a sample when x is odd, and the red was gone.
  for (const format of ['yuv420p10le', 'yuv422p10le', 'yuv420p12le', 'yuv420p']) {
    const file = join(OUT, `crop-red-${format}.mkv`);
    ff(['-f', 'lavfi', '-i', `color=red:s=256x144:r=${FPS}:d=2,drawbox=c=0x7F7F7F:t=fill:enable='${FLASH}',scale=out_color_matrix=bt709:out_range=tv,format=${format}`,
      '-c:v', 'ffv1', '-colorspace', 'bt709', file]);
    for (const args of [[], ['--crop', '81x144+88+0'], ['--crop', '81x144+87+0']]) {
      const { report } = json(file, args);
      const failures = report.reasons.filter((x: { level: string }) => x.level === 'fail').map((x: { code: string }) => x.code);
      assert.deepEqual(failures, ['red-flash'], `${format} ${args.join(' ')}: ${failures.join(', ') || report.verdict}`);
    }
  }
});

function flashingGif(name: string, x: number): string {
  const file = join(OUT, name);
  ff(['-f', 'lavfi', '-i', `color=black:s=256x144:r=${FPS}:d=3,drawbox=x=${x}:y=40:w=18:h=60:c=white:t=fill:enable='${FLASH}'`, file]);
  return file;
}

function flashingPngs(name: string, x: number): string {
  const dir = join(OUT, name);
  mkdirSync(dir, { recursive: true });
  ff(['-f', 'lavfi', '-i', `color=black:s=256x144:r=${FPS}:d=1.5,drawbox=x=${x}:y=40:w=18:h=60:c=white:t=fill:enable='${FLASH}'`, join(dir, 'frame%02d.png')]);
  return dir;
}

test('GIF and PNG file inputs are cropped too', () => {
  for (const [input, args] of [
    [flashingGif('crop-inside.gif', 100), []],
    [flashingPngs('crop-inside-png', 100), ['--fps', String(FPS)]],
  ] as const) {
    const rep = json(input, [...args, '--crop', '9:16', '--display', '432x768']).report;
    assert.equal(rep.wcag231, 'fail', `${input}: ${rep.reasons.map((x: { message: string }) => x.message).join(' | ')}`);
  }
  const calm = json(flashingGif('crop-outside.gif', 10), ['--crop', '9:16', '--display', '432x768']).report;
  assert.equal(calm.wcag231, 'pass');
});

test('text, quiet output, JSON and SARIF all say that only the crop was screened', () => {
  const file = inside();
  const sarif = join(OUT, 'crop.sarif');
  const r = runCli([file, '--crop', '9:16', '--sarif', sarif, '--no-color']);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stdout, /crop only: the 81 x 144 rectangle at 88,0/);
  assert.match(r.stdout, /a pass says nothing about the rest/);
  assert.match(runCli([file, '--crop', '9:16', '-q']).stdout, /crop 81x144 at 88,0 only/);
  const s = JSON.parse(readFileSync(sarif, 'utf8'));
  assert.equal(s.runs[0].properties.screenedRegions[0].crop.width, 81);
  assert.match(s.runs[0].properties.screenedRegions[0].meaning, /Only this rectangle/);
  assert.match(s.runs[0].results[0].message.text, /Only the cropped part was screened/);

  const passing = join(OUT, 'crop-pass.sarif');
  const p = runCli([outside(), '--crop', '9:16', '--sarif', passing, '--json']);
  assert.equal(JSON.parse(p.stdout).wcag231, 'pass');
  const ps = JSON.parse(readFileSync(passing, 'utf8'));
  assert.equal(ps.runs[0].properties.screenedRegions[0].crop.option, '9:16');
});

test('the README says that crop is for local files', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const row = readme.split('\n').find((line) => line.includes('`--crop <part>`')) ?? '';
  assert.match(row, /Local files only/);
});

test('pages, bad rectangles and --fix are refused in plain words', () => {
  const file = inside();
  for (const crop of ['0:16', '1x0+0+0', 'nonsense']) {
    const r = runCli([file, '--crop', crop]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--crop must be an aspect like 9:16/);
  }
  const beyond = runCli([file, '--crop', '200x100+100+50']);
  assert.equal(beyond.code, 2);
  assert.match(beyond.stderr, /outside the shown picture/);
  const fixed = runCli([file, '--crop', '9:16', '--fix']);
  assert.equal(fixed.code, 2);
  assert.match(fixed.stderr, /--crop cannot be used with --fix/);
  const page = join(OUT, 'crop-page.html');
  writeFileSync(page, '<p>still</p>');
  for (const input of [page, 'https://example.com/']) {
    const r = runCli([input, '--crop', '9:16']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--crop works on video, GIF and PNG files, not pages/);
  }
  for (const input of ['https://example.com/clip.mp4', 'file:///tmp/clip.mp4']) {
    const media = runCli([input, '--crop', '9:16']);
    assert.equal(media.code, 2);
    assert.match(media.stderr, /not media addresses/);
    assert.doesNotMatch(media.stderr, /not pages/);
  }
});
