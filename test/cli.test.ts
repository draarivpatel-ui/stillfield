// End to end: real encoded files through the CLI. Failing clips are generated here and never committed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI, OUT, clip, runCli, writeClip, writePngFolder, writeSmallFlashingGif, writeLoopingFlashingGif, writeSoundOnlyContainer, writeWhiteFlashGif, writeSpatialClip } from './helpers.ts';

const MP4_CASES = [
  'fail-full-4hz',
  'pass-full-2hz',
  'fail-red-4hz',
  'borderline-area-over',
  'borderline-area-under',
  'pass-small-4hz',
  'pass-dark-chroma-noise',
  'fail-counterphase',
  'pass-single-cut',
  'warn-extended-2.5hz',
];

for (const name of MP4_CASES) {
  test(`H.264 yuv420p round trip keeps the result: ${name}`, async () => {
    const file = await writeClip(name, '.mp4');
    const r = runCli([file, '--json']);
    const rep = JSON.parse(r.stdout);
    const e = clip(name).expect!;
    assert.equal(rep.wcag231, e.wcag231, `${name}: ${rep.reasons.map((x: { message: string }) => x.message).join(' | ')}`);
    assert.equal(rep.verdict, e.verdict, `${name}: ${rep.reasons.map((x: { code: string }) => x.code).join(', ')}`);
    assert.equal(r.code, e.verdict === 'fail' ? 1 : 0);
    assert.equal(rep.settings.display.width, 1024);
    assert.equal(rep.media.kind, 'video');
    if (name === 'fail-full-4hz') assert.equal(rep.fieldMean, 'field');
  });
}

test('GIF round trip, screened while looping', async () => {
  const fail = await writeClip('fail-full-4hz', '.gif');
  const pass = await writeClip('pass-full-2hz', '.gif');
  const rf = JSON.parse(runCli([fail, '--json', '--display', '1024x768']).stdout);
  const rp = JSON.parse(runCli([pass, '--json', '--display', '1024x768']).stdout);
  assert.equal(rf.wcag231, 'fail');
  assert.equal(rp.wcag231, 'pass');
  assert.equal(rf.media.kind, 'gif');
  assert.ok(rf.media.duration >= 6, `looped duration ${rf.media.duration}`);
  // at its own size (256 x 192 = 49,152 CSS px), a full frame flash is still over the area limit
  assert.equal(JSON.parse(runCli([fail, '--json']).stdout).wcag231, 'fail');
});

test('GIF and video bytes named .png are opened by content', async () => {
  const gifName = join(OUT, 'moving-gif-as.png');
  const mp4Name = join(OUT, 'moving-video-as.png');
  copyFileSync(await writeClip('fail-full-4hz', '.gif'), gifName);
  copyFileSync(await writeClip('pass-small-4hz', '.mp4'), mp4Name);

  const gifRun = runCli([gifName, '--json']);
  const gif = JSON.parse(gifRun.stdout);
  assert.equal(gifRun.code, 1, gifRun.stderr);
  assert.equal(gif.media.kind, 'gif');
  assert.equal(gif.wcag231, 'fail');

  const mp4Run = runCli([mp4Name, '--json']);
  const mp4 = JSON.parse(mp4Run.stdout);
  assert.equal(mp4Run.code, 0, mp4Run.stderr);
  assert.equal(mp4.media.kind, 'video');
  assert.equal(mp4.wcag231, 'pass');
});

test('the same looping flashing GIF bytes are a GIF as .gif, .png, .apng and .webp', () => {
  const source = join(OUT, 'looping-flash-source.bin');
  writeLoopingFlashingGif(source);
  for (const ext of ['gif', 'png', 'apng', 'webp']) {
    const file = join(OUT, `looping-flash-as.${ext}`);
    copyFileSync(source, file);
    const r = runCli([file, '--json']);
    const report = JSON.parse(r.stdout);
    assert.equal(r.code, 1, `${ext}: ${r.stderr}`);
    assert.equal(report.media.kind, 'gif', ext);
    assert.equal(report.media.frames, 60, ext);
    assert.equal(report.media.duration, 6, ext);
    assert.equal(report.wcag231, 'fail', ext);
  }
});

test('a small flashing GIF named .webp keeps the full screen size on the command line', () => {
  const source = join(OUT, 'small-flash-source.bin');
  writeSmallFlashingGif(source);
  const webp = join(OUT, 'small-flash-as.webp');
  const gif = join(OUT, 'small-flash-as.gif');
  copyFileSync(source, webp);
  copyFileSync(source, gif);

  const webpRun = runCli([webp, '--json']);
  const webpReport = JSON.parse(webpRun.stdout);
  assert.equal(webpRun.code, 1, webpRun.stderr);
  assert.equal(webpReport.media.kind, 'gif');
  assert.deepEqual(webpReport.settings.display, { width: 1024, height: 768 });
  assert.equal(webpReport.wcag231, 'fail');

  const gifRun = runCli([gif, '--json']);
  const gifReport = JSON.parse(gifRun.stdout);
  assert.equal(gifRun.code, 0, gifRun.stderr);
  assert.deepEqual(gifReport.settings.display, { width: 64, height: 64 });
  assert.equal(gifReport.wcag231, 'pass');
});

test('a transparent GIF named .webp is checked on both backgrounds', () => {
  const file = join(OUT, 'transparent-as.webp');
  writeWhiteFlashGif(file);
  const r = runCli([file, '--display', '200x200', '--json']);
  const report = JSON.parse(r.stdout);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(report.media.kind, 'gif');
  assert.equal(report.wcag231, 'fail');
  assert.ok(report.reasons.some((x: { code: string }) => x.code === 'flash-on-dark-background'));
  assert.ok(report.media.notes.some((x: string) => x.includes('#000000')));
});

test('a healthy GIF named .webp is a pass as a GIF', async () => {
  const file = join(OUT, 'healthy-as.webp');
  copyFileSync(await writeClip('pass-slow-fade', '.gif'), file);
  const r = runCli([file, '--json']);
  const report = JSON.parse(r.stdout);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(report.media.kind, 'gif');
  assert.equal(report.wcag231, 'pass');
});

test('--fix refuses a GIF named .webp before writing', () => {
  const file = join(OUT, 'fix-refusal.webp');
  writeLoopingFlashingGif(file);
  const r = runCli([file, '--fix']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--fix works on video files and GIFs only/);
  assert.equal(existsSync(join(OUT, 'fix-refusal.reduced.mp4')), false);
  assert.equal(existsSync(join(OUT, 'fix-refusal.reduced.gif')), false);
});

test('sound-only bytes named .png keep the no-video message on the command line', () => {
  const file = join(OUT, 'sound-only-as.png');
  writeSoundOnlyContainer('mp4', file);
  const r = runCli([file]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /sound-only-as\.png has no video stream/);
});

test('PNG folder input', () => {
  const dir = writePngFolder('fail-full-5hz-30fps');
  const r = JSON.parse(runCli([dir, '--json', '--fps', '30', '--display', '1024x768']).stdout);
  assert.equal(r.wcag231, 'fail');
  assert.equal(r.media.kind, 'images');
});

test('text output, quiet output and exit codes', async () => {
  const file = await writeClip('fail-full-4hz', '.mp4');
  const t = runCli([file, '--no-color']);
  assert.equal(t.code, 1);
  assert.match(t.stdout, /FAIL/);
  assert.match(t.stdout, /This does not change the result\./);
  assert.match(t.stdout, /not medical advice/);
  assert.doesNotMatch(t.stdout, /—|–/);
  const q = runCli([file, '-q']);
  assert.equal(q.stdout.trim(), `FAIL ${file}`);
  const w = await writeClip('borderline-area-under', '.mp4');
  assert.equal(runCli([w, '-q']).code, 0);
  assert.equal(runCli([w, '-q', '--strict']).code, 1);
});

test('flashes that change place warn, --strict exits 1, and --fix does not retry for the warning', async () => {
  const file = await writeSpatialClip('.mp4');
  const plain = runCli([file, '--json']);
  const rep = JSON.parse(plain.stdout);
  assert.equal(rep.wcag231, 'pass');
  assert.equal(rep.verdict, 'warn');
  assert.ok(rep.reasons.some((x: { code: string }) => x.code === 'general-spatial-flash'), rep.reasons.map((x: { code: string }) => x.code).join(', '));
  assert.equal(plain.code, 0);
  assert.equal(runCli([file, '-q', '--strict']).code, 1);
  const out = join(OUT, 'spatial-change-place.reduced.mp4');
  const fixed = runCli([file, '--fix', '--fix-out', out, '--json']);
  assert.equal(fixed.code, 0, fixed.stderr);
  const j = JSON.parse(fixed.stdout);
  assert.equal(j.before.wcag231, 'pass');
  assert.equal(j.after.wcag231, 'pass', j.after.reasons.map((x: { message: string }) => x.message).join(' | '));
  assert.equal(j.tries.length, 1, JSON.stringify(j.tries));
});

test('--fix-out without --fix says so and does not look at the file', () => {
  const r = runCli(['no-such-clip.mp4', '--fix-out', join(OUT, 'never.mp4')]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /add --fix to write it/);
  assert.doesNotMatch(r.stderr, /ENOENT/);
});

test('SARIF 2.1.0 output', async () => {
  const file = await writeClip('fail-red-4hz', '.mp4');
  const out = join(OUT, 'red.sarif');
  runCli([file, '-q', '--sarif', out]);
  const s = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(s.version, '2.1.0');
  const res = s.runs[0].results;
  assert.ok(res.length >= 1);
  assert.equal(res[0].ruleId, 'red-flash');
  assert.equal(res[0].level, 'error');
  assert.equal(s.runs[0].tool.driver.rules[res[0].ruleIndex].id, 'red-flash');
  assert.match(res[0].message.text, /not a certification/);
});

test('SARIF output to stdout prints clean JSON and rejects --json', async () => {
  const file = await writeClip('fail-red-4hz', '.mp4');
  const r = runCli([file, '--sarif', '-', '--no-color']);
  assert.equal(r.code, 1);
  const s = JSON.parse(r.stdout);
  assert.equal(s.version, '2.1.0');
  assert.ok(s.runs[0].results.length >= 1);
  assert.match(r.stderr, /FAIL|red-flash/);

  const conflict = runCli([file, '--json', '--sarif', '-']);
  assert.equal(conflict.code, 2);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /--json and --sarif -/);
});

test('missing ffmpeg gives a clear message and exit code 2', async () => {
  const file = await writeClip('pass-full-2hz', '.mp4');
  const r = runCli([file], { FFMPEG_PATH: '/nonexistent/ffmpeg', FFPROBE_PATH: '/nonexistent/ffprobe' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /ffmpeg and ffprobe are needed/);
});

test('--fix writes a reduced flash video, screens the written file, and never says safe', async () => {
  const file = await writeClip('fail-full-4hz', '.mp4');
  const out = join(OUT, 'fixed-4hz.mp4');
  const r = runCli([file, '--fix', '--fix-out', out, '--json']);
  const j = JSON.parse(r.stdout);
  assert.ok(existsSync(out));
  assert.equal(j.before.wcag231, 'fail');
  assert.equal(j.after.wcag231, 'pass', j.after.reasons.map((x: { message: string }) => x.message).join(' | '));
  assert.equal(j.after.media.source, out);
  assert.equal(r.code, 1, 'exit code reflects the input, which fails');
  const t = runCli([file, '--fix', '--fix-out', out, '--no-color']);
  assert.match(t.stdout, /Screen of the written file/);
  assert.doesNotMatch(t.stdout, /\bsafe\b/i);
});

test('--fix on a GIF', async () => {
  const file = await writeClip('fail-red-4hz', '.gif');
  const out = join(OUT, 'fixed-red.gif');
  const j = JSON.parse(runCli([file, '--fix', '--fix-out', out, '--json', '--display', '1024x768']).stdout);
  assert.equal(j.before.wcag231, 'fail');
  assert.equal(j.after.wcag231, 'pass', j.after.reasons.map((x: { message: string }) => x.message).join(' | '));
});

test('--fix handles a GIF named .mp4 or without an extension as 0.8.1 did', () => {
  const source = join(OUT, 'fix-misnamed-source.bin');
  writeSmallFlashingGif(source);
  for (const name of ['fix-gif-as-video.mp4', 'fix-gif-no-extension']) {
    const file = join(OUT, name);
    copyFileSync(source, file);
    const out = join(OUT, name.replace(/\.mp4$/, '') + '.reduced.mp4');
    const r = runCli([file, '--fix', '--json']);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 1, `${name}: ${r.stderr}`);
    assert.equal(j.before.media.kind, 'video', name);
    assert.equal(j.before.wcag231, 'fail', name);
    assert.equal(j.output, out, name);
    assert.equal(j.after.media.kind, 'video', name);
    assert.equal(j.after.wcag231, 'pass', `${name}: ${j.after.reasons.map((x: { message: string }) => x.message).join(' | ')}`);
    assert.ok(existsSync(out), name);
  }
});

test('a video with a 90 degree display rotation is screened upright, not squashed', async () => {
  const src = await writeClip('fail-half-field', '.mp4');
  const rot = join(OUT, 'rotated-half-field.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-display_rotation', '90', '-i', src, '-c', 'copy', rot]);
  assert.equal(r.status, 0);
  const rep = JSON.parse(runCli([rot, '--json']).stdout);
  assert.equal(rep.media.width, 192);
  assert.equal(rep.media.height, 256);
  assert.deepEqual(rep.settings.display, { width: 576, height: 768 });
  assert.equal(rep.wcag231, 'fail');
  assert.ok(rep.media.notes.some((n: string) => /rotation/.test(n)));
});

test('without ffmpeg a video is reported and the other inputs are still screened', async () => {
  const video = await writeClip('pass-full-2hz', '.mp4');
  const gif = await writeClip('fail-full-4hz', '.gif');
  const r = runCli([video, video, gif, '-q'], { FFMPEG_PATH: '/nonexistent/ffmpeg', FFPROBE_PATH: '/nonexistent/ffprobe' });
  assert.equal(r.code, 2);
  assert.match(r.stdout, /FAIL .*fail-full-4hz\.gif/);
  // how to install ffmpeg is said once, however many videos there are
  assert.equal(r.stderr.match(/ffmpeg\.org/g)?.length, 1, r.stderr);
  assert.equal(r.stderr.match(/pass-full-2hz\.mp4/g)?.length, 2, r.stderr);
});

test('--fix rejects still image extensions before screening', () => {
  const output = join(OUT, 'still-image-fix.reduced.mp4');
  const extensions = [
    'jpg', 'jpeg', 'jpe', 'jfif', 'webp', 'bmp', 'dib', 'tif', 'tiff', 'avif', 'heic', 'heif',
    'jxl', 'ico', 'svg', 'pbm', 'pgm', 'ppm', 'pnm', 'pam', 'png', 'apng',
  ];
  for (const ext of extensions) {
    for (const suffix of [ext, ext.toUpperCase()]) {
      const input = join(OUT, `fix-still.${suffix}`);
      // The contents must never be decoded, and no external tools are needed.
      writeFileSync(input, 'not encoded media');
      const r = runCli([input, '--fix', '--fix-out', output], {
        FFMPEG_PATH: '/nonexistent/ffmpeg', FFPROBE_PATH: '/nonexistent/ffprobe',
      });
      assert.equal(r.code, 2, input + ': ' + r.stdout + r.stderr);
      assert.equal(r.stdout, '', input);
      assert.match(r.stderr, /--fix works on video files and GIFs only\. Use a local media file\./, input);
      assert.equal(existsSync(output), false, input);
    }
  }
});

test('--fix rejects folders, PNGs, local pages and file URLs before screening', () => {
  const folder = writePngFolder('pass-full-2hz');
  const page = join(OUT, 'fix-input.html');
  writeFileSync(page, '<p>Still</p>');
  for (const input of [folder, join(folder, 'frame0.png'), page, pathToFileURL(page).href]) {
    const r = runCli([input, '--fix']);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--fix works on video files and GIFs/);
  }
});

test('batch --fix cannot replace a later input before screening it', async () => {
  const first = join(OUT, 'batch.gif');
  const second = join(OUT, 'batch.reduced.gif');
  writeFileSync(first, readFileSync(await writeClip('pass-full-2hz', '.gif')));
  const original = readFileSync(await writeClip('fail-full-4hz', '.gif'));
  writeFileSync(second, original);
  const r = runCli([first, second, '--fix']);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /overwrite/);
  assert.ok(readFileSync(second).equals(original));
});

test('report paths cannot overwrite inputs or each other', async () => {
  const file = join(OUT, 'reports.gif');
  const bytes = readFileSync(await writeClip('pass-full-2hz', '.gif'));
  writeFileSync(file, bytes);
  for (const flag of ['--out', '--sarif']) {
    assert.equal(runCli([file, flag, file]).code, 2);
    assert.ok(readFileSync(file).equals(bytes));
  }
  const out = join(OUT, 'both.json');
  assert.equal(runCli([file, '--out', out, '--sarif', out]).code, 2);
});

for (const flag of ['--out', '--sarif']) {
  test(`a failed ${flag} leaves the other report available`, async () => {
    const file = await writeClip('fail-full-4hz', '.gif');
    const original = readFileSync(file);
    const other = flag === '--out' ? '--sarif' : '--out';
    for (const bad of [join(OUT, 'missing', 'report'), file]) {
      const good = join(mkdtempSync(join(OUT, 'reports-')), 'report');
      const r = runCli([file, flag, bad, other, good]);
      assert.equal(r.code, 2, r.stderr);
      assert.ok(r.stderr.includes(bad), r.stderr);
      assert.deepEqual(readFileSync(file), original);
      const report = JSON.parse(readFileSync(good, 'utf8'));
      if (other === '--out') assert.equal(report.verdict, 'fail');
      else assert.ok(report.runs[0].results.length);
    }
  });
}

test('new reports differing only in case cannot overwrite each other on a case-insensitive volume', async () => {
  const dir = mkdtempSync(join(OUT, 'case-'));
  const json = join(dir, 'report.json');
  const sarif = join(dir, 'REPORT.json');
  const file = await writeClip('pass-full-2hz', '.gif');
  // On Linux, make both spellings name the same inode as soon as the first file is created.
  const aliases = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      write(path, ...args);
      if (path === ${JSON.stringify(json)} && !fs.existsSync(${JSON.stringify(sarif)})) {
        fs.linkSync(path, ${JSON.stringify(sarif)});
      }
    };
    syncBuiltinESMExports();
  `;
  const r = runCli([file, '--out', json, '--sarif', sarif], {
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(aliases)}`,
  });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /overwrite/);
  assert.equal(JSON.parse(readFileSync(json, 'utf8')).schema, 'stillfield/report@1');
});

test('distinct report names differing only in case still work on a case-sensitive volume', async (t) => {
  const dir = mkdtempSync(join(OUT, 'case-sensitive-'));
  const file = join(dir, 'input.gif');
  writeFileSync(file, readFileSync(await writeClip('pass-full-2hz', '.gif')));
  if (existsSync(join(dir, 'INPUT.gif'))) return t.skip('case-insensitive volume');
  const json = join(dir, 'report.json');
  const sarif = join(dir, 'REPORT.json');
  const r = runCli([file, '--out', json, '--sarif', sarif]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(json, 'utf8')).schema, 'stillfield/report@1');
  assert.equal(JSON.parse(readFileSync(sarif, 'utf8')).version, '2.1.0');
});

test('a report cannot overwrite a file URL input even when --fix rejects it', () => {
  const page = join(OUT, 'local page.html');
  writeFileSync(page, '<p>original</p>');
  const r = runCli([pathToFileURL(page).href, '--fix', '--out', page]);
  assert.equal(r.code, 2);
  assert.equal(readFileSync(page, 'utf8'), '<p>original</p>');
  assert.match(r.stderr, /overwrite/);
});

test('SARIF keeps the failing input when --fix produces a passing GIF', async () => {
  const file = await writeClip('fail-full-4hz', '.gif');
  const out = join(OUT, 'sarif-fixed.gif');
  const r = runCli([file, '--fix', '--fix-out', out, '--sarif', '-']);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /FAIL/);
  assert.match(r.stderr, /PASS/);
  const results = JSON.parse(r.stdout).runs[0].results;
  assert.ok(results.some((x: any) => x.level === 'error' && x.locations[0].physicalLocation.artifactLocation.uri.endsWith('fail-full-4hz.gif')));
});

test('a report cannot overwrite a new export through a linked folder', async () => {
  const dir = mkdtempSync(join(OUT, 'alias-'));
  const alias = join(dir, 'linked');
  symlinkSync(dir, alias, 'dir');
  const file = await writeClip('pass-full-2hz', '.gif');
  const out = join(dir, 'new.gif');
  const r = runCli([file, '--fix', '--fix-out', out, '--out', join(alias, 'new.gif')]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /overwrite/);
  assert.equal(existsSync(out), false);
});

test('two new reports cannot target the same file via a dangling symlink', async () => {
  const dir = mkdtempSync(join(OUT, 'report-link-'));
  const out = join(dir, 'new.json');
  const alias = join(dir, 'alias.json');
  symlinkSync(out, alias);
  const file = await writeClip('pass-full-2hz', '.gif');
  const r = runCli([file, '--out', out, '--sarif', alias]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /overwrite/);
  assert.equal(existsSync(out), false);
});

test('reports cannot replace a PNG sequence frame through a link', () => {
  const dir = writePngFolder('pass-full-2hz');
  const frame = join(dir, 'frame0.png');
  const original = readFileSync(frame);
  const output = join(mkdtempSync(join(OUT, 'sequence-')), 'report.json');
  symlinkSync(frame, output);
  const result = runCli([dir, '--out', output]);
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /refusing to overwrite/);
  assert.deepEqual(readFileSync(frame), original);
});

test('an input that cannot be found does not stop the others', async () => {
  const good = await writeClip('fail-full-4hz', '.gif');
  const missing = join(OUT, 'no-such-folder', 'clip.gif');
  for (const args of [[good, missing, '--fix'], [good, 'file://elsewhere/page.html']]) {
    const r = runCli([...args, '--no-color', '--display', '1024x768']);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stdout, /FAIL/, r.stderr);
  }
});

test('empty report filenames are rejected before reading input', async () => {
  const gif = await writeClip('pass-full-2hz', '.gif');
  const other = join(OUT, 'never-written');
  for (const [option, second] of [['--out', '--sarif'], ['--sarif', '--out']]) {
    for (const input of ['no-such-input.gif', gif]) {
      const r = runCli([input, option, '', second, other]);
      assert.equal(r.code, 2, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, new RegExp(`${option} needs a filename`));
      assert.doesNotMatch(r.stderr, /ENOENT/);
      assert.equal(existsSync(other), false, 'nothing is written');
    }
  }
});

test('a video name starting with a dash after -- is a filename', async () => {
  const name = '-flash video.mp4';
  writeFileSync(join(OUT, name), readFileSync(await writeClip('fail-full-4hz', '.mp4')));
  const r = spawnSync(process.execPath, [CLI, '--json', '--', name], { cwd: OUT, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.media.source, name);
  assert.equal(report.verdict, 'fail');
});

test('--fix writes into a folder that starts with a dash', async () => {
  const dir = '-flash folder';
  mkdirSync(join(OUT, dir), { recursive: true });
  for (const ext of ['.mp4', '.gif'] as const) {
    writeFileSync(join(OUT, dir, `clip${ext}`), readFileSync(await writeClip('fail-full-4hz', ext)));
    const r = spawnSync(process.execPath, [CLI, '--fix', '--json', '--', `${dir}/clip${ext}`], { cwd: OUT, encoding: 'utf8' });
    assert.notEqual(r.status, 2, r.stderr);
    assert.ok(existsSync(join(OUT, dir, `clip.reduced${ext}`)), r.stderr);
  }
});

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('README build and link commands parse in Windows PowerShell 5.1', {
  skip: process.platform !== 'win32' && 'needs Windows PowerShell',
}, () => {
  const install = /```sh\r?\n([\s\S]*?)```/.exec(readme);
  assert.ok(install, 'the install shell block is missing');
  const commands = install[1].split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^npm (?:run build|link)\b/.test(line));
  assert.equal(commands.length, 2, 'build and link must be separate commands');
  for (const command of commands) {
    const parsed = spawnSync('powershell.exe', [
      '-NoProfile', '-Command', '[scriptblock]::Create([Console]::In.ReadToEnd()) | Out-Null',
    ], { input: command, encoding: 'utf8' });
    assert.equal(parsed.status, 0, `${command}\n${parsed.stdout}${parsed.stderr}`);
  }
});
