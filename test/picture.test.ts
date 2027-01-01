// The picture that is screened is the one a screen shows: HDR and wide gamut colours, transparency, pixel shape, the
// right video track. Each clip has a plain twin that is known to fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { OUT, runCli } from './helpers.ts';
import { decodeVideo, probe, vpxDecoder } from '../src/node/ffmpeg.ts';
import { HDR_WHITE_NITS, srgbConverter } from '../src/node/pixels.ts';

type Triple = [number, number, number];
const FPS = 24;
const FLASH = "lt(mod(n\\,6)\\,3)"; // 4 flashes a second at 24 frames a second

const ff = (args: string[], input?: Buffer) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, String(r.stderr));
};
/** Screened at 320 x 240, over three times the area limit, to keep the tests quick. */
const SMALL = ['--display', '320x240'];
const report = (file: string, args = SMALL) => {
  const r = runCli([file, '--json', ...args]);
  assert.ok(r.stdout, r.stderr);
  return JSON.parse(r.stdout);
};
/** Two seconds of two colours in turn (signal values 0 to 1), 10 bit and lossless, with the colour tags given. */
function twoColours(name: string, a: Triple, b: Triple, tags: { matrix: string; primaries: string; transfer: string }, { w, h, pixFmt } = { w: 64, h: 48, pixFmt: 'yuv444p10le' }): string {
  const file = join(OUT, name);
  const frame = (c: Triple) => {
    const f = Buffer.alloc(w * h * 6);
    for (let i = 0; i < w * h * 3; i++) f.writeUInt16LE(Math.round(c[i % 3] * 65535), i * 2);
    return f;
  };
  const [fa, fb] = [frame(a), frame(b)];
  ff(['-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-s', `${w}x${h}`, '-r', String(FPS), '-i', 'pipe:0',
    // ffmpeg before version 8 knows this matrix as bt2020 in `scale`, and as bt2020nc everywhere else.
    '-vf', `scale=out_color_matrix=${tags.matrix.replace('bt2020nc', 'bt2020')}:out_range=tv,format=${pixFmt},setparams=range=tv:colorspace=${tags.matrix}:color_primaries=${tags.primaries}:color_trc=${tags.transfer}`,
    '-c:v', 'ffv1', '-colorspace', tags.matrix, '-color_primaries', tags.primaries, '-color_trc', tags.transfer, file],
  Buffer.concat(Array.from({ length: 2 * FPS }, (_, i) => (i % 6 < 3 ? fa : fb))));
  return file;
}

const pq = (nits: number) => {
  const y = Math.pow(nits / 10000, 0.1593017578125);
  return Math.pow((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y), 78.84375);
};
/** Light in cd/m2 to HLG on a 1000 cd/m2 display (BT.2100). The weights are those of BT.2020 unless given. */
const hlg = (c: Triple, [wr, wg, wb]: Triple = [0.2627, 0.678, 0.0593]): Triple => {
  const scene = Math.pow((wr * c[0] + wg * c[1] + wb * c[2]) / 1000, 1 / 1.2);
  return c.map((v) => {
    const e = v / 1000 / Math.pow(scene, 0.2);
    return e <= 1 / 12 ? Math.sqrt(3 * e) : 0.17883277 * Math.log(12 * e - 0.28466892) + 0.55991073;
  }) as Triple;
};
const GREY: Triple = [20, 20, 20];
/** The red of sRGB (255, 0, 0) at HDR reference white, in BT.2020 light. */
const RED: Triple = [0.6274 * HDR_WHITE_NITS, 0.0691 * HDR_WHITE_NITS, 0.0164 * HDR_WHITE_NITS];
const HDR = { matrix: 'bt2020nc', primaries: 'bt2020' };
/** The pink of sRGB (225, 59, 125), in Display P3 light. Its red share is 0.75, under the 0.8 of a saturated red. */
const P3_PINK: Triple = [0.63 * HDR_WHITE_NITS, 0.068 * HDR_WHITE_NITS, 0.202 * HDR_WHITE_NITS];

test('HDR signals become the sRGB colour they stand for', () => {
  const at = (transfer: string, primaries: string, c: Triple) =>
    [...srgbConverter(transfer, primaries)!(Uint16Array.from(c, (v) => Math.round(v * 65535)), 3).rgb];
  const near = (got: number[], want: number[]) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 3, `${got} is not near ${want}`));
  near(at('smpte2084', 'bt2020', [0.5807, 0.5807, 0.5807]), [255, 255, 255]); // 203 cd/m2, BT.2408
  near(at('arib-std-b67', 'bt2020', [0.75, 0.75, 0.75]), [255, 255, 255]); // the same white in HLG
  near(at('smpte2084', 'bt2020', RED.map(pq) as Triple), [255, 0, 0]);
  near(at('arib-std-b67', 'bt2020', hlg(RED)), [255, 0, 0]);
  near(at('smpte2084', 'bt2020', [1, 1, 1]), [255, 255, 255]);
  near(at('smpte2084', 'bt2020', [0, 0, 0]), [0, 0, 0]);
  near(at('iec61966-2-1', 'smpte432', [0.9175, 0.2003, 0.1386]), [255, 0, 0]); // sRGB red written in Display P3
  near(at('smpte2084', 'smpte432', P3_PINK.map(pq) as Triple), [225, 59, 125]);
  near(at('arib-std-b67', 'smpte432', hlg(P3_PINK, [0.229, 0.6917, 0.0793])), [225, 59, 125]);
  assert.equal(srgbConverter('bt709', 'bt709'), null);
  assert.equal(srgbConverter('', ''), null);
});

test('a saturated red flash in an HDR or wide gamut video fails like the same flash in sRGB', () => {
  const srgb = (l: number) => 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  for (const file of [
    twoColours('red-pq.mkv', GREY.map(pq) as Triple, RED.map(pq) as Triple, { ...HDR, transfer: 'smpte2084' }),
    twoColours('red-hlg.mkv', hlg(GREY), hlg(RED), { ...HDR, transfer: 'arib-std-b67' }),
    twoColours('red-bt2020.mkv', [0.4, 0.4, 0.4], RED.map((v) => srgb(v / HDR_WHITE_NITS)) as Triple, { ...HDR, transfer: 'bt2020-10' }),
  ]) {
    const rep = report(file);
    assert.equal(rep.red.maxFlashesPerSecond, 4, file);
    assert.equal(rep.wcag231, 'fail', file);
  }
});

test('a red flash in 4:2:0 HDR video fails when the picture keeps its height', () => {
  // The way phones and cameras store HDR. ffmpeg 8.0 reads its colour planes wrong here when the scale filter uses area.
  const grey = pq(0.2126 * HDR_WHITE_NITS); // the light of the red, so that only the colour flashes
  const file = twoColours('red-pq-420.mkv', [grey, grey, grey], RED.map(pq) as Triple, { ...HDR, transfer: 'smpte2084' }, { w: 320, h: 240, pixFmt: 'yuv420p10le' });
  for (const args of [SMALL, ['--display', 'native'], ['--display', '160x240', '--area', 'frame'], ['--display', '320x240', '--crop', '320x240+0+0']]) {
    const rep = report(file, args);
    assert.equal(rep.red.maxFlashesPerSecond, 4, args.join(' '));
    assert.equal(rep.wcag231, 'fail', args.join(' '));
  }
});

test('a reduced copy of 4:2:0 HDR video keeps its colours', async () => {
  const file = twoColours('green-pq-420.mkv', [pq(40), pq(120), pq(20)], [pq(20), pq(20), pq(20)], { ...HDR, transfer: 'smpte2084' }, { w: 320, h: 240, pixFmt: 'yuv420p10le' });
  const out = join(OUT, 'green-pq-420-fixed.mp4');
  const r = runCli([file, '--fix', '--fix-out', out, '--json', ...SMALL]);
  assert.ok(r.stdout, r.stderr);
  const first = async (f: string) => {
    for await (const frame of decodeVideo(f, 320, 240, { info: probe(f) })) return [...frame.data.slice(0, 3)];
  };
  // The picture at 4:4:4 is read right by every ffmpeg.
  const truth = twoColours('green-pq-444.mkv', [pq(40), pq(120), pq(20)], [pq(20), pq(20), pq(20)], { ...HDR, transfer: 'smpte2084' });
  const [got, want] = [await first(out), await first(truth)];
  got!.forEach((v, i) => assert.ok(Math.abs(v - want![i]) <= 4, `the copy shows ${got}, the source ${want}`));
});

test('a pink flash in a Display P3 HDR video is not read as saturated red', () => {
  const grey = pq(0.2073 * HDR_WHITE_NITS); // the light of the pink
  const rep = report(twoColours('pink-p3-pq.mkv', [grey, grey, grey], P3_PINK.map(pq) as Triple, { matrix: 'bt709', primaries: 'smpte432', transfer: 'smpte2084' }));
  assert.equal(rep.red.maxFlashesPerSecond, 0);
  assert.equal(rep.wcag231, 'pass');
});

test('a flash between two HDR greys is measured in light, not in signal steps', () => {
  // relative luminance 0.35 and 0.60 of white; read as sRGB the signal steps are only 0.05 apart
  const rep = report(twoColours('grey-pq.mkv', [pq(71), pq(71), pq(71)], [pq(122), pq(122), pq(122)], { ...HDR, transfer: 'smpte2084' }));
  assert.equal(rep.wcag231, 'fail');
  assert.equal(rep.general.maxFlashesPerSecond, 4);
});

test('a flash in the bright light of an HDR video gives a warning by the BT.1702 rule', () => {
  const clip = (name: string, a: number, b: number) =>
    report(twoColours(name, [pq(a), pq(a), pq(a)], [pq(b), pq(b), pq(b)], { ...HDR, transfer: 'smpte2084' }));
  const rep = clip('highlight-pq.mkv', 250, 1000);
  assert.equal(rep.wcag231, 'pass');
  assert.equal(rep.verdict, 'warn');
  const w = rep.reasons.find((x: { code: string }) => x.code === 'hdr-flash');
  assert.equal(w?.peakFlashesPerSecond, 4, JSON.stringify(rep.reasons));
  // a Michelson contrast of 1/17 is a ratio of 1.125
  assert.equal(clip('highlight-under.mkv', 400, 440).verdict, 'pass');
  assert.equal(clip('highlight-over.mkv', 400, 460).verdict, 'warn');
});

test('an HD video that names no colour matrix is read as BT.709', async () => {
  const first = async (name: string, tags: string[]) => {
    const file = join(OUT, name);
    ff(['-f', 'lavfi', '-i', 'color=0xff502d:s=1280x720:r=24:d=0.2', '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv444p',
      '-c:v', 'libx264', '-preset', 'ultrafast', ...tags, file]);
    for await (const f of decodeVideo(file, 64, 36, { info: probe(file) })) return [...f.data.subarray(0, 3)];
  };
  const tagged = await first('hd-tagged.mp4', ['-colorspace', 'bt709']);
  const untagged = await first('hd-untagged.mp4', ['-bsf:v', 'h264_metadata=matrix_coefficients=2']);
  assert.deepEqual(untagged, tagged);
  assert.ok(Math.abs(tagged![1] - 0x50) <= 4, String(tagged));
});

test('a video that switches between black and transparent is screened over the background', () => {
  const layer = `color=black@0:s=320x240:r=${FPS}:d=2,format=rgba,drawbox=c=black@1:t=fill:replace=1:enable='${FLASH}'`;
  const mov = join(OUT, 'alpha.mov');
  ff(['-f', 'lavfi', '-i', layer, '-c:v', 'png', '-pix_fmt', 'rgba', mov]);
  const files = [mov];
  if (vpxDecoder('vp9')) {
    const webm = join(OUT, 'alpha.webm');
    ff(['-f', 'lavfi', '-i', layer, '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', webm]);
    files.push(webm);
  }
  for (const file of files) {
    const rep = report(file);
    assert.equal(rep.wcag231, 'fail', file);
    assert.ok(rep.media.notes.some((n: string) => /transparent pixels; they were screened over white/.test(n)), rep.media.notes.join());
    assert.equal(report(file, [...SMALL, '--background', '000000']).wcag231, 'pass', file);
  }
});

test('pixels that are not square count with the area they cover on the screen', () => {
  // 1920 x 1080 with pixels 3:4 is a 4:3 picture: the box covers 160 x 171 px of 1024 x 768, not 160 x 128 of 1024 x 576
  const wide = join(OUT, 'aspect.mp4');
  ff(['-f', 'lavfi', '-i', `color=black:s=1920x1080:r=${FPS}:d=1.5,drawbox=w=300:h=240:c=white:t=fill:enable='${FLASH}',setsar=3/4`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', wide]);
  const rep = report(wide, []);
  assert.deepEqual(rep.settings.display, { width: 1024, height: 768 });
  assert.equal(rep.wcag231, 'fail');
  // turned by a quarter as well, the picture is 3:4
  const turned = join(OUT, 'aspect-turned.mp4');
  ff(['-i', wide, '-c', 'copy', '-bsf:v', 'h264_metadata=display_orientation=insert:rotate=90', turned]);
  const info = probe(turned);
  if (info.rotation) assert.deepEqual([info.width, info.height], [1080, 1440]);
});

test('the track that players show is screened, not a cover picture, a still or the largest track', () => {
  const flash = ['-f', 'lavfi', '-i', `color=black:s=320x240:r=${FPS}:d=2,drawbox=c=white:t=fill:enable='${FLASH}'`];
  const grey = (size: string, d: number) => ['-f', 'lavfi', '-i', `color=gray:s=${size}:r=${FPS}:d=${d}`];
  const encode = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
  // an animated AVIF is laid out like this: its first picture, then the moving track
  const still = join(OUT, 'still-first.mp4');
  ff([...grey('320x240', 1 / FPS), ...flash, '-map', '0', '-map', '1', ...encode, still]);
  assert.equal(report(still).wcag231, 'fail');
  const larger = join(OUT, 'larger-second.mkv');
  ff([...flash, ...grey('640x480', 2), '-map', '0', '-map', '1', ...encode, '-disposition:v', '0', larger]);
  const rep = report(larger);
  assert.equal(rep.wcag231, 'fail');
  assert.ok(rep.media.notes.some((n: string) => /holds 2 video tracks/.test(n)), rep.media.notes.join());
});
