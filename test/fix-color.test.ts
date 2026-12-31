// Colour labels of --fix output: the RGB to YUV conversion must match the label players will read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { OUT, runCli } from './helpers.ts';

const TIMEOUT = 30_000;
const noShell = process.platform === 'win32' && 'needs a POSIX shell';

function ff(args: string[]): void {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8', maxBuffer: 16 << 20, timeout: TIMEOUT, killSignal: 'SIGKILL',
  });
  assert.equal(r.status, 0, r.stderr || String(r.error));
}

function probed(file: string): Record<string, string> {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,pix_fmt,color_space,color_transfer,color_primaries,color_range', '-of', 'json', file], {
    encoding: 'utf8', maxBuffer: 16 << 20, timeout: TIMEOUT, killSignal: 'SIGKILL',
  });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  return JSON.parse(r.stdout).streams[0];
}

function pattern(width: number, height: number): string {
  return `color=0x204060:s=${width}x${height}:r=12:d=1,` +
    `drawbox=x=${Math.round(width * 0.08)}:y=${Math.round(height * 0.14)}:w=${Math.round(width * 0.38)}:h=${Math.round(height * 0.55)}:c=0x3cb482:t=fill,` +
    `drawbox=x=${Math.round(width * 0.55)}:y=${Math.round(height * 0.2)}:w=${Math.round(width * 0.32)}:h=${Math.round(height * 0.48)}:c=0xc83c50:t=fill`;
}

const H264_TEST_PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, smpte240m: 7, bt2020: 9 };
const H264_TEST_TRANSFER: Record<string, number> = {
  bt709: 1, bt470bg: 5, smpte170m: 6, smpte240m: 7, 'iec61966-2-1': 13, smpte2084: 16, 'arib-std-b67': 18,
};
const H264_TEST_MATRIX: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, smpte240m: 7, bt2020nc: 9 };

function h264TestColorArgs(color: {
  matrix: string;
  primaries?: string;
  transfer?: string;
  codec?: string;
  labels?: boolean;
}, range: 'tv' | 'pc'): string[] {
  if ((color.codec !== undefined && color.codec !== 'libx264') || color.labels === false) return [];
  const matrix = H264_TEST_MATRIX[color.matrix];
  const primaries = H264_TEST_PRIMARIES[color.primaries ?? (color.matrix === 'bt709' || color.matrix === 'bt2020nc' ? 'bt709' : color.matrix)];
  const transfer = H264_TEST_TRANSFER[color.transfer ?? (color.matrix === 'bt709' || color.matrix === 'bt2020nc' ? 'bt709' : color.matrix)];
  if (matrix === undefined || primaries === undefined || transfer === undefined) return [];
  return ['-bsf:v', `h264_metadata=colour_primaries=${primaries}:transfer_characteristics=${transfer}:matrix_coefficients=${matrix}:video_full_range_flag=${range === 'pc' ? 1 : 0}`];
}

function encodeYuv(file: string, width: number, height: number, color: {
  matrix: string;
  scaleMatrix?: string;
  range?: 'tv' | 'pc';
  primaries?: string;
  transfer?: string;
  pixFmt?: string;
  codec?: string;
  codecArgs?: readonly string[];
  labels?: boolean;
}): void {
  const range = color.range ?? 'tv';
  const pixFmt = color.pixFmt ?? 'yuv420p';
  const primaries = color.primaries ?? (color.matrix === 'bt709' || color.matrix === 'bt2020nc' ? 'bt709' : color.matrix);
  const transfer = color.transfer ?? (color.matrix === 'bt709' || color.matrix === 'bt2020nc' ? 'bt709' : color.matrix);
  ff([
    '-f', 'lavfi', '-i', pattern(width, height),
    '-vf', color.labels === false ? `format=${pixFmt}` : `scale=out_color_matrix=${color.scaleMatrix ?? color.matrix}:out_range=${range},setparams=color_primaries=${primaries}:color_trc=${transfer}:colorspace=${color.matrix}:range=${range},format=${pixFmt}`,
    '-c:v', color.codec ?? 'libx264', ...(color.codecArgs ?? ['-preset', 'veryfast', '-crf', '20']),
    ...h264TestColorArgs(color, range),
    ...(color.labels === false ? [] : [
      '-colorspace', color.matrix,
      '-color_primaries', primaries,
      '-color_trc', transfer,
      '-color_range', range,
    ]),
    file,
  ]);
}

function fix(file: string): { out: string; report: any; run: { stderr: string; code: number } } {
  const out = file.replace(/\.[^.]+$/, '.reduced.mp4');
  const run = runCli([file, '--fix', '--fix-out', out, '--json'], {}, 90_000);
  assert.equal(run.code, 0, run.stderr);
  return { out, report: JSON.parse(run.stdout), run };
}

function decodeFirst(file: string, matrix: string, out: string): Buffer {
  ff(['-i', file, '-vf', `scale=in_color_matrix=${matrix}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', out]);
  return readFileSync(out);
}

function meanDifference(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

test('a fixed HD BT.709 video keeps its colours and says them', () => {
  const input = join(OUT, 'fix-color-hd709.mp4');
  encodeYuv(input, 1280, 720, { matrix: 'bt709' });
  assert.equal(probed(input).color_space, 'bt709');
  const { out, report } = fix(input);
  const stream = probed(out);
  assert.equal(stream.color_range, 'tv');
  assert.equal(stream.color_space, 'bt709');
  assert.equal(stream.color_transfer, 'bt709');
  assert.equal(stream.color_primaries, 'bt709');
  assert.ok(report.after.media.notes.some((n: string) => /BT\.709 matrix, BT\.709 primaries, BT\.709 transfer, limited range/.test(n)),
    report.after.media.notes.join(' | '));
  const source = decodeFirst(input, 'bt709', join(OUT, 'fix-color-source.rgb'));
  const reduced = decodeFirst(out, 'bt709', join(OUT, 'fix-color-reduced.rgb'));
  const mean = meanDifference(source, reduced);
  assert.ok(mean < 2.5, `mean channel difference ${mean}`);
});

const cases = [
  {
    name: 'labelled BT.601 SD', width: 640, height: 480, input: 'fix-color-sd601.mp4',
    color: { matrix: 'smpte170m' }, expect: { matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m', range: 'tv' },
  },
  {
    name: 'unlabelled HD', width: 1280, height: 720, input: 'fix-color-hd-unlabelled.mp4',
    color: { matrix: 'bt709', labels: false }, expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', range: 'tv' },
  },
  {
    name: 'unlabelled SD', width: 640, height: 360, input: 'fix-color-sd-unlabelled.mp4',
    color: { matrix: 'smpte170m', labels: false }, expect: { matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m', range: 'tv' },
  },
  {
    name: 'full range BT.709', width: 640, height: 360, input: 'fix-color-full709.mp4',
    color: { matrix: 'bt709', range: 'pc' as const }, expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', range: 'pc' },
  },
  {
    name: 'SMPTE 240M matrix is not kept', width: 640, height: 360, input: 'fix-color-smpte240m.mp4',
    color: { matrix: 'smpte240m' },
    expect: { matrix: 'smpte170m', primaries: 'smpte240m', transfer: 'smpte240m', range: 'tv', note: /source matrix smpte240m is not kept/ },
  },
  {
    name: '10 bit BT.709', width: 640, height: 360, input: 'fix-color-10bit.mkv',
    color: { matrix: 'bt709', pixFmt: 'yuv420p10le', codec: 'ffv1', codecArgs: [] },
    expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', range: 'tv' },
  },
  {
    name: 'BT.2020 SDR becomes labelled sRGB output', width: 640, height: 360, input: 'fix-color-bt2020.mp4',
    color: { matrix: 'bt2020nc', scaleMatrix: 'bt2020', primaries: 'bt2020', transfer: 'bt709' },
    expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'iec61966-2-1', range: 'tv', note: /does not keep the wider primaries/ },
  },
  {
    name: 'PQ becomes labelled SDR output', width: 640, height: 360, input: 'fix-color-pq.mp4',
    color: { matrix: 'bt2020nc', scaleMatrix: 'bt2020', primaries: 'bt2020', transfer: 'smpte2084' },
    expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'iec61966-2-1', range: 'tv', note: /output is SDR/ },
  },
  {
    name: 'HLG becomes labelled SDR output', width: 640, height: 360, input: 'fix-color-hlg.mp4',
    color: { matrix: 'bt2020nc', scaleMatrix: 'bt2020', primaries: 'bt2020', transfer: 'arib-std-b67' },
    expect: { matrix: 'bt709', primaries: 'bt709', transfer: 'iec61966-2-1', range: 'tv', note: /output is SDR/ },
  },
] as const;

for (const item of cases) {
  test(`a fixed video keeps or honestly labels colour: ${item.name}`, () => {
    const input = join(OUT, item.input);
    encodeYuv(input, item.width, item.height, item.color);
    const { out, report } = fix(input);
    const stream = probed(out);
    assert.equal(stream.color_space, item.expect.matrix);
    assert.equal(stream.color_primaries, item.expect.primaries);
    assert.equal(stream.color_transfer, item.expect.transfer);
    assert.equal(stream.color_range, item.expect.range);
    if ('note' in item.expect) {
      assert.ok(report.after.media.notes.some((n: string) => item.expect.note!.test(n)), report.after.media.notes.join(' | '));
    }
  });
}

test('the encoder matrix tables hold only labels the output choice can reach', () => {
  const source = readFileSync(new URL('../src/node/ffmpeg.ts', import.meta.url), 'utf8');
  const table = /const H264_MATRIX: Record<string, number> = \{([^}]+)\};/.exec(source);
  assert.ok(table, 'H264_MATRIX table not found');
  const keys = [...table[1].matchAll(/'?([A-Za-z0-9-]+)'?:\s*\d+/g)].map((m) => m[1]).sort();
  assert.deepEqual(keys, ['bt2020nc', 'bt470bg', 'bt709', 'smpte170m']);
  const passed = /const ENCODER_MATRIX = new Set\(\[([^\]]+)\]\)/.exec(source);
  assert.ok(passed, 'ENCODER_MATRIX table not found');
  assert.deepEqual([...passed[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort(), keys);
});

test('RGB input keeps full range and gets the size based YUV label', () => {
  const input = join(OUT, 'fix-color-rgb.mkv');
  ff(['-f', 'lavfi', '-i', pattern(1280, 720), '-pix_fmt', 'rgb24', '-c:v', 'ffv1', input]);
  assert.equal(probed(input).color_range, 'pc');
  const { out, report } = fix(input);
  const stream = probed(out);
  assert.equal(stream.color_range, 'pc');
  assert.equal(stream.color_space, 'bt709');
  assert.equal(stream.color_primaries, 'bt709');
  assert.equal(stream.color_transfer, 'bt709');
  assert.ok(report.after.media.notes.some((n: string) => /RGB video has no YUV matrix/.test(n)), report.after.media.notes.join(' | '));
});

test('VP9 and AV1 inputs get labelled output too', () => {
  const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: TIMEOUT, killSignal: 'SIGKILL' });
  assert.equal(encoders.status, 0, encoders.stderr);
  for (const item of [
    { codec: 'libvpx-vp9', args: ['-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8'], file: 'fix-color-vp9.webm' },
    { codec: 'libaom-av1', args: ['-crf', '38', '-cpu-used', '8', '-g', '12'], file: 'fix-color-av1.webm' },
  ]) {
    if (!encoders.stdout.includes(item.codec)) continue;
    const input = join(OUT, item.file);
    encodeYuv(input, 640, 360, { matrix: 'bt709', codec: item.codec, codecArgs: item.args });
    const before = probed(input);
    const { out } = fix(input);
    const stream = probed(out);
    assert.equal(stream.color_space, before.color_space ?? 'smpte170m');
    assert.equal(stream.color_range, 'tv');
  }
});

for (const [encoderWord, probedWord] of [['gamma22', 'bt470m'], ['gamma28', 'bt470bg']] as const) {
  test(`a fixed BT.470 video accepts ffmpeg's transfer spelling: ${encoderWord}`, () => {
    const input = join(OUT, `fix-color-${encoderWord}.mkv`);
    ff(['-f', 'lavfi', '-i', pattern(96, 64), '-c:v', 'ffv1',
      '-color_primaries', 'bt470bg', '-colorspace', 'bt470bg', '-color_trc', encoderWord, input]);
    assert.equal(probed(input).color_transfer, probedWord);
    const { out, report } = fix(input);
    const stream = probed(out);
    assert.equal(stream.color_transfer, probedWord);
    assert.equal(stream.color_primaries, 'bt470bg');
    assert.ok(report.after.media.notes.some((n: string) => /BT\.601 \(BT\.470BG\) primaries/.test(n)), report.after.media.notes.join(' | '));
  });
}

function naturalFirst(file: string, out: string): Buffer {
  ff(['-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', out]);
  return readFileSync(out);
}

test('a full range MOV or M4V written by the fallback encoder keeps its levels and says limited range', { skip: noShell }, () => {
  const input = join(OUT, 'fix-color-full-mov-input.mkv');
  ff(['-f', 'lavfi', '-i', 'color=0x181818:s=64x64:r=30:d=1',
    '-vf', 'scale=out_color_matrix=bt709:out_range=pc,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=pc,format=yuv420p',
    '-c:v', 'ffv1', '-color_range', 'pc', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', input]);
  assert.equal(probed(input).color_range, 'pc');
  const real = spawnSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).stdout.trim();
  const wrapper = join(OUT, 'ffmpeg-no-x264.sh');
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$2" = "-encoders" ]; then "${real}" "$@" | grep -v libx264; else exec "${real}" "$@"; fi\n`);
  chmodSync(wrapper, 0o755);
  for (const ext of ['mov', 'm4v']) {
    const out = join(OUT, `fix-color-full-fallback.${ext}`);
    const run = runCli([input, '--fix', '--fix-out', out, '--json'], { FFMPEG_PATH: wrapper }, 90_000);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    const stream = probed(out);
    assert.equal(stream.codec_name, 'mpeg4');
    assert.equal(stream.color_range, undefined, JSON.stringify(stream));
    const source = naturalFirst(input, join(OUT, `fix-color-full-source-${ext}.rgb`));
    const reduced = naturalFirst(out, join(OUT, `fix-color-full-reduced-${ext}.rgb`));
    assert.ok(Math.abs(reduced[0] - source[0]) < 5, `${ext}: red channel ${source[0]} became ${reduced[0]}`);
    const notes = report.after.media.notes.join(' | ');
    assert.ok(report.after.media.notes.some((n: string) => /Colour written as .*no range label/.test(n)), notes);
    assert.ok(report.after.media.notes.some((n: string) => /pixel values are limited range/.test(n)), notes);
  }
});
