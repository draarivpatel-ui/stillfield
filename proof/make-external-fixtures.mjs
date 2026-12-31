// Proof-only generator for the external APNG fixture module. The pixel truth is the agreement of Chromium,
// Firefox and WebKit; the compressed PNG data comes from PngSuite and ImageMagick, never from the decoder.
import { chromium, firefox, webkit } from 'playwright-core';
import { decodeApng } from '../src/core/apng.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';

const WORK = 'proof-files/external';
mkdirSync(WORK, { recursive: true });

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  t.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
  return out;
}
function u32(b, p) { return b.readUInt32BE(p); }
function parseChunks(bytes) {
  const out = [];
  let p = 8;
  while (p + 12 <= bytes.length) {
    const len = u32(bytes, p);
    const type = bytes.toString('ascii', p + 4, p + 8);
    out.push({ type, data: bytes.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}
function ihdrOf(bytes) {
  return { width: u32(bytes, 16), height: u32(bytes, 20), bitDepth: bytes[24], colorType: bytes[25], interlace: bytes[28] };
}

/** Puts an independent still PNG's unaltered compressed image data into a one-frame APNG shell. */
function apngFromPng(png) {
  const chunks = parseChunks(png);
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  const head = ihdrOf(png);
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(1, 0);
  actl.writeUInt32BE(0, 4);
  const ctl = Buffer.alloc(26);
  ctl.writeUInt32BE(0, 0);
  ctl.writeUInt32BE(head.width, 4);
  ctl.writeUInt32BE(head.height, 8);
  ctl.writeUInt16BE(100, 20);
  ctl.writeUInt16BE(1000, 22);
  const parts = [PNG_SIG, chunk('IHDR', ihdr.data)];
  for (const c of chunks) {
    if (c.type === 'PLTE' || c.type === 'tRNS') parts.push(chunk(c.type, c.data));
    if (c.type === 'IDAT') break;
  }
  parts.push(chunk('acTL', actl), chunk('fcTL', ctl));
  let idat = 0;
  for (const c of chunks) if (c.type === 'IDAT') { parts.push(chunk('IDAT', c.data)); idat++; }
  if (!idat) throw new Error('the independent PNG has no IDAT');
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const formats = [
  ['basi0g01', 0, 1], ['basi0g02', 0, 2], ['basi0g04', 0, 4], ['basi0g08', 0, 8], ['basi0g16', 0, 16],
  ['basi2c08', 2, 8], ['basi2c16', 2, 16],
  ['basi3p01', 3, 1], ['basi3p02', 3, 2], ['basi3p04', 3, 4], ['basi3p08', 3, 8],
  ['basi4a08', 4, 8], ['basi4a16', 4, 16],
  ['basi6a08', 6, 8], ['basi6a16', 6, 16],
];

const transparencyFormats = [
  ['tbbn0g04', 0, 4], ['tbwn0g16', 0, 16],
  ['tbrn2c08', 2, 8], ['tbgn2c16', 2, 16],
  ['tm3n3p02', 3, 2],
];

function downloadSuite() {
  const files = new Map();
  for (const [name] of [...formats, ...transparencyFormats]) {
    const file = join(WORK, `${name}.png`);
    if (!existsSync(file)) {
      execFileSync('curl', ['-fsSL', '--max-time', '20', `http://www.schaik.com/pngsuite/${name}.png`, '-o', file]);
    }
    const bytes = readFileSync(file);
    if (!bytes.subarray(0, 8).equals(PNG_SIG)) throw new Error(`${name} did not download as a PNG`);
    files.set(name, bytes);
  }
  return files;
}

function imagemagick() {
  for (const command of ['magick', 'convert']) {
    try {
      execFileSync(command, ['-version'], { stdio: 'ignore' });
      return command;
    } catch {}
  }
  throw new Error('ImageMagick is not installed');
}

function verifyFormat(file, colorType, bitDepth, interlace = 1, paletteDepthMayGrow = false) {
  const bytes = readFileSync(file);
  const h = ihdrOf(bytes);
  const depthOk = paletteDepthMayGrow && colorType === 3
    ? [1, 2, 4, 8].includes(h.bitDepth)
    : h.bitDepth === bitDepth;
  if (h.colorType !== colorType || !depthOk || h.interlace !== interlace) {
    throw new Error(`${file}: got colour ${h.colorType}/${h.bitDepth}/interlace ${h.interlace}, wanted ${colorType}/${bitDepth}/${interlace}`);
  }
  return bytes;
}

function scanlineFilters(png, width, height) {
  const data = Buffer.concat(parseChunks(png).filter((c) => c.type === 'IDAT').map((c) => c.data));
  const raw = zlib.inflateSync(data);
  const row = 1 + width * 4;
  if (raw.length !== row * height) return [];
  return Array.from({ length: height }, (_, y) => raw[y * row]);
}

const suite = downloadSuite();
const magick = imagemagick();
const fixtures = [];

function addFixture(name, png, writer) {
  const h = ihdrOf(png);
  const apng = apngFromPng(png);
  fixtures.push({ name, width: h.width, height: h.height, colorType: h.colorType, bitDepth: h.bitDepth, interlace: h.interlace, writer, png, apng });
}

// Willem van Schaik's PngSuite basic interlaced files: every colour type and every legal bit depth, 32 x 32.
for (const [name, colorType, bitDepth] of formats) {
  const png = suite.get(name);
  const h = ihdrOf(png);
  if (h.interlace !== 1 || h.colorType !== colorType || h.bitDepth !== bitDepth) throw new Error(`${name} is not the expected interlaced format`);
  addFixture(`pngsuite-${name}`, png, 'PngSuite basi file');
}

// PngSuite transparency files are external judges for tRNS in greyscale, RGB and indexed PNGs.
for (const [name, colorType, bitDepth] of transparencyFormats) {
  const png = suite.get(name);
  const h = ihdrOf(png);
  if (h.colorType !== colorType || h.bitDepth !== bitDepth) throw new Error(`${name} is not the expected transparency format`);
  if (!parseChunks(png).some((c) => c.type === 'tRNS')) throw new Error(`${name} has no tRNS chunk`);
  addFixture(`pngsuite-${name}`, png, 'PngSuite transparency file');
}

// pngcrush losslessly rewrites the same fifteen interlaced files with a second PNG tool. Exact format verification
// proves that compression and chunk layout changed without changing colour type, bit depth or Adam7 layout.
for (const [name, colorType, bitDepth] of formats) {
  const input = join(WORK, `${name}.png`);
  const output = join(WORK, `pngcrush-${name}.png`);
  execFileSync('pngcrush', ['-q', '-noreduce', input, output], { stdio: ['ignore', 'pipe', 'pipe'] });
  const png = verifyFormat(output, colorType, bitDepth, 1);
  addFixture(`pngcrush-${name}`, png, 'pngcrush lossless interlaced PNG rewrite');
}

// ImageMagick crops cover every size from 1 x 1 through 9 x 9. Formats rotate through the full legal list.
let caseNumber = 0;
for (let width = 1; width <= 9; width++) {
  for (let height = 1; height <= 9; height++) {
    const [base, colorType, bitDepth] = formats[caseNumber++ % formats.length];
    const input = join(WORK, `${base}.png`);
    const output = join(WORK, `small-${width}x${height}-${base}.png`);
    execFileSync(magick, [
      input,
      '-crop', `${width}x${height}+0+0`, '+repage',
      '-interlace', 'PNG',
      '-define', `png:bit-depth=${bitDepth}`,
      '-define', `png:color-type=${colorType}`,
      output,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    // A crop can use fewer palette entries than its source. ImageMagick may then need a different legal indexed bit
    // depth; the uncropped PngSuite files above pin every exact depth, while these crops pin Adam7 edge geometry.
    const png = verifyFormat(output, colorType, bitDepth, 1, true);
    const actual = ihdrOf(png);
    addFixture(`imagemagick-${width}x${height}-c${actual.colorType}d${actual.bitDepth}`, png, 'ImageMagick crop and interlace PNG writer');
  }
}

// Five larger non-interlaced RGBA files ask ImageMagick for each PNG row filter. They are external judges for
// unfiltering; the interlaced corpus then exercises the same rows through Adam7 geometry.
for (let filter = 0; filter <= 4; filter++) {
  const input = join(WORK, 'basi6a08.png');
  const output = join(WORK, `filter-${filter}.png`);
  const crop = join(WORK, `filter-${filter}-crop.png`);
  execFileSync(magick, [
    input,
    '-crop', '13x11+3+2', '+repage',
    '-interlace', 'None',
    '-define', 'png:bit-depth=8',
    '-define', 'png:color-type=6',
    crop,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  // pngcrush methods 1, 4 and 7 use no filtering, and its -f control selects one filter for the brute-force
  // methods. optipng -f selects the same row filters. Accept the target filter when it appears in the file: encoders
  // may write filter 0 on the first row of an Up/avg/Paeth image because the absent row above makes it equivalent.
  const attempts = [
    ['pngcrush', () => {
      const args = filter === 0
        ? ['-q', '-force', '-noreduce', '-m', '1', crop, output]
        : ['-q', '-force', '-noreduce', '-brute', '-f', String(filter), crop, output];
      execFileSync('pngcrush', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    }],
    ['optipng', () => {
      execFileSync('optipng', ['-quiet', '-force', '-clobber', '-nx', '-i0', '-o1', '-zc9', '-zm8', '-zs0', `-f${filter}`, '-out', output, crop], { stdio: ['ignore', 'pipe', 'pipe'] });
    }],
  ];
  let png = null;
  let writer = '';
  let rowFilters = [];
  const errors = [];
  for (const [name, write] of attempts) {
    try {
      rmSync(output, { force: true });
      write();
      const candidate = verifyFormat(output, 6, 8, 0);
      rowFilters = scanlineFilters(candidate, 13, 11);
      if (!rowFilters.includes(filter)) throw new Error(`row filters ${rowFilters.join(',')}`);
      png = candidate;
      writer = name;
      break;
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!png) throw new Error(`no external writer produced PNG row filter ${filter}: ${errors.join('; ')}`);
  addFixture(`${writer}-filter${filter}-13x11`, png, `${writer} PNG row filter ${filter}`);
}

async function renderWith(launcher, batch) {
  const browser = await launcher.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const payload = batch.map((f) => ({ width: f.width, height: f.height, src: 'data:image/png;base64,' + f.apng.toString('base64') }));
    const rendered = await page.evaluate(async (items) => Promise.all(items.map((item) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = item.width;
        canvas.height = item.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, item.width, item.height);
        ctx.drawImage(img, 0, 0);
        resolve(Array.from(ctx.getImageData(0, 0, item.width, item.height).data));
      };
      img.onerror = () => resolve(null);
      img.src = item.src;
    }))), payload);
    await page.close();
    return { version: browser.version(), rendered };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const engines = {};
for (const [name, launcher] of Object.entries({ chromium, firefox, webkit })) {
  engines[name] = await renderWith(launcher, fixtures);
}

const mismatches = [];
let written = 0;
let exactConsensus = 0;
let medianConsensus = 0;
const roundingDifferences = [];
for (const [i, fixture] of fixtures.entries()) {
  const got = Object.fromEntries(Object.entries(engines).map(([name, e]) => [name, e.rendered[i]]));
  const names = Object.keys(got);
  const renders = names.map((name) => got[name]);
  if (renders.some((r) => !r) || new Set(renders.map((r) => r.length)).size !== 1) {
    mismatches.push({ fixture: fixture.name, problem: 'browser decode failure or wrong size', firstBytes: Object.fromEntries(names.map((n) => [n, got[n]?.slice(0, 12) ?? null])) });
    continue;
  }
  // Browsers differ by one 8-bit step in a few premultiplied-alpha and 16-to-8-bit roundings. When they do, the
  // per-byte median of the three real renderings is the independent expectation: two correct roundings outvote one
  // truncating or chopping implementation, while a larger spread means there is no shared browser truth to test.
  const expected = new Array(renders[0].length);
  let exact = true;
  let maxSpread = 0;
  let spreadBytes = 0;
  for (let p = 0; p < expected.length; p++) {
    const values = renders.map((r) => r[p]).sort((a, b) => a - b);
    const spread = values[2] - values[0];
    if (spread) {
      exact = false;
      spreadBytes++;
      maxSpread = Math.max(maxSpread, spread);
    }
    expected[p] = values[1];
  }
  // In a 16 bit alpha file the 16-to-8 conversion of colour and alpha can compound inside compositing, so two
  // one-step implementation differences can produce a two-step spread. Anything larger has no usable browser consensus.
  const allowedSpread = fixture.bitDepth === 16 && (fixture.colorType === 4 || fixture.colorType === 6) ? 2 : 1;
  if (maxSpread > allowedSpread) {
    mismatches.push({ fixture: fixture.name, problem: 'browser disagreement above explainable rounding steps', maxSpread, spreadBytes, firstBytes: Object.fromEntries(names.map((n) => [n, got[n]?.slice(0, 12) ?? null])) });
    continue;
  }
  if (!exact) roundingDifferences.push({ fixture: fixture.name, spreadBytes, maxSpread });
  const decoded = await decodeApng(new Uint8Array(fixture.apng));
  const ours = decoded.frames[0] ? Array.from(decoded.frames[0]) : null;
  const same = ours && JSON.stringify(ours) === JSON.stringify(expected);
  if (!same || decoded.damagedFrames || decoded.truncated) {
    let firstDiff = null;
    if (ours) {
      for (let p = 0; p < expected.length; p++) if (ours[p] !== expected[p]) { firstDiff = { byte: p, ours: ours[p], browsers: expected[p], spread: maxSpread }; break; }
    }
    mismatches.push({ fixture: fixture.name, problem: 'Stillfield mismatch', damagedFrames: decoded.damagedFrames, truncated: decoded.truncated, firstDiff, maxSpread, spreadBytes });
    continue;
  }
  fixture.rgba = Buffer.from(expected);
  written++;
  if (exact) exactConsensus++; else medianConsensus++;
}

const coverage = {
  formats: [...new Set(fixtures.map((f) => `${f.colorType}/${f.bitDepth}`))].sort(),
  smallSizes: fixtures.filter((f) => f.width <= 9 && f.height <= 9).map((f) => `${f.width}x${f.height}`).length,
  larger: fixtures.filter((f) => f.width > 9 || f.height > 9).map((f) => `${f.width}x${f.height}`),
};
const lines = [];
lines.push('// Generated by proof/make-external-fixtures.mjs. Do not edit the tables by hand.');
lines.push('// PngSuite images are by Willem van Schaik; PngSuite.LICENSE grants use, copy, modification and distribution for any purpose without fee.');
lines.push('// The expected RGBA bytes are the white-background rendering of Chromium, Firefox and WebKit: exact where they agree, otherwise the per-byte median when they differ by one rounding step.');
lines.push('export interface ExternalApngFixture {');
lines.push('  name: string; width: number; height: number; colorType: number; bitDepth: number; interlace: number; writer: string; apng: string; rgba: string;');
lines.push('}');
lines.push('export const externalApngFixtures: ExternalApngFixture[] = [');
for (const f of fixtures) {
  if (!f.rgba) continue;
  lines.push('  {');
  lines.push(`    name: ${JSON.stringify(f.name)}, width: ${f.width}, height: ${f.height}, colorType: ${f.colorType}, bitDepth: ${f.bitDepth}, interlace: ${f.interlace}, writer: ${JSON.stringify(f.writer)},`);
  lines.push(`    apng: ${JSON.stringify(f.apng.toString('base64'))},`);
  lines.push(`    rgba: ${JSON.stringify(f.rgba.toString('base64'))},`);
  lines.push('  },');
}
lines.push('];');
lines.push('');
writeFileSync('test/apng-external-media.ts', lines.join('\n'));
writeFileSync('proof-files/external-fixtures-proof.json', JSON.stringify({ coverage, fixtureCount: fixtures.length, written, exactConsensus, medianConsensus, roundingDifferences, mismatches, browserVersions: Object.fromEntries(Object.entries(engines).map(([n, e]) => [n, e.version])) }, null, 2));
if (mismatches.length || written !== fixtures.length) {
  console.error(JSON.stringify({ coverage, fixtureCount: fixtures.length, written, exactConsensus, medianConsensus, mismatchCount: mismatches.length, mismatches: mismatches.slice(0, 8) }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ coverage, fixtureCount: fixtures.length, written, exactConsensus, medianConsensus }, null, 2));
