// GitHub Action entry point (run by action.yml with Node 22.18 or newer, which runs TypeScript directly).
import { appendFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, extname, join, posix, resolve, sep } from 'node:path';
import type { AreaRule, NotScreened, Report } from './core/types.ts';
import { fmtTime, presentationOffsetNote } from './core/format.ts';
import { notScreenedResult, sameFile, screen, toSarif } from './node/screen.ts';
import { screenMany } from './node/screen-many.ts';
import { isApng, isLfsPointer, movingMediaSignature, parseDisplay, pngFiles } from './node/sources.ts';
import { ANIMATED_WEBP_NOT_CHECKED, isWebp, UNCERTAIN_WEBP_NOT_CHECKED, webpAnimationState } from './core/webp.ts';
import { MISNAMED_APNG_NOT_CHECKED } from './core/apng.ts';
import { GifDecoder } from './core/gif.ts';
import { NoVideoStreamError } from './node/ffmpeg.ts';
import { escapeCell, escapeData, escapeProperty } from './node/workflow.ts';

const env = (k: string, d = '') => (process.env[k] ?? d).trim();

/** Changed paths, NUL separated and unquoted (git quotes names with non ASCII bytes otherwise). */
function gitDiff(args: string[]): string[] {
  const full = ['-c', 'core.quotePath=false', 'diff', '-z', '--name-only', '--diff-filter=AMRT', ...args];
  const r = spawnSync('git', full, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${full.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

/** Fetch a commit that a shallow checkout does not have. */
function fetchCommit(sha: string, eventRepository?: string): void {
  if (spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0) return;
  const remotes = [...new Set(['origin', eventRepository].filter((x): x is string => Boolean(x)))];
  let detail = '';
  for (const remote of remotes) {
    const r = spawnSync('git', ['fetch', '--quiet', '--no-tags', '--depth=1', remote, sha], { encoding: 'utf8' });
    if (r.status === 0) return;
    detail = r.stderr.trim();
  }
  throw new Error(`The commit (${sha}) is not in the checkout and could not be fetched from ${remotes.join(' or ')}. Check out with fetch-depth: 0. ${detail}`);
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

function eventPayload(): any {
  return existsSync(env('GITHUB_EVENT_PATH')) ? JSON.parse(readFileSync(env('GITHUB_EVENT_PATH'), 'utf8')) : {};
}

function mergeCheckoutHasHead(head: string): boolean {
  const r = spawnSync('git', ['rev-parse', 'HEAD^2'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() === head;
}

/** The point where the pull request forked, not the base branch's latest commit. */
function mergeBase(base: string, head: string, baseRepository?: string, headRepository?: string): string {
  fetchCommit(base, baseRepository);
  fetchCommit(head, headRepository);
  const find = () => spawnSync('git', ['merge-base', base, head], { encoding: 'utf8' });
  let found = find();
  if (found.status === 0) return found.stdout.trim();
  let detail = found.stderr.trim();
  const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).stdout.trim() === 'true';
  if (shallow) {
    for (const [sha, repository] of [[base, baseRepository], [head, headRepository]] as const) {
      const remotes = [...new Set(['origin', repository].filter((x): x is string => Boolean(x)))];
      for (const remote of remotes) {
        const fetched = spawnSync('git', ['fetch', '--quiet', '--no-tags', '--unshallow', remote, sha], { encoding: 'utf8' });
        if (fetched.status === 0) {
          found = find();
          if (found.status === 0) return found.stdout.trim();
        }
        detail = fetched.stderr.trim() || detail;
      }
    }
  }
  throw new Error(`The merge base of ${base} and ${head} is not in the checkout and could not be fetched. Check out with fetch-depth: 0. ${detail}`);
}

/** Media files changed by this pull request or push. */
export function changedFiles(exts: Set<string>, payload = eventPayload()): string[] {
  let files: string[] = [];
  const event = env('GITHUB_EVENT_NAME');
  if (event.startsWith('pull_request')) {
    const base = payload.pull_request?.base?.sha;
    const head = payload.pull_request?.head?.sha;
    if (base && head) {
      if (mergeCheckoutHasHead(head)) {
        // The merge result already contains the base's newer changes. Its first-parent diff is exactly the PR's.
        files = gitDiff(['HEAD^1', 'HEAD']);
      } else {
        const ancestor = mergeBase(base, head, payload.pull_request.base?.repo?.clone_url, payload.pull_request.head?.repo?.clone_url);
        files = gitDiff([ancestor, head]);
      }
    } else {
      // Without event SHAs, assume actions/checkout's merge commit and its first parent.
      files = gitDiff(['HEAD^1', 'HEAD']);
    }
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

type ChangedPng = 'screen' | 'skip' | 'pointer' | 'missing' | 'link' | 'webp-animated' | 'webp-uncertain' | 'apng-misnamed';

type CommitBlob =
  | { kind: 'blob'; bytes: Buffer }
  | { kind: 'missing' }
  | { kind: 'unresolved-link' };

type CommitEntry = { mode: string; type: string; oid: string };

type BatchAnswer = { oid: string; resolve: (bytes: Buffer | null) => void };

/** One long-lived cat-file process. Objects are asked for by id, so a path is never a command or option. */
class CatFileBatch {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: BatchAnswer[] = [];
  private active: BatchAnswer | null = null;
  private buffered: Buffer = Buffer.alloc(0);
  private objectChunks: Buffer[] = [];
  private objectBytes = 0;
  private bytesNeeded: number | null = null;
  private tooLarge = false;
  private failed = false;
  private closed = false;

  constructor() {
    this.child = spawn('git', ['cat-file', '--batch']);
    this.child.stdout.on('data', (chunk: Buffer) => this.feed(chunk));
    this.child.stderr.resume();
    this.child.on('error', () => this.failAll());
    this.child.on('close', () => this.failAll());
    this.child.stdin.on('error', () => this.failAll());
  }

  get dead(): boolean {
    return this.failed;
  }

  read(oid: string): Promise<Buffer | null> {
    if (this.failed || this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.queue.push({ oid, resolve });
      this.pump();
    });
  }

  private pump(): void {
    if (this.active || this.failed || this.closed) return;
    const next = this.queue.shift();
    if (!next) return;
    this.active = next;
    this.bytesNeeded = null;
    this.tooLarge = false;
    try {
      this.child.stdin.write(`${next.oid}\n`);
    } catch {
      this.failAll();
    }
  }

  private finish(bytes: Buffer | null): void {
    const active = this.active;
    this.active = null;
    this.bytesNeeded = null;
    this.tooLarge = false;
    this.objectChunks = [];
    this.objectBytes = 0;
    active?.resolve(bytes);
    this.pump();
  }

  private feed(chunk: Buffer): void {
    if (this.failed) return;
    if (this.bytesNeeded === null) this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    else {
      if (!this.tooLarge) this.objectChunks.push(chunk);
      this.objectBytes += chunk.length;
    }
    while (this.active) {
      if (this.bytesNeeded === null) {
        const end = this.buffered.indexOf(0x0a);
        if (end < 0) return;
        const line = this.buffered.subarray(0, end).toString('utf8');
        const rest = this.buffered.subarray(end + 1);
        this.buffered = Buffer.alloc(0);
        if (/ missing$/.test(line)) {
          this.finish(null);
          continue;
        }
        const header = /^[0-9a-f]+ \S+ (\d+)$/.exec(line);
        if (!header) {
          this.failAll();
          return;
        }
        this.bytesNeeded = Number(header[1]);
        this.tooLarge = this.bytesNeeded > 256 * 1024 * 1024;
        this.objectChunks = rest.length && !this.tooLarge ? [rest] : [];
        this.objectBytes = rest.length;
      }
      const size = this.bytesNeeded;
      if (size === null || this.objectBytes < size + 1) return;
      const whole = this.tooLarge ? null : Buffer.concat(this.objectChunks, this.objectBytes);
      const bytes = whole ? whole.subarray(0, size) : null;
      this.objectChunks = [];
      this.objectBytes = 0;
      this.finish(bytes);
    }
  }

  private failAll(): void {
    if (this.failed) return;
    this.failed = true;
    const active = this.active;
    this.active = null;
    this.buffered = Buffer.alloc(0);
    this.objectChunks = [];
    this.objectBytes = 0;
    this.bytesNeeded = null;
    active?.resolve(null);
    for (const waiting of this.queue.splice(0)) waiting.resolve(null);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll();
    try {
      this.child.stdin.end();
    } catch {
      // The process is already gone.
    }
    try {
      this.child.kill();
    } catch {
      // The process is already gone.
    }
  }
}

/** The recursive tree of one commit, read once, with the object id of every entry. */
class CommitReader {
  private readonly entries = new Map<string, CommitEntry>();
  private batch: CatFileBatch | null = null;

  constructor(sha: string) {
    const tree = spawnSync('git', ['ls-tree', '-r', '-t', '-z', sha], { maxBuffer: 256 * 1024 * 1024 });
    if (tree.status !== 0) return;
    for (let at = 0; at < tree.stdout.length;) {
      const end = tree.stdout.indexOf(0, at);
      if (end < 0) break;
      const item = tree.stdout.subarray(at, end);
      at = end + 1;
      const tab = item.indexOf(9);
      const meta = /^(\d+) (\S+) ([0-9a-f]+)$/.exec(item.subarray(0, tab).toString('utf8'));
      if (!meta) continue;
      const rawPath = item.subarray(tab + 1);
      const path = rawPath.toString('utf8');
      if (!Buffer.from(path, 'utf8').equals(rawPath) || this.entries.has(path)) continue;
      this.entries.set(path, { mode: meta[1], type: meta[2], oid: meta[3] });
    }
  }

  entry(path: string): CommitEntry | null {
    return this.entries.get(path) ?? null;
  }

  blob(oid: string): Promise<Buffer | null> {
    if (!this.batch || this.batch.dead) this.batch = new CatFileBatch();
    return this.batch.read(oid);
  }

  close(): void {
    this.batch?.close();
  }
}

const commitReaders = new Map<string, CommitReader>();

function commitReader(sha: string): CommitReader {
  let reader = commitReaders.get(sha);
  if (!reader) {
    reader = new CommitReader(sha);
    commitReaders.set(sha, reader);
  }
  return reader;
}

function closeCommitReaders(): void {
  for (const reader of commitReaders.values()) reader.close();
  commitReaders.clear();
}

type ResolvedCommitPath =
  | { kind: 'path'; path: string }
  | { kind: 'missing' }
  | { kind: 'unresolved-link' };

/**
 * Resolves a repository path as a filesystem does: every component is looked at in order, so a symlink is
 * followed before a later `..` removes part of its target. Absolute targets and loops are refused.
 */
async function resolveCommitPath(reader: CommitReader, input: string, seen: ReadonlySet<string> = new Set(), throughLink = false): Promise<ResolvedCommitPath> {
  const absent = () => throughLink ? { kind: 'unresolved-link' } as const : { kind: 'missing' } as const;
  const parts = input.split('/').filter((part) => part && part !== '.');
  if (!parts.length) return absent();
  const resolved: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '..') {
      if (!resolved.length) return absent();
      resolved.pop();
      continue;
    }
    resolved.push(parts[i]);
    const currentPath = resolved.join('/');
    const entry = reader.entry(currentPath);
    if (!entry) return absent();
    if (entry.mode === '120000' && entry.type === 'blob') {
      if (seen.has(currentPath)) return { kind: 'unresolved-link' };
      const bytes = await reader.blob(entry.oid);
      const target = bytes?.toString('utf8') ?? '';
      if (!target || posix.isAbsolute(target)) return { kind: 'unresolved-link' };
      const rest = parts.slice(i + 1).join('/');
      const base = posix.dirname(currentPath);
      const nested = [base === '.' ? '' : base, target, rest].filter(Boolean).join('/');
      return resolveCommitPath(reader, nested, new Set([...seen, currentPath]), true);
    }
    const last = i === parts.length - 1;
    if ((!last && entry.type !== 'tree') || (last && entry.type !== 'blob')) return absent();
  }
  // A path that ends in `..` names a folder, never a file.
  return parts[parts.length - 1] === '..' ? absent() : { kind: 'path', path: resolved.join('/') };
}

/** Reads a blob at one path in a commit, following repository-internal symlinks only. */
async function readCommitBlob(sha: string, file: string): Promise<CommitBlob> {
  const reader = commitReader(sha);
  const resolved = await resolveCommitPath(reader, file);
  if (resolved.kind !== 'path') return resolved;
  const entry = reader.entry(resolved.path);
  const bytes = entry ? await reader.blob(entry.oid) : null;
  return bytes === null ? { kind: 'missing' } : { kind: 'blob', bytes };
}

/** In default changed-file mode a picture name counts when its bytes can move; ordinary still pictures stay out. */
async function changedPngState(file: string, eventHead?: string): Promise<ChangedPng> {
  try {
    let bytes: Buffer;
    if (eventHead) {
      const object = await readCommitBlob(eventHead, file);
      if (object.kind === 'unresolved-link') return 'link';
      if (object.kind === 'missing') return 'screen'; // Let screening itself report a file that cannot be read.
      bytes = object.bytes;
    } else {
      bytes = readFileSync(file);
    }
    if (isLfsPointer(bytes)) return 'pointer';
    const moving = movingMediaSignature(bytes);
    if (moving === 'gif') {
      try {
        const gif = new GifDecoder(bytes);
        if (gif.frameCount === 1 && (!gif.truncated || gif.missingOnlyTrailer)) return 'skip';
      } catch {
        // A GIF whose blocks cannot be counted may be moving; leave it to the decoder's own message.
      }
    }
    if (moving) return 'screen';
    if (isWebp(bytes)) {
      const state = webpAnimationState(bytes);
      if (state === 'animated') return 'webp-animated';
      if (state === 'uncertain') return 'webp-uncertain';
    }
    if (isApng(bytes)) return /\.webp$/i.test(file) ? 'apng-misnamed' : 'screen';
    return 'skip';
  } catch (e) {
    // Only a real dangling symlink stays outside the screen. Another missing file can be animated,
    // so it is warned about below rather than mistaken for a static picture.
    if (!eventHead && (e as { code?: string }).code === 'ENOENT') {
      try {
        if (lstatSync(file).isSymbolicLink()) return 'skip';
      } catch {
        // A missing regular file is warned about below.
      }
      return 'missing';
    }
    return 'screen'; // Let screening itself report a file that cannot be read.
  }
}

const PNG_LFS_POINTER_WARNING =
  'only a Git LFS pointer, so it is not known whether it is animated. Get the real file with actions/checkout "lfs: true" and "fetch-depth: 2" on a checkout that has the commit being screened.';
const PNG_MISSING_WARNING =
  'not present in the checkout, so it is not known whether it is animated. Check out the file (for a sparse checkout, include it) so it can be screened.';
const PNG_LINK_WARNING =
  'a symbolic link whose target is not a readable file in the same commit, so it is not known whether it is animated.';
const COMMIT_LINK_ERROR = 'this file is a symbolic link whose target is not a readable file in the same commit';

function checkoutHasCommit(sha: string): boolean {
  for (const rev of ['HEAD', 'HEAD^2']) {
    const r = spawnSync('git', ['rev-parse', rev], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === sha) return true;
  }
  return false;
}

/** Screen a blob from the event head without changing the user's checkout. */
async function screenFromCommit(file: string, sha: string, options: Parameters<typeof screen>[1]): Promise<Report> {
  const object = await readCommitBlob(sha, file);
  if (object.kind === 'unresolved-link') throw new Error(COMMIT_LINK_ERROR);
  if (object.kind === 'missing') throw new Error(`could not read ${file} from ${sha}`);
  const bytes = object.bytes;
  if (isLfsPointer(bytes)) {
    throw new Error(
      'this file is in Git LFS, and the checkout does not have the commit of the pull request. ' +
      'With the pull_request event, give actions/checkout "fetch-depth: 2" and "lfs: true". With pull_request_target, files in Git LFS cannot be screened',
    );
  }
  const root = mkdtempSync(join(tmpdir(), 'stillfield-action-'));
  try {
    const destination = resolve(root, file);
    if (destination === root || !destination.startsWith(root + sep)) throw new Error(`unsafe media path ${file}`);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
    const report = await screen(destination, options).catch((e: unknown) => {
      // The results name the file of the repository, not the copy in the temporary folder.
      if (e instanceof NoVideoStreamError) throw new NoVideoStreamError(`${file} has no video stream`);
      throw new Error((e instanceof Error ? e.message : String(e)).replaceAll(destination, file));
    });
    report.media.source = file;
    return report;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

const DEFAULT_EXTENSIONS = 'mp4 mov m4v webm mkv avi gif apng png webp';

async function mainRun(): Promise<number> {
  const extensions = env('INPUT_EXTENSIONS', DEFAULT_EXTENSIONS) || DEFAULT_EXTENSIONS;
  const exts = new Set(extensions.split(/[\s,]+/).filter(Boolean).map((e) => e.replace(/^\./, '').toLowerCase()));
  const patterns = env('INPUT_PATHS').split('\n').map((s) => s.trim()).filter(Boolean);
  const area = (env('INPUT_AREA', 'wcag') || 'wcag') as AreaRule;
  if (!['wcag', 'understanding', 'frame'].includes(area)) throw new Error(`area must be wcag, understanding or frame (got "${area}")`);
  const display = parseDisplay(env('INPUT_DISPLAY', 'auto') || 'auto', 'display');
  const failOn = env('INPUT_FAIL_ON', 'fail') || 'fail';
  if (!['fail', 'warn'].includes(failOn)) throw new Error(`fail-on must be fail or warn (got "${failOn}")`);
  const payload = patterns.length ? {} : eventPayload();
  let files = patterns.length ? explicitFiles(patterns) : changedFiles(exts, payload);
  const eventHead: string | undefined = !patterns.length && env('GITHUB_EVENT_NAME').startsWith('pull_request') && payload.pull_request?.base?.sha && payload.pull_request?.head?.sha
    ? payload.pull_request.head.sha
    : undefined;
  const materializeHead = eventHead && !checkoutHasCommit(eventHead) ? eventHead : undefined;
  const unscreenedChangedPngs = new Map<string, string>();
  const defaultScan = !patterns.length && extensions === DEFAULT_EXTENSIONS;
  // Extensions set by hand ask for those files by name, so everything stays as strict as it was in 0.7.2.
  if (defaultScan) {
    const kept: string[] = [];
    for (const f of files) {
      const png = /\.a?png$/i.test(f);
      const webp = /\.webp$/i.test(f);
      if (!png && !webp) {
        kept.push(f);
        continue;
      }
      const state = await changedPngState(f, materializeHead);
      if (state === 'pointer') unscreenedChangedPngs.set(f, PNG_LFS_POINTER_WARNING);
      if (state === 'missing') unscreenedChangedPngs.set(f, PNG_MISSING_WARNING);
      if (state === 'link') unscreenedChangedPngs.set(f, PNG_LINK_WARNING);
      if (state === 'apng-misnamed') unscreenedChangedPngs.set(f, MISNAMED_APNG_NOT_CHECKED);
      if (webp) {
        if (state === 'webp-animated') unscreenedChangedPngs.set(f, ANIMATED_WEBP_NOT_CHECKED);
        if (state === 'webp-uncertain') unscreenedChangedPngs.set(f, UNCERTAIN_WEBP_NOT_CHECKED);
      }
      if (state !== 'skip') kept.push(f);
    }
    files = kept;
  }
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
  const inputErrors: NotScreened[] = [];
  const rows: string[] = [];
  const offsetLines: string[] = [];
  let errors = 0;
  let quietlySkipped = 0;
  const options = { areaRule: area, display, timeline: false };
  const screened = materializeHead ? null : screenMany(files, options);
  for (const [index, f] of files.entries()) {
    const unscreenedWarning = unscreenedChangedPngs.get(f);
    if (unscreenedWarning) {
      inputErrors.push(notScreenedResult(f, unscreenedWarning, 'warning'));
      rows.push(`| \`${escapeCell(f)}\` | NOT SCREENED, ${escapeCell(unscreenedWarning)} | | | | |`);
      console.log(`::warning file=${escapeProperty(f)},title=stillfield could not screen::${escapeData(unscreenedWarning)}`);
      continue;
    }
    try {
      const r = screened ? await screened(index) : await screenFromCommit(f, materializeHead!, options);
      reports.push(r);
      const w = r.worstWindows[0];
      // a file that could not be read in full, with no failure in the part read, counts as an error, not a pass
      if (r.verdict !== 'fail' && r.reasons.some((x) => x.code === 'incomplete')) errors++;
      rows.push(
        `| \`${escapeCell(f)}\` | ${r.verdict.toUpperCase()}${r.complete ? '' : ' (not fully screened)'} | ${rate(r.general)} | ${rate(r.red)} | ${Math.round(Math.max(r.general.maxAreaRatio, r.red.maxAreaRatio) * 100)}% | ${w ? `${fmtTime(w.start)} to ${fmtTime(w.end)}` : ''} |`,
      );
      const offsetNote = presentationOffsetNote(r);
      if (w && offsetNote) offsetLines.push(`For \`${escapeCell(f)}\`, ${offsetNote.charAt(0).toLowerCase()}${offsetNote.slice(1)}`);
      console.log(`${r.verdict.toUpperCase()} ${f}`);
      for (const x of r.reasons) {
        const cmd = x.level === 'fail' ? 'error' : x.level === 'warn' ? 'warning' : 'notice';
        console.log(`::${cmd} file=${escapeProperty(f)},title=${escapeProperty(`stillfield ${x.code}`)}::${escapeData(`${x.start !== undefined ? `${fmtTime(x.start)} to ${fmtTime(x.end ?? x.start)}: ` : ''}${x.message}${x.start !== undefined && presentationOffsetNote(r) ? `\n${presentationOffsetNote(r)}` : ''}`)}`);
      }
    } catch (e) {
      if (defaultScan && /\.(?:a?png|webp)$/i.test(f) && e instanceof NoVideoStreamError) {
        quietlySkipped++;
        continue;
      }
      errors++;
      inputErrors.push(notScreenedResult(f, e instanceof Error ? e.message : String(e)));
      rows.push(`| \`${escapeCell(f)}\` | NOT SCREENED | | | | |`);
      console.log(`::error file=${escapeProperty(f)},title=stillfield could not screen::${escapeData(e instanceof Error ? e.message : String(e))}`);
    }
  }
  const worst = reports.reduce<Report['verdict'] | 'none'>((acc, r) => (acc === 'none' || rank(r.verdict) > rank(acc) ? r.verdict : acc), 'none');
  const summary = [
    '## Stillfield',
    '',
    files.length - quietlySkipped
      ? `Screened ${reports.length} file${reports.length === 1 ? '' : 's'} against WCAG 2.2 SC 2.3.1 (area rule \`${area}\`).` +
        (inputErrors.length ? ` ${inputErrors.length} file${inputErrors.length === 1 ? ' was' : 's were'} not screened.` : '')
      : 'No changed media files to screen.',
    '',
    ...(offsetLines.length ? [...offsetLines, ''] : []),
    ...(rows.length
      ? ['| File | Verdict | General flashes per second | Red flashes per second | Fast flashing area vs limit | Worst window |', '| --- | --- | --- | --- | --- | --- |', ...rows, '']
      : []),
    'A screen, not a certification and not medical advice.',
    '',
  ].join('\n');
  // A failed destination should not suppress any of the other results.
  function publish(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (e) {
      errors++;
      console.log(`::error title=stillfield::${escapeData(e instanceof Error ? e.message : String(e))}`);
      return false;
    }
  }
  const sarifWritten = publish(() => {
    mkdirSync(dirname(sarifPath), { recursive: true });
    writeFileSync(sarifPath, JSON.stringify(toSarif(reports, process.cwd(), inputErrors), null, 2));
  });
  const stepSummary = env('GITHUB_STEP_SUMMARY');
  if (stepSummary) publish(() => appendFileSync(stepSummary, summary));
  else console.log(summary);
  const output = env('GITHUB_OUTPUT');
  if (output) {
    const results = `verdict=${worst}\n` + (sarifWritten ? `sarif=${sarifPath}\n` : '');
    publish(() => appendFileSync(output, results));
  }
  if (errors) return 2;
  if (worst === 'fail' || (failOn === 'warn' && worst === 'warn')) return 1;
  return 0;
}

async function main(): Promise<number> {
  try {
    return await mainRun();
  } finally {
    closeCommitReaders();
  }
}

main().then(
  (c) => { process.exitCode = c; },
  (e) => {
    console.log(`::error title=stillfield::${escapeData(e instanceof Error ? e.message : String(e))}`);
    process.exitCode = 2;
  },
);
