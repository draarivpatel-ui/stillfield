// The Stillfield analyzer: frames in, report out. Algorithm and every threshold: SPEC.md sections 2 to 5.
import { D65_UV, DEFAULT_RED_BLACK_FLOOR } from './color.ts';
import { GridResampler } from './resample.ts';
import type {
  AnalyzerOptions,
  AreaRule,
  ChannelSummary,
  FieldMeanMeasurement,
  MediaInfo,
  Reason,
  Rect,
  Report,
  Settings,
  Timeline,
  Verdict,
  WorstWindow,
} from './types.ts';

export const VERSION = '0.7.1';

export const DISCLAIMER =
  'Stillfield screens content against the WCAG 2.2 SC 2.3.1 flash thresholds. It is not medical advice and not a ' +
  'certification. A pass means no flashing over the thresholds was found under the tested conditions; it does ' +
  'not guarantee that content cannot trigger a seizure.';

/** Thresholds (SPEC.md). */
export const GENERAL_DELTA = 0.1;
// Two Float32 endpoints in [0, 1] can lose up to one unit in the last place when subtracted.
const MIN_SPAN = GENERAL_DELTA - 2 ** -24;
export const DARK_LIMIT = 0.8;
export const RED_RATIO = 0.8;
export const RED_UV_DELTA = 0.2;
/** 7 transitions in one second is more than three flashes. */
export const FAIL_TRANSITIONS = 7;
export const LIMIT_TRANSITIONS = 6;
export const EXTENDED_TRANSITIONS = 4;
export const EXTENDED_SECONDS = 4;
export const EXTENDED_WINDOW = 5;
/** 10 degree field at the WCAG reference (Note 1), in CSS px. */
export const FIELD_W = 341;
export const FIELD_H = 256;
/** Analysis cell size in CSS px, and block size in cells for the area search. */
export const CELL_CSS = 2;
const BLOCK_CELLS = 2;
/** Mean measurement positions move by three blocks, 12 CSS px at the reference scale, and end at the far edge. */
const MEAN_STEP_BLOCKS = 3;
/** Transition history kept per cell. Rates above RING / 2 flashes per second are reported as minimums. */
const RING = 16;
const EPS = 1e-6;
const [D65_U, D65_V] = D65_UV;
/** Reason codes that mean part of the content was not screened (the report is then not complete). */
export const COVERAGE_CODES: readonly Reason['code'][] = ['incomplete', 'sample-rate', 'uncontrolled-content', 'no-frames'];
/**
 * Directions in u'v' from any other state to any saturated red more than 0.2 away: all lie between -33 and 92 degrees.
 * The farthest state in the nearest of these directions is at most 0.9 % closer than the farthest state of all, so a
 * pair can only be overlooked when it is less than 0.2019 apart.
 */
const RED_DIRS = 8;
const RED_DIR_U = new Float64Array(RED_DIRS);
const RED_DIR_V = new Float64Array(RED_DIRS);
for (let k = 0; k < RED_DIRS; k++) {
  const angle = ((-33 + ((k + 0.5) * 125) / RED_DIRS) * Math.PI) / 180;
  RED_DIR_U[k] = Math.cos(angle);
  RED_DIR_V[k] = Math.sin(angle);
}
/** Numbers kept per cell and side: u' and v' of one state for each direction. */
const RED_STATE = RED_DIRS * 2;

/** True when any state kept for the cell is more than 0.2 from (u, v). */
function farFrom(states: Float32Array, cell: number, u: number, v: number): boolean {
  const base = cell * RED_STATE;
  for (let k = 0; k < RED_STATE; k += 2) {
    const du = u - states[base + k];
    const dv = v - states[base + k + 1];
    if (du * du + dv * dv > RED_UV_DELTA * RED_UV_DELTA) return true;
  }
  return false;
}

/** Makes (u, v) the only state kept for the cell. */
function setStates(states: Float32Array, cell: number, u: number, v: number): void {
  for (let at = cell * RED_STATE, end = at + RED_STATE; at < end; at += 2) {
    states[at] = u;
    states[at + 1] = v;
  }
}

/** Keeps (u, v) in each direction where it lies farther out than the state kept there. */
function keepOutermostRed(states: Float32Array, cell: number, u: number, v: number): void {
  for (let k = 0, at = cell * RED_STATE; k < RED_DIRS; k++, at += 2) {
    if ((u - states[at]) * RED_DIR_U[k] + (v - states[at + 1]) * RED_DIR_V[k] > 0) {
      states[at] = u;
      states[at + 1] = v;
    }
  }
}

/** The same with every direction reversed, for the states that are not a saturated red. */
function keepOutermostOther(states: Float32Array, cell: number, u: number, v: number): void {
  for (let k = 0, at = cell * RED_STATE; k < RED_DIRS; k++, at += 2) {
    if ((u - states[at]) * RED_DIR_U[k] + (v - states[at + 1]) * RED_DIR_V[k] < 0) {
      states[at] = u;
      states[at + 1] = v;
    }
  }
}

export function areaLimitFor(rule: AreaRule, displayW: number, displayH: number): number {
  if (rule === 'frame') return 0.25 * displayW * displayH;
  if (rule === 'understanding') return FIELD_W * FIELD_H;
  return 0.25 * FIELD_W * FIELD_H; // 21,824
}

interface Segment {
  kind: 'general' | 'red';
  level: 'fail' | 'warn';
  code: Reason['code'];
  firstT: number;
  lastT: number;
  peakRate: number;
  peakArea: number;
  peakTime: number;
  rateIsMinimum: boolean;
  region: Rect;
}

const NO_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

/** Per channel (general or red) counting and area state. */
class Channel {
  readonly kind: 'general' | 'red';
  readonly ring: Int32Array; // frame indices of recent transitions
  readonly head: Uint8Array;
  readonly count: Uint8Array;
  readonly hist: Uint16Array; // [(level) * nBlocks + block]
  readonly levelTotal: Int32Array;
  /** Highest per cell transition count in any one second window, whatever the area. */
  peakCell = 0;
  // results
  maxRate = 0;
  maxRateMin = false;
  maxAreaOverRate = 0;
  worstTime: number | null = null;
  failSeconds = 0;
  segments: Segment[] = [];
  open: Map<string, Segment> = new Map();
  extendedQueue: { t: number; dt: number }[] = [];
  extendedSum = 0;
  nextExpiry = 0;
  extendedPeak?: { rate: number; area: number; rect: Rect; rateIsMinimum: boolean };
  /** Per block, this frame's transitions up (or to red) less those down (or from red), in cells. */
  readonly net: Int16Array;
  /** Cells that made a transition in this frame. */
  changed = 0;
  /** Whether a cell changed its level since the area search ran last. */
  moved = true;
  /** What that search found: the rate, the area at level 7 and the places of both. */
  found: { rate: number; area7: number; rect7: Rect; rateRect: Rect } = { rate: 0, area7: 0, rect7: NO_RECT, rateRect: NO_RECT };
  constructor(kind: 'general' | 'red', cells: number, blocks: number) {
    this.net = new Int16Array(blocks);
    this.kind = kind;
    this.ring = new Int32Array(cells * RING);
    this.head = new Uint8Array(cells);
    this.count = new Uint8Array(cells);
    this.hist = new Uint16Array((RING + 1) * blocks);
    this.levelTotal = new Int32Array(RING + 1);
  }
  /** Moves a cell of a block from one level to another. Cells without transitions (level 0) are not kept. */
  move(block: number, from: number, to: number): void {
    if (from === to) return;
    const blocks = this.net.length;
    if (from) {
      this.hist[from * blocks + block]--;
      this.levelTotal[from]--;
    }
    if (to) {
      this.hist[to * blocks + block]++;
      this.levelTotal[to]++;
    }
    this.moved = true;
  }
  push(cell: number, frame: number): void {
    const c = this.count[cell];
    const base = cell * RING;
    if (c < RING) {
      this.ring[base + ((this.head[cell] + c) % RING)] = frame;
      this.count[cell] = c + 1;
    } else {
      // history full: drop the oldest, keep the count saturated
      this.ring[base + this.head[cell]] = frame;
      this.head[cell] = (this.head[cell] + 1) % RING;
    }
  }
  expire(cell: number, times: Float64Array, cutoff: number): number {
    let c = this.count[cell];
    if (c === 0) return 0;
    const base = cell * RING;
    let h = this.head[cell];
    while (c > 0 && times[this.ring[base + h]] <= cutoff) {
      h = (h + 1) % RING;
      c--;
    }
    this.head[cell] = h;
    this.count[cell] = c;
    return c;
  }
  /** Frame of the oldest transition kept for a cell that has one. */
  oldest(cell: number): number {
    return this.ring[cell * RING + this.head[cell]];
  }
  /** The highest number of transitions that any cell has now. */
  maxLevel(): number {
    let k = RING;
    while (k > 0 && !this.levelTotal[k]) k--;
    return k;
  }
}

/** Warning-only count of flashes of each window as a whole, wherever in it they happen (SPEC.md section 5, step 6). */
class Windows {
  readonly history: Channel;
  /** Side of the last counted transition: 1 up, -1 down, 0 none yet. */
  readonly side: Int8Array;
  /** Area of that transition, CSS px^2. */
  readonly area: Float32Array;
  /** Windows may hold transitions of the last second until this time. */
  until = -Infinity;
  constructor(kind: 'general' | 'red', windows: number) {
    this.history = new Channel(kind, windows, 0);
    this.side = new Int8Array(windows);
    this.area = new Float32Array(windows);
  }
}

/** Makes a summed area table of a row-major grid. Position 0, 0 is zero. */
function fillIntegral(src: ArrayLike<number>, width: number, height: number, out: Float64Array): void {
  const iw = width + 1;
  out.fill(0, 0, iw);
  for (let y = 0; y < height; y++) {
    const srcRow = y * width;
    const outRow = (y + 1) * iw;
    const aboveRow = y * iw;
    let row = 0;
    out[outRow] = 0;
    for (let x = 0; x < width; x++) {
      row += src[srcRow + x];
      out[outRow + x + 1] = out[aboveRow + x + 1] + row;
    }
  }
}

/** First and last positions of a window of `size` blocks that cover one block, in a sorted position list. */
function coverBounds(positions: Int32Array, size: number, block: number): [number, number] {
  let lo = 0;
  let hi = positions.length;
  const before = block - size;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (positions[mid] > before) hi = mid;
    else lo = mid + 1;
  }
  const first = lo;
  lo = 0;
  hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (positions[mid] <= block) lo = mid + 1;
    else hi = mid;
  }
  return [first, lo - 1];
}

/**
 * Measurement-only flash count of the mean luminance of windows of one size. It never decides the WCAG result:
 * it answers whether a large part of the field itself got lighter and darker, or only details inside it did.
 */
class MeanScale {
  readonly wb: number;
  readonly hb: number;
  readonly xW: number;
  readonly yH: number;
  readonly nWin: number;
  /** Left and upper positions, ending flush with the right and lower edges. */
  private readonly xs: Int32Array;
  private readonly ys: Int32Array;
  private readonly bW: number;
  private readonly bH: number;
  /** Current window sums, changed in place by the sparse block deltas after the first frame. */
  private readonly sums: Float64Array;
  private readonly diff: Float64Array;
  private readonly coverXFirst: Int32Array;
  private readonly coverXLast: Int32Array;
  private readonly coverYFirst: Int32Array;
  private readonly coverYLast: Int32Array;
  /** Number of analysis cells in each window (edge blocks can be partial). */
  private readonly den: Float64Array;
  private readonly anchor: Float32Array;
  private readonly ext: Float32Array;
  private readonly prev: Float32Array;
  /** Last exact window sum, so a row marked dirty elsewhere need not restart the curve arithmetic. */
  private readonly raw: Float64Array;
  private readonly dir: Int8Array;
  private readonly counted: Uint8Array;
  private readonly ring: Int32Array;
  private readonly head: Uint8Array;
  private readonly count: Uint8Array;
  peakCount = 0;

  constructor(bW: number, bH: number, wb: number, hb: number, blockCells: Int32Array) {
    this.bW = bW;
    this.bH = bH;
    this.wb = Math.min(wb, bW);
    this.hb = Math.min(hb, bH);
    const maxX = bW - this.wb;
    const maxY = bH - this.hb;
    this.xW = Math.ceil(maxX / MEAN_STEP_BLOCKS) + 1;
    this.yH = Math.ceil(maxY / MEAN_STEP_BLOCKS) + 1;
    this.nWin = this.xW * this.yH;
    this.xs = new Int32Array(this.xW);
    this.ys = new Int32Array(this.yH);
    for (let px = 0; px < this.xW; px++) this.xs[px] = Math.min(px * MEAN_STEP_BLOCKS, maxX);
    for (let py = 0; py < this.yH; py++) this.ys[py] = Math.min(py * MEAN_STEP_BLOCKS, maxY);
    this.sums = new Float64Array(this.nWin);
    this.diff = new Float64Array((this.xW + 1) * (this.yH + 1));
    this.coverXFirst = new Int32Array(bW);
    this.coverXLast = new Int32Array(bW);
    this.coverYFirst = new Int32Array(bH);
    this.coverYLast = new Int32Array(bH);
    for (let bx = 0; bx < bW; bx++) {
      const [first, last] = coverBounds(this.xs, this.wb, bx);
      this.coverXFirst[bx] = first;
      this.coverXLast[bx] = last;
    }
    for (let by = 0; by < bH; by++) {
      const [first, last] = coverBounds(this.ys, this.hb, by);
      this.coverYFirst[by] = first;
      this.coverYLast[by] = last;
    }
    this.den = new Float64Array(this.nWin);
    this.anchor = new Float32Array(this.nWin);
    this.ext = new Float32Array(this.nWin);
    this.prev = new Float32Array(this.nWin);
    this.raw = new Float64Array(this.nWin);
    this.raw.fill(NaN);
    this.dir = new Int8Array(this.nWin);
    this.counted = new Uint8Array(this.nWin);
    this.ring = new Int32Array(this.nWin * RING);
    this.head = new Uint8Array(this.nWin);
    this.count = new Uint8Array(this.nWin);

    const iw = bW + 1;
    const integral = new Float64Array(iw * (bH + 1));
    fillIntegral(blockCells, bW, bH, integral);
    let i = 0;
    for (let py = 0; py < this.yH; py++) {
      const y0 = this.ys[py];
      const y1 = y0 + this.hb;
      const row0 = y0 * iw;
      const row1 = y1 * iw;
      for (let px = 0; px < this.xW; px++, i++) {
        const x0 = this.xs[px];
        const x1 = x0 + this.wb;
        this.den[i] = integral[row1 + x1] - integral[row0 + x1] - integral[row1 + x0] + integral[row0 + x0];
      }
    }
  }

  private push(cell: number, frame: number): void {
    const c = this.count[cell];
    const base = cell * RING;
    if (c < RING) {
      this.ring[base + ((this.head[cell] + c) % RING)] = frame;
      this.count[cell] = c + 1;
    } else {
      this.ring[base + this.head[cell]] = frame;
      this.head[cell] = (this.head[cell] + 1) % RING;
    }
  }

  private expire(cell: number, times: Float64Array, cutoff: number): number {
    let c = this.count[cell];
    const base = cell * RING;
    let h = this.head[cell];
    while (c > 0 && times[this.ring[base + h]] <= cutoff) {
      h = (h + 1) % RING;
      c--;
    }
    this.head[cell] = h;
    this.count[cell] = c;
    return c;
  }

  /** Follows the mean luminance curve of every measured window position with the same zigzag rule as one cell. */
  step(integral: Float64Array, integralW: number, dirtyPrefix: Int32Array, frame: number, time: number, times: Float64Array, darkLimit: number): void {
    const cutoff = time - 1 + EPS;
    const { anchor: A, ext: E, prev: P, dir: D, counted: C, den } = this;
    let i = 0;
    for (let py = 0; py < this.yH; py++) {
      const y0 = this.ys[py];
      const y1 = y0 + this.hb;
      const row0 = y0 * integralW;
      const row1 = y1 * integralW;
      const rowDirty = dirtyPrefix[y1] !== dirtyPrefix[y0];
      if (!rowDirty) {
        for (let px = 0; px < this.xW; px++, i++) {
          const c = this.count[i] ? this.expire(i, times, cutoff) : 0;
          if (c > this.peakCount) this.peakCount = c;
        }
        continue;
      }
      for (let px = 0; px < this.xW; px++, i++) {
        const x0 = this.xs[px];
        const x1 = x0 + this.wb;
        let c = this.count[i] ? this.expire(i, times, cutoff) : 0;
        const sum = integral[row1 + x1] - integral[row0 + x1] - integral[row1 + x0] + integral[row0 + x0];
        this.sums[i] = sum;
        if (sum === this.raw[i]) {
          if (c > this.peakCount) this.peakCount = c;
          continue;
        }
        this.raw[i] = sum;
        const v = sum / den[i];
        if (frame === 0) {
          A[i] = v;
          E[i] = v;
          D[i] = 0;
          C[i] = 0;
        } else if (v !== P[i]) {
          let d = D[i];
          if (d === 0) {
            if (v < A[i]) A[i] = v;
            if (v > E[i]) E[i] = v;
            if (E[i] - A[i] >= MIN_SPAN) {
              if (v >= E[i]) {
                d = D[i] = 1;
              } else {
                d = D[i] = -1;
                const hi = E[i];
                E[i] = A[i];
                A[i] = hi;
              }
              C[i] = 0;
            }
          } else if (d === 1) {
            if (v > E[i]) E[i] = v;
            else if (E[i] - v >= MIN_SPAN) {
              A[i] = E[i];
              E[i] = v;
              d = D[i] = -1;
              C[i] = 0;
            }
          } else {
            if (v < E[i]) E[i] = v;
            else if (v - E[i] >= MIN_SPAN) {
              A[i] = E[i];
              E[i] = v;
              d = D[i] = 1;
              C[i] = 0;
            }
          }
          if (d !== 0 && C[i] === 0) {
            const span = d === 1 ? E[i] - A[i] : A[i] - E[i];
            const darker = d === 1 ? A[i] : E[i];
            if (span >= MIN_SPAN && darker < darkLimit) {
              C[i] = 1;
              this.push(i, frame);
              c = this.count[i];
            }
          }
        }
        P[i] = v;
        if (c > this.peakCount) this.peakCount = c;
      }
    }
  }

  /** Applies sparse block deltas to the kept window sums, then follows the same mean curves. */
  stepSparse(blocks: Int32Array, deltas: Float64Array, n: number, frame: number, time: number, times: Float64Array, darkLimit: number): void {
    const cutoff = time - 1 + EPS;
    const { anchor: A, ext: E, prev: P, dir: D, counted: C, den, sums, diff } = this;
    const xW = this.xW;
    const w1 = xW + 1;
    diff.fill(0);
    for (let u = 0; u < n; u++) {
      const block = blocks[u];
      const bx = block % this.bW;
      const by = (block / this.bW) | 0;
      const xa = this.coverXFirst[bx];
      const xb = this.coverXLast[bx] + 1;
      const ya = this.coverYFirst[by];
      const yb = this.coverYLast[by] + 1;
      const delta = deltas[u];
      diff[ya * w1 + xa] += delta;
      diff[ya * w1 + xb] -= delta;
      diff[yb * w1 + xa] -= delta;
      diff[yb * w1 + xb] += delta;
    }
    let i = 0;
    for (let py = 0; py < this.yH; py++) {
      for (let px = 0; px < xW; px++, i++) {
        const at = py * w1 + px;
        let dsum = diff[at];
        if (py > 0) dsum += diff[at - w1];
        if (px > 0) dsum += diff[at - 1];
        if (py > 0 && px > 0) dsum -= diff[at - w1 - 1];
        diff[at] = dsum;
        let c = this.count[i] ? this.expire(i, times, cutoff) : 0;
        if (dsum !== 0) {
          const sum = sums[i] + dsum;
          sums[i] = sum;
          const v = sum / den[i];
          if (frame === 0) {
            A[i] = v;
            E[i] = v;
            D[i] = 0;
            C[i] = 0;
          } else if (v !== P[i]) {
            let d = D[i];
            if (d === 0) {
              if (v < A[i]) A[i] = v;
              if (v > E[i]) E[i] = v;
              if (E[i] - A[i] >= MIN_SPAN) {
                if (v >= E[i]) {
                  d = D[i] = 1;
                } else {
                  d = D[i] = -1;
                  const hi = E[i];
                  E[i] = A[i];
                  A[i] = hi;
                }
                C[i] = 0;
              }
            } else if (d === 1) {
              if (v > E[i]) E[i] = v;
              else if (E[i] - v >= MIN_SPAN) {
                A[i] = E[i];
                E[i] = v;
                d = D[i] = -1;
                C[i] = 0;
              }
            } else {
              if (v < E[i]) E[i] = v;
              else if (v - E[i] >= MIN_SPAN) {
                A[i] = E[i];
                E[i] = v;
                d = D[i] = 1;
                C[i] = 0;
              }
            }
            if (d !== 0 && C[i] === 0) {
              const span = d === 1 ? E[i] - A[i] : A[i] - E[i];
              const darker = d === 1 ? A[i] : E[i];
              if (span >= MIN_SPAN && darker < darkLimit) {
                C[i] = 1;
                this.push(i, frame);
                c = this.count[i];
              }
            }
          }
          P[i] = v;
        }
        if (c > this.peakCount) this.peakCount = c;
      }
    }
  }
}

export class FlashAnalyzer {
  readonly opts: Required<Omit<AnalyzerOptions, 'media' | 'areaLimit'>> & { media?: Partial<MediaInfo> };
  readonly gridW: number;
  readonly gridH: number;
  readonly cellArea: number;
  readonly cellCssW: number;
  readonly cellCssH: number;
  readonly areaLimit: number;
  readonly windowCss: { width: number; height: number };
  private resampler: GridResampler;
  private previousFloor = NaN;
  private previousDarkLimit = NaN;
  private nCells: number;
  private bW: number;
  private bH: number;
  private winBW: number;
  private winBH: number;
  private sat: Int32Array;
  private cum: Int32Array;
  /** Linear luminance summed into each 2 x 2 cell block for the window mean measurement. */
  private lumBlocks: Float64Array;
  /** Summed area table of `lumBlocks`, shared by the whole-field and quarter-field measurements. */
  private lumIntegral: Float64Array;
  /** Block rows whose luminance sums can differ from the preceding frame. */
  private meanDirtyRows: Uint8Array;
  /** Number of dirty block rows up to each row, for quick window tests. */
  private meanDirtyPrefix: Int32Array;
  /** Block columns with a changed pair in the block row now being read. */
  private meanDirtyCols: Uint8Array;
  private meanDirtyColList: Int32Array;
  /** Blocks whose summed luminance changed in this frame, with the exact change for window sums. */
  private meanUpdateBlocks: Int32Array;
  private meanUpdateDeltas: Float64Array;
  private meanUpdateCount = 0;
  /** Number of analysis cells in each block (edge blocks can be partial). */
  private blockCells: Int32Array;
  private meanField?: MeanScale;
  private meanQuarter?: MeanScale;
  private meanSameScale = true;
  /** For each row of cells the frame of its oldest transition: until that is a second old, time changes nothing. */
  private oldestInRow: Float64Array;
  /** Sum of the luminance of all cells before each row, of the preceding frame. */
  private lumBefore: Float64Array;
  // luminance zigzag state
  private lAnchor: Float32Array;
  private lExt: Float32Array;
  private lDir: Int8Array;
  private lCounted: Uint8Array;
  // red state: the outermost saturated reds and the outermost other states since the last counted transition, one per
  // direction (see RED_DIRS), the side of that transition (0 none, 1 red, 2 other) and the colour of the last frame
  private rReds: Float32Array;
  private rHasRed: Uint8Array;
  private rOthers: Float32Array;
  private rHasOth: Uint8Array;
  private rSide: Uint8Array;
  private rLast: Float32Array;
  private readonly doRed: boolean;
  private general: Channel;
  private red: Channel;
  private generalWindows: Windows;
  private redWindows: Windows;
  private times: Float64Array = new Float64Array(1024);
  private frame = 0;
  private lastT = -Infinity;
  private failSeconds = 0;
  private notes: string[] = [];
  private extra: Reason[] = [];
  private tl: Timeline;
  private perSecond = new Map<number, { general: number; red: number }>();
  private finished: Report | null = null;
  /** Summary of the most recent frame: deciding rates and level 7 areas, plus the warning-only whole-field count. */
  last = {
    t: 0,
    generalRate: 0,
    redRate: 0,
    generalArea: 0,
    redArea: 0,
    generalSpatialRate: 0,
    redSpatialRate: 0,
    generalSpatialArea: 0,
    redSpatialArea: 0,
  };

  constructor(options: AnalyzerOptions, measureFieldMean = true) {
    const width = Math.floor(options.width);
    const height = Math.floor(options.height);
    if (!(width > 0 && height > 0)) throw new Error('width and height must be positive');
    const format = options.format ?? 'rgba';
    const displayWidth = options.displayWidth ?? width;
    const displayHeight = options.displayHeight ?? height;
    if (!(displayWidth > 0 && displayHeight > 0)) throw new Error('display size must be positive');
    this.opts = {
      width,
      height,
      format,
      displayWidth,
      displayHeight,
      fps: options.fps ?? 30,
      areaRule: options.areaRule ?? 'wcag',
      redBlackFloor: options.redBlackFloor ?? DEFAULT_RED_BLACK_FLOOR,
      darkLimit: options.darkLimit ?? DARK_LIMIT,
      timeline: options.timeline ?? true,
      sampled: options.sampled ?? true,
      media: options.media,
    };
    // JavaScript callers can supply values outside the TypeScript unions. In particular,
    // comparisons against a NaN threshold are always false and can turn a failure into a pass.
    const { areaRule, fps, redBlackFloor, darkLimit } = this.opts;
    if (!['rgba', 'rgb', 'luminance'].includes(format)) throw new Error('format must be rgba, rgb or luminance');
    if (!['wcag', 'understanding', 'frame'].includes(areaRule)) throw new Error('areaRule must be wcag, understanding or frame');
    if (!Number.isFinite(fps) || fps <= 0) throw new Error('fps must be a positive finite number');
    if (!Number.isFinite(redBlackFloor) || redBlackFloor < 0) throw new Error('redBlackFloor must be finite and nonnegative');
    // The HDR pass uses Infinity to include changes at every brightness.
    if (typeof darkLimit !== 'number' || !(darkLimit >= 0)) throw new Error('darkLimit must be nonnegative');
    this.areaLimit = options.areaLimit ?? areaLimitFor(areaRule, displayWidth, displayHeight);
    if (!Number.isFinite(this.areaLimit) || this.areaLimit <= 0) throw new Error('areaLimit must be a positive finite number');
    this.gridW = Math.max(1, Math.ceil(displayWidth / CELL_CSS));
    this.gridH = Math.max(1, Math.ceil(displayHeight / CELL_CSS));
    this.cellCssW = displayWidth / this.gridW;
    this.cellCssH = displayHeight / this.gridH;
    this.cellArea = this.cellCssW * this.cellCssH;
    this.nCells = this.gridW * this.gridH;
    this.resampler = new GridResampler(width, height, this.gridW, this.gridH, format);
    this.bW = Math.ceil(this.gridW / BLOCK_CELLS);
    this.bH = Math.ceil(this.gridH / BLOCK_CELLS);
    const blockCssW = this.cellCssW * BLOCK_CELLS;
    const blockCssH = this.cellCssH * BLOCK_CELLS;
    if (this.opts.areaRule === 'frame') {
      this.winBW = this.bW;
      this.winBH = this.bH;
    } else {
      // rounded up to whole blocks, so the search window is never smaller than the field (conservative)
      this.winBW = Math.min(this.bW, Math.max(1, Math.ceil(FIELD_W / blockCssW - 1e-9)));
      this.winBH = Math.min(this.bH, Math.max(1, Math.ceil(FIELD_H / blockCssH - 1e-9)));
    }
    this.windowCss = {
      width: Math.min(displayWidth, this.winBW * blockCssW),
      height: Math.min(displayHeight, this.winBH * blockCssH),
    };
    const nBlocks = this.bW * this.bH;
    this.sat = new Int32Array((this.bW + 1) * (this.bH + 1));
    this.cum = new Int32Array(nBlocks);
    this.lumBlocks = new Float64Array(nBlocks);
    this.lumIntegral = new Float64Array((this.bW + 1) * (this.bH + 1));
    this.meanDirtyRows = new Uint8Array(this.bH);
    this.meanDirtyPrefix = new Int32Array(this.bH + 1);
    this.meanDirtyCols = new Uint8Array(this.bW);
    this.meanDirtyColList = new Int32Array(this.bW);
    this.meanUpdateBlocks = new Int32Array(nBlocks);
    this.meanUpdateDeltas = new Float64Array(nBlocks);
    this.blockCells = new Int32Array(nBlocks);
    for (let by = 0; by < this.bH; by++) {
      const ch = Math.min(BLOCK_CELLS, this.gridH - by * BLOCK_CELLS);
      for (let bx = 0; bx < this.bW; bx++) {
        const cw = Math.min(BLOCK_CELLS, this.gridW - bx * BLOCK_CELLS);
        this.blockCells[by * this.bW + bx] = cw * ch;
      }
    }
    if (measureFieldMean) {
      this.meanField = new MeanScale(this.bW, this.bH, this.winBW, this.winBH, this.blockCells);
      const qbw = Math.max(1, Math.ceil(this.winBW / 2));
      const qbh = Math.max(1, Math.ceil(this.winBH / 2));
      this.meanSameScale = qbw === this.winBW && qbh === this.winBH;
      this.meanQuarter = this.meanSameScale
        ? this.meanField
        : new MeanScale(this.bW, this.bH, qbw, qbh, this.blockCells);
    }
    this.oldestInRow = new Float64Array(this.gridH).fill(Infinity);
    this.lumBefore = new Float64Array(this.gridH + 1);
    const n = this.nCells;
    this.lAnchor = new Float32Array(n);
    this.lExt = new Float32Array(n);
    this.lDir = new Int8Array(n);
    this.lCounted = new Uint8Array(n);
    this.doRed = format !== 'luminance';
    const rn = this.doRed ? n : 0;
    this.rReds = new Float32Array(rn * RED_STATE);
    this.rHasRed = new Uint8Array(rn);
    this.rOthers = new Float32Array(rn * RED_STATE);
    this.rHasOth = new Uint8Array(rn);
    this.rSide = new Uint8Array(rn);
    this.rLast = new Float32Array(rn * 2);
    this.general = new Channel('general', n, nBlocks);
    this.red = new Channel('red', this.doRed ? n : 0, this.doRed ? nBlocks : 0);
    const nWindows = (this.bW - this.winBW + 1) * (this.bH - this.winBH + 1);
    this.generalWindows = new Windows('general', nWindows);
    this.redWindows = new Windows('red', this.doRed ? nWindows : 0);
    this.tl = { t: [], generalFlashes: [], redFlashes: [], generalArea: [], redArea: [], meanLuminance: [] };
    if (!this.doRed) this.notes.push('Luminance only input: red flashes were not checked.');
  }

  /** Rebuilds only the blocks with a changed pair after one block row of cells has been read. */
  private finishMeanBlockRow(y: number, dirtyColCount: number, frame: number): void {
    const { bW, gridH: gH } = this;
    const br = (y / BLOCK_CELLS) | 0;
    const firstY = br * BLOCK_CELLS;
    const rowsInBlock = Math.min(BLOCK_CELLS, gH - firstY);
    const blockRow = br * bW;
    if (dirtyColCount) this.meanDirtyRows[br] = 1;
    const L = this.resampler.L;
    for (let d = 0; d < dirtyColCount; d++) {
      const bx = this.meanDirtyColList[d];
      const cw = Math.min(BLOCK_CELLS, this.gridW - bx * BLOCK_CELLS);
      let sum = 0;
      for (let rr = 0; rr < rowsInBlock; rr++) {
        const cell = (firstY + rr) * this.gridW + bx * BLOCK_CELLS;
        let pair = L[cell];
        if (cw > 1) pair += L[cell + 1];
        sum += pair;
      }
      const block = blockRow + bx;
      if (frame !== 0) {
        const delta = sum - this.lumBlocks[block];
        if (delta !== 0) {
          const u = this.meanUpdateCount++;
          this.meanUpdateBlocks[u] = block;
          this.meanUpdateDeltas[u] = delta;
        }
      }
      this.lumBlocks[block] = sum;
      this.meanDirtyCols[bx] = 0;
    }
  }

  /**
   * Adds a reason found outside the analyzer (by the source that produced the frames), for example that decoding
   * stopped early or that part of a page could not be controlled. Call before finish(). A `warn` reason makes the
   * verdict at least `warn`; a coverage reason (COVERAGE_CODES) also marks the report as not complete.
   */
  addReason(r: Reason): void {
    if (this.finished) throw new Error('analyzer already finished');
    // a reason that says part of the content was not screened is at least a warning, so a report that is not
    // complete never reads as a plain pass
    this.extra.push(COVERAGE_CODES.includes(r.code) && r.level === 'info' ? { ...r, level: 'warn' } : r);
  }

  /** Number of frames pushed so far. */
  get frames(): number {
    return this.frame;
  }

  /** Whether general flashes were over the rule so far. */
  get generalFails(): boolean {
    return this.general.segments.some((s) => s.level === 'fail');
  }

  /** Per cell transition counts in the last second for the most recent frame (used by the reduced flash filter). */
  cellCounts(): { general: Uint8Array; red: Uint8Array; gridW: number; gridH: number; cellCssW: number; cellCssH: number } {
    return {
      general: this.general.count,
      red: this.red.count,
      gridW: this.gridW,
      gridH: this.gridH,
      cellCssW: this.cellCssW,
      cellCssH: this.cellCssH,
    };
  }

  /**
   * Adds one frame. `t` is its presentation time in seconds; omit it to use frame index / fps.
   * Frames must arrive in time order.
   */
  push(data: ArrayLike<number>, t?: number): void {
    if (this.finished) throw new Error('analyzer already finished');
    let time = t ?? this.frame / this.opts.fps;
    if (!Number.isFinite(time)) throw new Error('frame time must be a finite number');
    // A short frame can throw. Only advance the clock and frame count after accepting its data.
    this.resampler.run(data);
    if (time <= this.lastT) {
      if (!this.notes.includes('Some frames had non increasing timestamps; they were nudged forward.')) {
        this.notes.push('Some frames had non increasing timestamps; they were nudged forward.');
      }
      time = this.lastT + 1e-4;
    }
    const prevT = this.lastT;
    this.lastT = time;
    const f = this.frame++;
    if (f >= this.times.length) {
      const grown = new Float64Array(this.times.length * 2);
      grown.set(this.times);
      this.times = grown;
    }
    this.times[f] = time;

    const { L, R, G, B } = this.resampler;
    const n = this.nCells;
    const cutoff = time - 1 + EPS;
    const gen = this.general;
    const red = this.red;
    const doRed = this.doRed;
    const floor = this.opts.redBlackFloor;
    const darkLimit = this.opts.darkLimit;
    const sameLimits = floor === this.previousFloor && darkLimit === this.previousDarkLimit;
    const unchanged = sameLimits ? this.resampler.unchanged : null;
    const unchangedRows = sameLimits ? this.resampler.unchangedRows : null;
    this.previousFloor = floor;
    this.previousDarkLimit = darkLimit;
    const { times, oldestInRow, lumBefore, gridW: gW, gridH: gH, bW } = this;
    const { lAnchor: lA, lExt: lE, lDir: lD, lCounted: lC } = this;
    const { rReds, rHasRed, rOthers, rHasOth, rSide, rLast } = this;
    const genCount = gen.count;
    const redCount = red.count;
    this.extendThrough(prevT, time);
    this.meanUpdateCount = 0;
    const pixelRows = this.resampler.unchangedRows;
    let rebuildBlockRow = true;
    let dirtyColCount = 0;
    let lumSum = 0;
    for (let y = 0, i = 0; y < gH; y++) {
      const blockRow = ((y / BLOCK_CELLS) | 0) * bW;
      if (y % BLOCK_CELLS === 0) {
        rebuildBlockRow = true;
        if (pixelRows) {
          let still = true;
          for (let yy = y, end = Math.min(gH, y + BLOCK_CELLS); yy < end; yy++) if (!pixelRows[yy]) still = false;
          rebuildBlockRow = !still;
        }
        this.meanDirtyRows[(y / BLOCK_CELLS) | 0] = 0;
        dirtyColCount = 0;
      }
      // Nothing in this row can change: the same picture, and no transition that is a second old by now. Its luminance
      // is added cell by cell all the same, unless the sum starts from the same number as in the preceding frame.
      if (unchangedRows && unchangedRows[y] && !(oldestInRow[y] < f && times[oldestInRow[y]] <= cutoff)) {
        if (lumSum === lumBefore[y]) {
          lumSum = lumBefore[y + 1];
          i += gW;
        } else {
          lumBefore[y] = lumSum;
          for (const end = i + gW; i < end; i++) lumSum += L[i];
        }
        if (rebuildBlockRow && (y % BLOCK_CELLS === BLOCK_CELLS - 1 || y + 1 === gH)) this.finishMeanBlockRow(y, dirtyColCount, f);
        continue;
      }
      lumBefore[y] = lumSum;
      let oldest = Infinity;
      for (let x = 0; x < gW; x++, i++) {
        const v = L[i];
        lumSum += v;
        const blockX = (x / BLOCK_CELLS) | 0;
        const block = blockRow + blockX;
        if ((x & 1) !== 0 && rebuildBlockRow) {
          if (unchanged === null || unchanged[i - 1] !== 1 || unchanged[i] !== 1) {
            if (this.meanDirtyCols[blockX] === 0) {
              this.meanDirtyCols[blockX] = 1;
              this.meanDirtyColList[dirtyColCount++] = blockX;
            }
          }
        }
        // A repeated colour cannot start a leg or extend an extreme of brightness or colour, so only the age of what
        // was counted before matters.
        // A hold can empty the red history before its last side has been reset.
        const same = unchanged !== null && unchanged[i] === 1;
        if (same && !genCount[i] && !redCount[i] && !rSide[i]) continue;
        const genBefore = genCount[i];
        // ---- general flash: zigzag with onset counting
        if (f === 0) {
          lA[i] = v; // lowest so far while direction unknown
          lE[i] = v; // highest so far
          lD[i] = 0;
          lC[i] = 0;
        } else if (!same) {
          let d = lD[i];
          const ext = lE[i];
          if (d === 0) {
            if (v < lA[i]) lA[i] = v;
            if (v > ext) lE[i] = v;
            if (lE[i] - lA[i] >= MIN_SPAN) {
              if (v >= lE[i]) {
                d = lD[i] = 1; // rising from the low
              } else {
                d = lD[i] = -1; // falling from the high
                const hi = lE[i];
                lE[i] = lA[i];
                lA[i] = hi;
              }
              lC[i] = 0;
            }
          } else if (d === 1) {
            if (v > ext) lE[i] = v;
            else if (ext - v >= MIN_SPAN) {
              lA[i] = ext;
              lE[i] = v;
              d = lD[i] = -1;
              lC[i] = 0;
            }
          } else {
            if (v < ext) lE[i] = v;
            else if (v - ext >= MIN_SPAN) {
              lA[i] = ext;
              lE[i] = v;
              d = lD[i] = 1;
              lC[i] = 0;
            }
          }
          if (d !== 0 && lC[i] === 0) {
            const span = d === 1 ? lE[i] - lA[i] : lA[i] - lE[i];
            const darker = d === 1 ? lA[i] : lE[i];
            if (span >= MIN_SPAN && darker < darkLimit) {
              lC[i] = 1;
              gen.push(i, f);
              gen.net[block] += d;
              gen.changed++;
            }
          }
        }
        if (genCount[i]) {
          if (gen.expire(i, times, cutoff)) oldest = Math.min(oldest, gen.oldest(i));
          gen.move(block, genBefore, genCount[i]);
        }

        // ---- red flash: anchor state, WCAG 2.2 working definition
        if (!doRed) continue;
        // A red transition (WCAG 2.2 working definition): a move of more than 0.2 in u'v' between a saturated red
        // state and another state. It is counted when the colour is far enough from any state of the other side seen
        // since the last counted transition, and the counted transitions swap sides. One remembered colour per side
        // is not enough: an old extreme hides later flashes between two new colours, and a new one forgets a peak
        // when a single frame dips across the 0.8 line.
        const redBefore = redCount[i];
        if (rSide[i] && !red.expire(i, times, cutoff)) rSide[i] = 0;
        if (!same) {
          const r = R[i];
          const g = G[i];
          const b = B[i];
          const s = r + g + b;
          let u: number;
          let w: number;
          let isRed = false;
          if (s <= 0 || s < floor) {
            u = D65_U;
            w = D65_V;
          } else {
            const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
            const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
            const Z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
            const den = X + 15 * Y + 3 * Z;
            u = den > 0 ? (4 * X) / den : D65_U;
            w = den > 0 ? (9 * Y) / den : D65_V;
            isRed = r / s >= RED_RATIO;
          }
          // the states are kept as 32 bit numbers, so compare the same
          u = Math.fround(u);
          w = Math.fround(w);
          const hasOwn = isRed ? rHasRed : rHasOth;
          if (!hasOwn[i] || u !== rLast[2 * i] || w !== rLast[2 * i + 1]) {
            rLast[2 * i] = u;
            rLast[2 * i + 1] = w;
            const hasOther = isRed ? rHasOth : rHasRed;
            const side = isRed ? 1 : 2;
            if (hasOther[i] && rSide[i] !== side && farFrom(isRed ? rOthers : rReds, i, u, w)) {
              red.push(i, f);
              red.net[block] += isRed ? 1 : -1;
              red.changed++;
              rSide[i] = side;
              hasOther[i] = 0;
              hasOwn[i] = 0;
            }
            if (!hasOwn[i]) setStates(isRed ? rReds : rOthers, i, u, w);
            else if (isRed) keepOutermostRed(rReds, i, u, w);
            else keepOutermostOther(rOthers, i, u, w);
            hasOwn[i] = 1;
          }
        }
        if (redCount[i] && red.expire(i, times, cutoff)) oldest = Math.min(oldest, red.oldest(i));
        red.move(block, redBefore, redCount[i]);
      }
      if ((gW & 1) !== 0 && rebuildBlockRow) {
        const blockX = (gW - 1) >> 1;
        if (unchanged === null || unchanged[i - 1] !== 1) {
          if (this.meanDirtyCols[blockX] === 0) {
            this.meanDirtyCols[blockX] = 1;
            this.meanDirtyColList[dirtyColCount++] = blockX;
          }
        }
      }
      if (rebuildBlockRow && (y % BLOCK_CELLS === BLOCK_CELLS - 1 || y + 1 === gH)) this.finishMeanBlockRow(y, dirtyColCount, f);
      oldestInRow[y] = oldest;
    }
    lumBefore[gH] = lumSum;

    const frameIndex = f;
    if (this.meanField) {
      if (frameIndex === 0 || this.meanUpdateCount * 4 > bW * this.bH) {
        const dirtyRows = this.meanDirtyRows;
        const dirtyPrefix = this.meanDirtyPrefix;
        dirtyPrefix[0] = 0;
        for (let by = 0; by < this.bH; by++) dirtyPrefix[by + 1] = dirtyPrefix[by] + dirtyRows[by];
        fillIntegral(this.lumBlocks, bW, this.bH, this.lumIntegral);
        this.meanField.step(this.lumIntegral, bW + 1, dirtyPrefix, frameIndex, time, times, darkLimit);
        if (!this.meanSameScale) this.meanQuarter?.step(this.lumIntegral, bW + 1, dirtyPrefix, frameIndex, time, times, darkLimit);
      } else {
        this.meanField.stepSparse(this.meanUpdateBlocks, this.meanUpdateDeltas, this.meanUpdateCount, frameIndex, time, times, darkLimit);
        if (!this.meanSameScale) this.meanQuarter?.stepSparse(this.meanUpdateBlocks, this.meanUpdateDeltas, this.meanUpdateCount, frameIndex, time, times, darkLimit);
      }
    }

    gen.peakCell = Math.max(gen.peakCell, gen.maxLevel());
    red.peakCell = Math.max(red.peakCell, red.maxLevel());
    const g = this.evaluate(gen, this.generalWindows, time);
    const r = doRed ? this.evaluate(red, this.redWindows, time) : { rate: 0, area7: 0, spatialRate: 0, spatialArea: 0 };
    this.last = {
      t: time,
      generalRate: g.rate,
      redRate: r.rate,
      generalArea: g.area7,
      redArea: r.area7,
      generalSpatialRate: g.spatialRate,
      redSpatialRate: r.spatialRate,
      generalSpatialArea: g.spatialArea,
      redSpatialArea: r.spatialArea,
    };
    if (this.opts.timeline) {
      this.tl.t.push(round(time, 4));
      this.tl.generalFlashes.push(g.rate / 2);
      this.tl.redFlashes.push(r.rate / 2);
      this.tl.generalArea.push(Math.round(g.area7));
      this.tl.redArea.push(Math.round(r.area7));
      this.tl.meanLuminance.push(round(lumSum / n, 4));
    }
    const sec = Math.floor(time + EPS);
    const ps = this.perSecond.get(sec) ?? { general: 0, red: 0 };
    ps.general = Math.max(ps.general, g.rate / 2);
    ps.red = Math.max(ps.red, r.rate / 2);
    this.perSecond.set(sec, ps);
  }

  /** Fills the summed area table from one value per block. */
  private sumBlocks(values: ArrayLike<number>): void {
    const { bW, bH, sat } = this;
    const W1 = bW + 1;
    for (let y = 0; y < bH; y++) {
      let row = 0;
      const o = (y + 1) * W1;
      const p = y * W1;
      for (let x = 0; x < bW; x++) {
        row += values[y * bW + x];
        sat[o + x + 1] = sat[p + x + 1] + row;
      }
    }
  }

  /** Sum of the block values in the window at block (x, y). */
  private windowSum(x: number, y: number): number {
    const { sat, winBW, winBH } = this;
    const W1 = this.bW + 1;
    return sat[(y + winBH) * W1 + x + winBW] - sat[y * W1 + x + winBW] - sat[(y + winBH) * W1 + x] + sat[y * W1 + x];
  }

  // Divide once after counting cells. Rounding each cell's width and height first
  // can put exactly a quarter of an odd-sized display just above the frame limit.
  private areaForCells(count: number): number {
    return (count * this.opts.displayWidth * this.opts.displayHeight) / this.nCells;
  }

  /** Largest window area of cells with count >= level; fills `best` with its block position. */
  private windowMax(best: { x: number; y: number }, counts: Uint8Array, level: number, total: number): number {
    this.sumBlocks(this.cum);
    const { sat, bW, bH, winBW, winBH, gridW, gridH } = this;
    let max = -1;
    // The first of the largest windows counts, so the search can end at one that holds every cell.
    for (let y = 0; y + winBH <= bH && max < total; y++) {
      const top = y * (bW + 1);
      const bottom = top + winBH * (bW + 1);
      for (let x = 0; x + winBW <= bW; x++) {
        const s = sat[bottom + x + winBW] - sat[top + x + winBW] - sat[bottom + x] + sat[top + x];
        if (s > max) {
          max = s;
          best.x = x;
          best.y = y;
        }
      }
    }
    // A field starting between block rows or columns can include both
    // edges of a flash that no block-aligned field contains. Refine at
    // cell spacing when that can change the rate or the reported area.
    const width = Math.min(gridW, winBW * BLOCK_CELLS);
    const height = Math.min(gridH, winBH * BLOCK_CELLS);
    // Shifting by one cell adds at most one row and one column.
    const couldCross = this.areaForCells(max) <= this.areaLimit && this.areaForCells(max + width + height) > this.areaLimit;
    if (max < total && max < width * height && (level === FAIL_TRANSITIONS || couldCross)) {
      const columns = new Int32Array(gridW);
      for (let y = 0; y < gridH; y++) {
        let sum = 0;
        for (let x = 0; x < gridW; x++) {
          if (counts[y * gridW + x] >= level) columns[x]++;
          if (y >= height && counts[(y - height) * gridW + x] >= level) columns[x]--;
          if (y + 1 < height) continue;
          sum += columns[x];
          if (x >= width) sum -= columns[x - width];
          if (x + 1 >= width && sum > max) {
            max = sum;
            best.x = (x + 1 - width) / BLOCK_CELLS;
            best.y = (y + 1 - height) / BLOCK_CELLS;
          }
        }
      }
    }
    return this.areaForCells(max);
  }

  /**
   * Counts the flashes of whole windows for the spatial warning. A window makes a transition when more of its area
   * goes up than down in one frame, or the other way round, by more than the limit, and the last one went the other
   * way. Taking the difference keeps things that only move out of it: they brighten about as much as they darken.
   * Equal simultaneous opposite areas cancel, so adjacent counterphase handovers are not noticed.
   */
  private windowRate(ch: Channel, win: Windows, time: number): { rate: number; area: number; x: number; y: number } {
    const out = { rate: 0, area: 0, x: 0, y: 0 };
    const limit = this.areaLimit;
    const f = this.frame - 1;
    const crossing = this.areaForCells(ch.changed) > limit;
    if (crossing) {
      this.sumBlocks(ch.net);
      win.until = time + 1;
    }
    if (ch.changed) ch.net.fill(0);
    ch.changed = 0;
    if (time >= win.until) return out;
    const cutoff = time - 1 + EPS;
    for (let y = 0, w = 0; y + this.winBH <= this.bH; y++) {
      for (let x = 0; x + this.winBW <= this.bW; x++, w++) {
        if (crossing) {
          const net = this.areaForCells(this.windowSum(x, y));
          const side = net > limit ? 1 : net < -limit ? -1 : 0;
          if (side !== 0 && side !== win.side[w]) {
            win.history.push(w, f);
            win.side[w] = side;
            win.area[w] = Math.abs(net);
          }
        }
        const rate = win.history.expire(w, this.times, cutoff);
        if (rate > out.rate || (rate === out.rate && rate > 0 && win.area[w] > out.area)) {
          out.rate = rate;
          out.area = win.area[w];
          out.x = x;
          out.y = y;
        }
      }
    }
    return out;
  }

  /** The highest rate over the limit area in any field, and the area at level 7, for the counts as they are now. */
  private searchFields(ch: Channel): Channel['found'] {
    const limit = this.areaLimit;
    const nB = this.bW * this.bH;
    const cum = this.cum;
    const maxLevel = ch.maxLevel();
    let summed = maxLevel + 1; // the levels from here up are in `cum`
    let total = 0;
    let rate = 0;
    let area7 = 0;
    const pos = { x: 0, y: 0 };
    let rect7 = NO_RECT;
    let rateRect = NO_RECT;
    for (let k = maxLevel; k >= 1; k--) {
      total += ch.levelTotal[k];
      // Area is needed at level 7 (the WCAG area), and at any level while the field rate is still unknown and the
      // cells at this level could in total exceed the limit.
      const needArea7 = k === FAIL_TRANSITIONS;
      const canExceed = this.areaForCells(total) > limit;
      if ((rate === 0 && canExceed) || needArea7) {
        if (total > 0) {
          if (summed > maxLevel) cum.fill(0);
          while (summed > k) {
            const base = --summed * nB;
            for (let b = 0; b < nB; b++) cum[b] += ch.hist[base + b];
          }
        }
        const area = total > 0 ? this.windowMax(pos, ch.count, k, total) : 0;
        const rect = this.blockRect(pos.x, pos.y);
        if (k === FAIL_TRANSITIONS) {
          area7 = area;
          rect7 = rect;
        }
        if (rate === 0 && area > limit) {
          rate = k;
          rateRect = rect;
        }
      }
      // When the rate is found above level 7 the loop still runs down to 7 for the area; below 7 area7 stays 0.
      if (rate !== 0 && k <= FAIL_TRANSITIONS) break;
    }
    return { rate, area7, rect7, rateRect };
  }

  private evaluate(ch: Channel, win: Windows, time: number): { rate: number; area7: number; spatialRate: number; spatialArea: number } {
    const limit = this.areaLimit;
    // The same counts in the same cells give the same answer.
    if (ch.moved) ch.found = this.searchFields(ch);
    ch.moved = false;
    const { rate, area7, rect7, rateRect } = ch.found;
    // Flashes that change place inside a window: WCAG does not say whether these count together, so this count is
    // warning only. It never joins the per cell rate above, which decides the WCAG result as it always has.
    const whole = this.windowRate(ch, win, time);
    this.track(ch, `${ch.kind}-spatial-flash`, whole.rate >= FAIL_TRANSITIONS && rate < FAIL_TRANSITIONS, 'warn', time, {
      rate: whole.rate,
      area: whole.area,
      rect: this.blockRect(whole.x, whole.y),
      rateIsMinimum: whole.rate >= RING,
    });
    const rateIsMinimum = rate >= RING;
    if (rate > ch.maxRate) {
      ch.maxRate = rate;
      ch.maxRateMin = rateIsMinimum;
      ch.worstTime = time;
    }
    if (rate >= FAIL_TRANSITIONS) {
      if (area7 > ch.maxAreaOverRate) {
        ch.maxAreaOverRate = area7;
        ch.worstTime = time;
      }
    } else if (area7 > ch.maxAreaOverRate) {
      ch.maxAreaOverRate = area7;
    }
    const peak = { rate, area: area7, rect: rate >= FAIL_TRANSITIONS ? rect7 : rateRect, rateIsMinimum };
    // segments
    const kind = ch.kind;
    this.track(ch, `${kind}-flash`, rate >= FAIL_TRANSITIONS, 'fail', time, peak);
    this.track(ch, `${kind}-at-limit`, rate === LIMIT_TRANSITIONS, 'warn', time, peak);
    this.track(ch, `${kind}-near-area`, rate < FAIL_TRANSITIONS && area7 > 0 && area7 >= 0.8 * limit - 1e-6, 'warn', time, {
      ...peak,
      rect: rect7,
    });
    ch.extendedPeak = rate >= EXTENDED_TRANSITIONS ? peak : undefined;
    return { rate, area7, spatialRate: whole.rate, spatialArea: whole.area };
  }

  private stillOverLimit(ch: Channel, stamp: number, level: number): boolean {
    this.cum.fill(0);
    let total = 0;
    for (let i = 0; i < this.nCells; i++) {
      const before = ch.count[i];
      if (!before) continue;
      const block = Math.floor(i / this.gridW / BLOCK_CELLS) * this.bW + Math.floor((i % this.gridW) / BLOCK_CELLS);
      const count = ch.expire(i, this.times, stamp + EPS);
      ch.move(block, before, count);
      if (count < level) continue;
      this.cum[block]++;
      total++;
    }
    return this.areaForCells(total) > this.areaLimit &&
      this.windowMax({ x: 0, y: 0 }, ch.count, level, total) > this.areaLimit;
  }

  // Between pictures the rate can only drop, when a transition turns one second old.
  // Check those instants before adding the new picture. At steady frame rates they
  // coincide with picture boundaries, so no extra area searches are needed.
  private extendThrough(start: number, time: number): void {
    // Both channels can only fail from the start of this hold. Their union lasts until the later expiry.
    const general = this.extendChannel(this.general, start, time);
    const red = this.doRed ? this.extendChannel(this.red, start, time) : 0;
    this.failSeconds += Math.max(general, red);
  }

  private extendChannel(ch: Channel, start: number, time: number): number {
    if (!ch.extendedPeak) return 0;
    let end = time;
    let failEnd = ch.extendedPeak.rate >= FAIL_TRANSITIONS ? time : start;
    while (ch.nextExpiry < this.frame) {
      const stamp = this.times[ch.nextExpiry];
      if (stamp + 1 >= time - EPS) break;
      ch.nextExpiry++;
      if (stamp + 1 <= start + EPS) continue;
      if (failEnd === time) {
        // While seven transitions still qualify, four qualify too.
        if (this.stillOverLimit(ch, stamp, FAIL_TRANSITIONS)) continue;
        failEnd = stamp + 1;
      }
      if (!this.stillOverLimit(ch, stamp, EXTENDED_TRANSITIONS)) {
        end = stamp + 1;
        break;
      }
    }
    ch.failSeconds += failEnd - start;
    const q = ch.extendedQueue;
    q.push({ t: end, dt: end - start });
    ch.extendedSum += end - start;
    const cutoff = end - EXTENDED_WINDOW;
    while (q.length && q[0].t <= cutoff) ch.extendedSum -= q.shift()!.dt;
    const overhang = Math.max(0, cutoff - (q[0].t - q[0].dt));
    this.track(ch, 'extended-flashing', ch.extendedSum - overhang >= EXTENDED_SECONDS - EPS, 'warn', end, ch.extendedPeak);
    return failEnd - start;
  }

  private blockRect(bx: number, by: number): Rect {
    const bw = this.cellCssW * BLOCK_CELLS;
    const bh = this.cellCssH * BLOCK_CELLS;
    const x = bx * bw;
    const y = by * bh;
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(Math.min(this.opts.displayWidth - x, this.winBW * bw)),
      height: Math.round(Math.min(this.opts.displayHeight - y, this.winBH * bh)),
    };
  }

  private track(
    ch: Channel,
    code: string,
    active: boolean,
    level: 'fail' | 'warn',
    time: number,
    peak: { rate: number; area: number; rect: Rect; rateIsMinimum: boolean },
  ): void {
    const open = ch.open.get(code);
    if (active) {
      if (open && time - open.lastT <= 0.5 + EPS) {
        open.lastT = time;
        if (peak.rate > open.peakRate || (peak.rate === open.peakRate && peak.area > open.peakArea)) {
          open.peakRate = peak.rate;
          open.peakArea = peak.area;
          open.peakTime = time;
          open.region = peak.rect;
          open.rateIsMinimum = peak.rateIsMinimum;
        }
      } else {
        const seg: Segment = {
          kind: ch.kind,
          level,
          code: code as Reason['code'],
          firstT: time,
          lastT: time,
          peakRate: peak.rate,
          peakArea: peak.area,
          peakTime: time,
          rateIsMinimum: peak.rateIsMinimum,
          region: peak.rect,
        };
        ch.segments.push(seg);
        ch.open.set(code, seg);
      }
    }
  }

  /** The measurement-only answer added to a general flash failure. */
  private fieldMeanSummary(): FieldMeanMeasurement | undefined {
    const field = this.meanField;
    const quarter = this.meanQuarter;
    if (!this.frame || !field || !quarter) return undefined;
    if (field.peakCount >= FAIL_TRANSITIONS) return 'field';
    if (quarter.peakCount >= FAIL_TRANSITIONS) return 'quarter';
    return 'none';
  }

  /** End time in seconds includes the last frame hold. Estimate it when the decoder has no duration. */
  finish(endTime?: number): Report {
    if (this.finished) return this.finished;
    const frames = this.frame;
    const first = frames ? this.times[0] : 0;
    const last = frames ? this.times[frames - 1] : 0;
    const knownEnd = frames > 0 && endTime !== undefined && Number.isFinite(endTime) && endTime > last;
    const duration = knownEnd ? endTime - first
      : frames > 1 ? last - first + (last - first) / (frames - 1) : frames ? 1 / this.opts.fps : 0;
    const fps = knownEnd ? frames / duration : frames > 1 ? (frames - 1) / (last - first) : this.opts.fps;
    // The last picture is held too.
    this.extendThrough(last, first + duration);
    const reasons: Reason[] = [];
    const windows: WorstWindow[] = [];
    const hasGeneralFlashFailure = this.general.segments.some((s) => s.level === 'fail' && s.code === 'general-flash');
    const fieldMean = hasGeneralFlashFailure ? this.fieldMeanSummary() : undefined;
    const screenedOnly = this.opts.sampled || this.extra.some((r) => COVERAGE_CODES.includes(r.code));
    const fieldMeanSentence = (m: FieldMeanMeasurement): string => {
      const label = this.fieldMeanSize();
      const point = screenedOnly ? 'At some point in the pictures screened,' : 'At some point';
      const end = screenedOnly ? ' in the pictures screened' : '';
      if (m === 'field') {
        return ` ${point} at least one whole field of ${label} flashed as a whole. This does not change the result.`;
      }
      if (m === 'quarter') {
        return ` ${point} a quarter of a field of ${label} flashed as a whole, but no whole field did. This does not change the result.`;
      }
      return ` No whole field of ${label}, and no quarter of one, flashed as a whole${end}. The flashes are counted in smaller parts of the picture. This does not change the result.`;
    };
    const describe = (s: Segment): string => {
      const fl = fmtRate(s.peakRate, s.rateIsMinimum);
      const area = Math.round(s.peakArea).toLocaleString('en-US');
      const lim = Math.round(this.areaLimit).toLocaleString('en-US');
      const what = s.kind === 'general' ? 'general (luminance) flashes' : 'red flashes';
      switch (s.code) {
        case 'general-flash':
          return `${fl} ${what} per second over ${area} CSS px (limit ${lim} CSS px in any ${this.windowLabel()}).${fieldMean ? fieldMeanSentence(fieldMean) : ''}`;
        case 'red-flash':
          return `${fl} ${what} per second over ${area} CSS px (limit ${lim} CSS px in any ${this.windowLabel()}).`;
        case 'general-at-limit':
        case 'red-at-limit':
          return `Exactly 3 ${what} per second over an area above the limit. WCAG allows 3; timing differences can push this over.`;
        case 'general-near-area':
        case 'red-near-area':
          return `More than 3 ${what} per second over ${area} CSS px, ${Math.round((100 * s.peakArea) / this.areaLimit)}% of the area limit.`;
        case 'general-spatial-flash':
        case 'red-spatial-flash':
          return `${s.kind === 'red' ? 'Red flashes' : 'Flashes'} that change place: ${fl} a second in one field together over ${area} CSS px. WCAG 2.3.1 does not say if these count, so look at this part yourself.`;
        case 'extended-flashing':
          return `Two or more ${what} per second for 4 s or more within 5 s. Not a WCAG rule (IRIS and ITU-R BT.1702 treat sustained flashing as a risk).`;
        default:
          return s.code;
      }
    };
    for (const ch of [this.general, this.red]) {
      // "At the limit" and "near the area limit" warnings inside or next to a failing stretch only repeat it
      // (the rate passes through 3 flashes a second on its way up), so they are dropped there.
      const fails = ch.segments.filter((s) => s.level === 'fail');
      const segments = ch.segments.filter(
        (s) =>
          s.level === 'fail' ||
          s.code === 'extended-flashing' ||
          !fails.some((f) => s.firstT <= f.lastT + 1 + EPS && s.lastT >= f.firstT - 1 - EPS),
      );
      for (const s of segments) {
        // a condition seen at time t is about the second (or, for extended flashing, the 5 s) before t
        const start = Math.max(first, s.firstT - (s.code === 'extended-flashing' ? EXTENDED_SECONDS + 1 : 1));
        const code: Reason['code'] = s.code === 'extended-flashing' ? 'extended-flashing' : s.code;
        reasons.push({
          code,
          level: s.level,
          message: describe(s),
          start: round(start, 3),
          end: round(s.lastT, 3),
          peakFlashesPerSecond: s.peakRate / 2,
          peakArea: Math.round(s.peakArea),
        });
        if (s.code !== 'extended-flashing') {
          windows.push({
            kind: s.kind,
            level: s.level,
            code,
            start: round(start, 3),
            end: round(s.lastT, 3),
            peakFlashesPerSecond: s.peakRate / 2,
            rateIsMinimum: s.rateIsMinimum,
            peakArea: Math.round(s.peakArea),
            peakTime: round(s.peakTime, 3),
            region: s.region,
          });
        }
      }
    }
    const extendedCount = reasons.filter((r) => r.code === 'extended-flashing').length;
    if (extendedCount > 1) {
      // keep the reasons, they are per channel; nothing to merge
    }
    // A native rate note must not claim every frame when the source already says part was not screened.
    const hasCoverageReason = this.extra.some((r) => COVERAGE_CODES.includes(r.code));
    if (frames > 1 && fps < 20 && (this.opts.sampled || !hasCoverageReason)) {
      reasons.push(
        this.opts.sampled
          ? {
              code: 'low-frame-rate',
              level: 'warn',
              message: `Sampled at ${fps.toFixed(1)} fps, under 20 fps; flashing between the samples can be missed.`,
            }
          : {
              code: 'low-frame-rate',
              level: 'info',
              message: `The content has ${fps.toFixed(1)} frames a second; every frame was screened.`,
            },
      );
    }
    // A frame smaller than the area limit can never fail at the size it was screened at, however hard it flashes.
    // Shown larger (chat apps, full width images, lightboxes) the same flashing can fail.
    // The warning fires only when the area that flashed fast, scaled up to the largest likely display size (the
    // frame fitted into 1024 x 768), would exceed the limit: one tiny blinking detail does not trigger it.
    const displayArea = this.opts.displayWidth * this.opts.displayHeight;
    const peakCell = Math.max(this.general.peakCell, this.red.peakCell);
    const grow = Math.min(1024 / this.opts.displayWidth, 768 / this.opts.displayHeight) ** 2;
    const fastArea = Math.max(this.general.maxAreaOverRate, this.red.maxAreaOverRate);
    const scaledArea = fastArea * Math.max(1, grow);
    if (displayArea <= this.areaLimit && peakCell >= FAIL_TRANSITIONS && scaledArea > this.areaLimit) {
      const which = this.general.maxAreaOverRate >= this.red.maxAreaOverRate ? 'general' : 'red';
      reasons.push({
        code: 'small-frame',
        level: 'warn',
        message:
          `The whole frame (${this.opts.displayWidth} x ${this.opts.displayHeight} CSS px, ` +
          `${Math.round(displayArea).toLocaleString('en-US')} CSS px) is smaller than the area limit ` +
          `(${Math.round(this.areaLimit).toLocaleString('en-US')} CSS px), so it cannot fail at this size, but ${which} ` +
          `flashing reached ${fmtRate(peakCell, peakCell >= RING)} a second over ${Math.round(fastArea).toLocaleString('en-US')} CSS px; ` +
          `fitted to a 1024 x 768 screen that would be up to about ${Math.round(scaledArea).toLocaleString('en-US')} CSS px. ` +
          `Screen it at the size it is shown (--display WIDTHxHEIGHT).`,
        peakFlashesPerSecond: peakCell / 2,
      });
    }
    if (frames === 0) {
      reasons.push({ code: 'no-frames', level: 'warn', message: 'No frames were screened.' });
    } else if (duration < 1) {
      reasons.push({
        code: 'too-short',
        level: 'info',
        message: `Only ${duration.toFixed(2)} s of content was screened; the per second rule needs at least 1 s (loop short clips).`,
      });
    }
    reasons.push(...this.extra);
    const levelRank = { fail: 0, warn: 1, info: 2 } as const;
    reasons.sort((a, b) => levelRank[a.level] - levelRank[b.level] || (a.start ?? 0) - (b.start ?? 0));
    windows.sort(
      (a, b) =>
        levelRank[a.level] - levelRank[b.level] ||
        b.peakFlashesPerSecond - a.peakFlashesPerSecond ||
        b.peakArea - a.peakArea,
    );
    const wcagFail = this.general.segments.some((s) => s.level === 'fail') || this.red.segments.some((s) => s.level === 'fail');
    let verdict: Verdict = 'pass';
    if (wcagFail) verdict = 'fail';
    else if (reasons.some((r) => r.level === 'warn')) verdict = 'warn';
    const summary = (ch: Channel): ChannelSummary => ({
      maxFlashesPerSecond: ch.maxRate / 2,
      rateIsMinimum: ch.maxRateMin,
      maxAreaOverRate: Math.round(ch.maxAreaOverRate),
      maxAreaRatio: round(ch.maxAreaOverRate / this.areaLimit, 3),
      worstTime: ch.worstTime === null ? null : round(ch.worstTime, 3),
      failSeconds: round(ch.failSeconds, 3),
    });
    const settings: Settings = {
      areaRule: this.opts.areaRule,
      areaLimit: Math.round(this.areaLimit),
      window: { width: Math.round(this.windowCss.width), height: Math.round(this.windowCss.height) },
      display: { width: this.opts.displayWidth, height: this.opts.displayHeight },
      grid: { width: this.gridW, height: this.gridH, cellCss: CELL_CSS },
      thresholds: {
        generalDelta: GENERAL_DELTA,
        darkLimit: this.opts.darkLimit,
        redRatio: RED_RATIO,
        redUvDelta: RED_UV_DELTA,
        redBlackFloor: this.opts.redBlackFloor,
        failTransitions: FAIL_TRANSITIONS,
        extendedTransitions: EXTENDED_TRANSITIONS,
        extendedSeconds: EXTENDED_SECONDS,
        extendedWindow: EXTENDED_WINDOW,
      },
    };
    const m = this.opts.media ?? {};
    const media: MediaInfo = {
      source: m.source ?? 'frames',
      kind: m.kind ?? 'frames',
      width: m.width ?? this.opts.width,
      height: m.height ?? this.opts.height,
      fps: round(m.fps ?? fps, 3),
      frames: m.frames ?? frames,
      duration: round(m.duration ?? duration, 3),
      notes: [...(m.notes ?? []), ...this.notes],
    };
    const perSecond = [...this.perSecond.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([second, v]) => ({ second, general: v.general, red: v.red }));
    this.finished = {
      schema: 'stillfield/report@1',
      tool: { name: 'stillfield', version: VERSION },
      verdict,
      wcag231: wcagFail ? 'fail' : 'pass',
      complete: !reasons.some((r) => COVERAGE_CODES.includes(r.code)),
      reasons,
      failSeconds: round(this.failSeconds, 3),
      general: summary(this.general),
      red: summary(this.red),
      fieldMean,
      worstWindows: windows,
      perSecond,
      timeline: this.opts.timeline ? this.tl : undefined,
      settings,
      media,
      disclaimer: DISCLAIMER,
    };
    return this.finished;
  }

  private windowLabel(): string {
    if (this.opts.areaRule === 'frame') return 'frame';
    return `${FIELD_W} x ${FIELD_H} CSS px field`;
  }

  /** Size named in the measurement-only sentence: the reference field, or the smaller picture when it clamps the window. */
  private fieldMeanSize(): string {
    const w = this.opts.areaRule === 'frame' ? this.windowCss.width : Math.min(FIELD_W, this.windowCss.width);
    const h = this.opts.areaRule === 'frame' ? this.windowCss.height : Math.min(FIELD_H, this.windowCss.height);
    const dim = (v: number): string => (Number.isInteger(v) ? String(v) : String(round(v, 2)));
    return `${dim(w)} x ${dim(h)} CSS px`;
  }
}

function round(v: number, d: number): number {
  const p = Math.pow(10, d);
  return Math.round(v * p) / p;
}

function fmtRate(transitions: number, min: boolean): string {
  const f = transitions / 2;
  const s = Number.isInteger(f) ? String(f) : f.toFixed(1);
  return min ? `${s} or more` : s;
}

/** Convenience: analyse an array of frames. */
export function analyzeFrames(
  frames: Iterable<{ data: ArrayLike<number>; t?: number }>,
  options: AnalyzerOptions,
): Report {
  const a = new FlashAnalyzer(options);
  for (const fr of frames) a.push(fr.data, fr.t);
  return a.finish();
}
