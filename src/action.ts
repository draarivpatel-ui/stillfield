// GitHub Action entry point (run by action.yml with Node 22.18 or newer, which runs TypeScript directly).
import { appendFileSync, existsSync, globSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';
import type { AreaRule, Report } from './core/types.ts';
import { fmtTime } from './core/format.ts';
import { sameFile, screen, toSarif } from './node/screen.ts';
import { parseDisplay, pngFiles } from './node/sources.ts';
import { escapeCell, escapeData, escapeProperty } from './node/workflow.ts';

const env = (k: string, d = '') => (process.env[k] ?? d).trim();

/** Changed paths, NUL separated and unquoted (git quotes names with non ASCII bytes otherwise). */
function gitDiff(args: string[]): string[] {
  const full = ['-c', 'core.quotePath=false', 'diff', '-z', '--name-only', '--diff-filter=AMRT', ...args];
  const r = spawnSync('git', full, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${full.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

/** A push of several commits starts before a shallow checkout does, so that one commit is fetched. */
function fetchCommit(sha: string): void {
  if (spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0) return;
  const r = spawnSync('git', ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', sha], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`The commit before this push (${sha}) is not in the checkout and could not be fetched. Check out with fetch-depth: 0. ${r.stderr.trim()}`);
}

/** The first parent of a pushed commit, or the empty tree when it has none. */
function parentOf(sha: string): string {
  const raw = () => spawnSync('git', ['cat-file', 'commit', sha], { encoding: 'utf8' });
  const has = (rev: string) => spawnSync('git', ['cat-file', '-e', `${rev}^{commit}`]).status === 0;
  let commit = raw();
  // Only the header counts: a message can hold a line that starts with "parent" too.
  const firstParent = () => /^parent ([0-9a-f]+)$/m.exec(commit.stdout.split('\n\n', 1)[0])?.[1];
  let parent = firstParent();
  if (commit.status !== 0 || (parent && !has(parent))) {
    const r = spawnSync('git', ['fetch', '--quiet', '--no-tags', '--depth=2', 'origin', sha], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`The first commit of this push (${sha}) is not in the checkout and could not be fetched. Check out with fetch-depth: 0. ${r.stderr.trim()}`);
    commit = raw();
    parent = firstParent();
  }
  return parent ?? spawnSync('git', ['hash-object', '-t', 'tree', '--stdin'], { input: '', encoding: 'utf8' }).stdout.trim();
}

/** Media files changed by this pull request or push. */
export function changedFiles(exts: Set<string>): string[] {
  let files: string[] = [];
  const event = env('GITHUB_EVENT_NAME');
  const payload = existsSync(env('GITHUB_EVENT_PATH')) ? JSON.parse(readFileSync(env('GITHUB_EVENT_PATH'), 'utf8')) : {};
  if (event.startsWith('pull_request')) {
    // actions/checkout checks out the merge commit; its first parent is the base branch
    files = gitDiff(['HEAD^1', 'HEAD']);
  } else if (payload.before && !/^0+$/.test(payload.before)) {
    fetchCommit(payload.before);
    files = gitDiff([payload.before, payload.after ?? 'HEAD']);
  } else if (payload.commits?.length) {
    // A new branch has no commit before the push, so everything since the parent of its first new commit counts.
    // A tag, or a branch without new commits, lists none: its last commit is screened below.
    files = gitDiff([parentOf(payload.commits[0].id), 'HEAD']);
  } else {
    files = gitDiff(['HEAD^1', 'HEAD']);
  }
  return files.filter((f) => exts.has(extname(f).toLowerCase().slice(1)));
}

function explicitFiles(patterns: string[]): string[] {
  const files = new Set<string>();
  const unmatched: string[] = [];
  for (const pattern of patterns) {
    // An existing literal path takes precedence over glob syntax in its name.
    const matches = existsSync(pattern) ? [pattern] : /[*?[{]/.test(pattern) ? globSync(pattern) : [];
    if (!matches.length) unmatched.push(pattern);
    for (const path of matches) files.add(path);
  }
  if (unmatched.length) {
    throw new Error(`paths did not match any files: ${unmatched.map((p) => JSON.stringify(p)).join(', ')}`);
  }
  return [...files];
}

function rank(v: Report['verdict']): number {
  return v === 'fail' ? 2 : v === 'warn' ? 1 : 0;
}

function rate(channel: Report['general']): string {
  return `${channel.maxFlashesPerSecond}${channel.rateIsMinimum ? '+' : ''}`;
}

async function main(): Promise<number> {
  const exts = new Set(env('INPUT_EXTENSIONS', 'mp4 mov m4v webm mkv avi gif').split(/[\s,]+/).filter(Boolean).map((e) => e.replace(/^\./, '').toLowerCase()));
  const patterns = env('INPUT_PATHS').split('\n').map((s) => s.trim()).filter(Boolean);
  const area = (env('INPUT_AREA', 'wcag') || 'wcag') as AreaRule;
  if (!['wcag', 'understanding', 'frame'].includes(area)) throw new Error(`area must be wcag, understanding or frame (got "${area}")`);
  const display = parseDisplay(env('INPUT_DISPLAY', 'auto') || 'auto', 'display');
  const failOn = env('INPUT_FAIL_ON', 'fail') || 'fail';
  if (!['fail', 'warn'].includes(failOn)) throw new Error(`fail-on must be fail or warn (got "${failOn}")`);
  const files = patterns.length ? explicitFiles(patterns) : changedFiles(exts);
  const sarifPath = env('INPUT_SARIF', 'stillfield.sarif') || 'stillfield.sarif';
  const overwritesInput = (file: string) => {
    if (sameFile(file, sarifPath)) return true;
    try {
      return statSync(file).isDirectory() && pngFiles(file).some((frame) => sameFile(frame, sarifPath));
    } catch {
      return false; // Screening this input reports why it cannot be read.
    }
  };
  if (files.some(overwritesInput)) throw new Error(`refusing to overwrite an input with ${sarifPath}`);
  const reports: Report[] = [];
  const rows: string[] = [];
  let errors = 0;
  for (const f of files) {
    try {
      const r = await screen(f, { areaRule: area, display, timeline: false });
      reports.push(r);
      const w = r.worstWindows[0];
      // a file that could not be read in full, with no failure in the part read, counts as an error, not a pass
      if (r.verdict !== 'fail' && r.reasons.some((x) => x.code === 'incomplete')) errors++;
      rows.push(
        `| \`${escapeCell(f)}\` | ${r.verdict.toUpperCase()}${r.complete ? '' : ' (not fully screened)'} | ${rate(r.general)} | ${rate(r.red)} | ${Math.round(Math.max(r.general.maxAreaRatio, r.red.maxAreaRatio) * 100)}% | ${w ? `${fmtTime(w.start)} to ${fmtTime(w.end)}` : ''} |`,
      );
      console.log(`${r.verdict.toUpperCase()} ${f}`);
      for (const x of r.reasons) {
        const cmd = x.level === 'fail' ? 'error' : x.level === 'warn' ? 'warning' : 'notice';
        console.log(`::${cmd} file=${escapeProperty(f)},title=${escapeProperty(`stillfield ${x.code}`)}::${escapeData(`${x.start !== undefined ? `${fmtTime(x.start)} to ${fmtTime(x.end ?? x.start)}: ` : ''}${x.message}`)}`);
      }
    } catch (e) {
      errors++;
      rows.push(`| \`${escapeCell(f)}\` | NOT SCREENED | | | | |`);
      console.log(`::error file=${escapeProperty(f)},title=stillfield could not screen::${escapeData(e instanceof Error ? e.message : String(e))}`);
    }
  }
  writeFileSync(sarifPath, JSON.stringify(toSarif(reports), null, 2));
  const worst = reports.reduce<Report['verdict'] | 'none'>((acc, r) => (acc === 'none' || rank(r.verdict) > rank(acc) ? r.verdict : acc), 'none');
  const summary = [
    '## Stillfield',
    '',
    files.length
      ? `Screened ${reports.length} file${reports.length === 1 ? '' : 's'} against WCAG 2.2 SC 2.3.1 (area rule \`${area}\`).`
      : 'No changed media files to screen.',
    '',
    ...(rows.length
      ? ['| File | Verdict | General flashes per second | Red flashes per second | Fast flashing area vs limit | Worst window |', '| --- | --- | --- | --- | --- | --- |', ...rows, '']
      : []),
    'A screen, not a certification and not medical advice.',
    '',
  ].join('\n');
  if (env('GITHUB_STEP_SUMMARY')) appendFileSync(env('GITHUB_STEP_SUMMARY'), summary);
  else console.log(summary);
  if (env('GITHUB_OUTPUT')) appendFileSync(env('GITHUB_OUTPUT'), `verdict=${worst}\nsarif=${sarifPath}\n`);
  if (errors) return 2;
  if (worst === 'fail' || (failOn === 'warn' && worst === 'warn')) return 1;
  return 0;
}

main().then(
  (c) => { process.exitCode = c; },
  (e) => {
    console.log(`::error title=stillfield::${escapeData(e instanceof Error ? e.message : String(e))}`);
    process.exitCode = 2;
  },
);
