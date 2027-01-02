// Temporary proof helper: compares probe and report fields on an ordinary file with the release base.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baseDir, newDir, media, baseJsonFile, newJsonFile] = process.argv.slice(2);
if (!baseDir || !newDir || !media || !baseJsonFile || !newJsonFile) throw new Error('usage: compare-fields base new media base.json new.json');
const baseProbe = (await import(pathToFileURL(join(resolve(baseDir), 'src/node/ffmpeg.ts')).href)).probe;
const newProbe = (await import(pathToFileURL(join(resolve(newDir), 'src/node/ffmpeg.ts')).href)).probe;
const before = baseProbe(media);
const after = newProbe(media);
const same = (a, b) => Object.is(a, b) || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9);
if (!same(before.movDuration, after.movDuration)) {
  throw new Error(`ordinary movDuration changed: ${before.movDuration} -> ${after.movDuration}`);
}
const baseReport = JSON.parse(readFileSync(baseJsonFile, 'utf8'));
const newReport = JSON.parse(readFileSync(newJsonFile, 'utf8'));
for (const [label, pick] of [
  ['report duration', (r) => r.media.duration],
  ['report complete', (r) => r.complete],
]) {
  if (!same(pick(baseReport), pick(newReport))) throw new Error(`ordinary ${label} changed: ${pick(baseReport)} -> ${pick(newReport)}`);
}
console.log(`ordinary field comparison: movDuration ${after.movDuration}, report duration ${newReport.media.duration}, complete ${newReport.complete}; identical`);
