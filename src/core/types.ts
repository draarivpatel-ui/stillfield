// Public types for the Stillfield core. Report schema version 1 (SPEC.md section 9).

export type AreaRule = 'wcag' | 'understanding' | 'frame';
export type Verdict = 'pass' | 'warn' | 'fail';

/** Pixel layout of frames handed to the analyzer. */
export type PixelFormat = 'rgba' | 'rgb' | 'luminance';

export interface AnalyzerOptions {
  /** Width and height of the frames you will push, in pixels. */
  width: number;
  height: number;
  /** Layout of pushed frames. `luminance` is linear relative luminance (Float32Array), red analysis is skipped. */
  format?: PixelFormat;
  /** Size at which the content is shown, in CSS px. Defaults to the frame size (1 px = 1 CSS px). */
  displayWidth?: number;
  displayHeight?: number;
  /** Frame rate, used only when push() is called without a timestamp. */
  fps?: number;
  /** Which reading of the area rule to apply. Default `wcag` (SPEC.md section 4). */
  areaRule?: AreaRule;
  /** Override the area limit in CSS px^2 (advanced). */
  areaLimit?: number;
  /** Linear R+G+B under which a colour is treated as black for the red test. Default 0.01. Set 0 to disable. */
  redBlackFloor?: number;
  /** A change counts only when its darker side is under this relative luminance. Default 0.8, the WCAG rule. */
  darkLimit?: number;
  /** Keep a per frame timeline in the report (default true). */
  timeline?: boolean;
  /** Free form description of the media, copied into the report. */
  media?: Partial<MediaInfo>;
  /**
   * True when the frames are samples Stillfield took from something that changes between them (page capture, the
   * browser seeking a video). Then a low frame rate can hide flashes and gives a warning. False when the frames
   * are the content itself (decoded video, GIF, PNG files): a low frame rate is only noted. Default true.
   */
  sampled?: boolean;
}

export interface MediaInfo {
  source: string;
  kind: 'video' | 'gif' | 'images' | 'url' | 'frames';
  width: number;
  height: number;
  fps: number;
  frames: number;
  duration: number;
  notes: string[];
}

export interface Reason {
  code:
    | 'general-flash'
    | 'red-flash'
    | 'general-at-limit'
    | 'red-at-limit'
    | 'general-near-area'
    | 'red-near-area'
    | 'general-spatial-flash'
    | 'red-spatial-flash'
    | 'flash-on-dark-background'
    | 'extended-flashing'
    | 'low-frame-rate'
    | 'too-short'
    | 'small-frame'
    | 'hdr-flash'
    | 'incomplete'
    | 'sample-rate'
    | 'uncontrolled-content'
    | 'no-frames'
    | 'limit-not-applied';
  level: 'fail' | 'warn' | 'info';
  message: string;
  start?: number;
  end?: number;
  peakFlashesPerSecond?: number;
  peakArea?: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorstWindow {
  kind: 'general' | 'red';
  level: 'fail' | 'warn';
  /** Reason code behind the window (added after schema version 1 first shipped; older reports do not carry it). */
  code?: Reason['code'];
  start: number;
  end: number;
  /** Highest flashes per second reached by an area over the limit. */
  peakFlashesPerSecond: number;
  /** True when the true rate may be higher (the per cell history was full). */
  rateIsMinimum: boolean;
  /** Largest area flashing more than 3 times a second inside one window, CSS px^2. */
  peakArea: number;
  /** Time of the peak, seconds. */
  peakTime: number;
  /** Window (10 degree field, or the frame) where the peak happened, CSS px. */
  region: Rect;
}

export interface ChannelSummary {
  /** Highest flashes per second reached by an area over the limit. */
  maxFlashesPerSecond: number;
  rateIsMinimum: boolean;
  /** Largest area (CSS px^2) flashing more than 3 times a second in one window. */
  maxAreaOverRate: number;
  /** Same as a fraction of the area limit. */
  maxAreaRatio: number;
  /** Time of the worst moment, seconds, or null. */
  worstTime: number | null;
  /** Seconds during which the WCAG rule is broken. */
  failSeconds: number;
}

/** Measurement-only answer for a general flash failure: does the mean luminance of a large part of the field flash too? */
export interface FieldMeanMeasurement {
  /** `field`: a whole search window reached the flash rate; `quarter`: only a quarter of one did; `none`: neither did. */
  outcome: 'field' | 'quarter' | 'none';
  /** Highest flashes per second reached by the mean luminance at the outcome scale, or the higher of the two when `outcome` is `none`. */
  maxFlashesPerSecond: number;
  /** True when the true rate may be higher (the transition history was full). */
  rateIsMinimum: boolean;
  /** Time of that peak, seconds, or null when no mean luminance transition was measured. */
  peakTime: number | null;
  /** Search window or quarter window where the peak happened, CSS px, or null when there was no transition. */
  region: Rect | null;
}

export interface Timeline {
  t: number[];
  generalFlashes: number[];
  redFlashes: number[];
  generalArea: number[];
  redArea: number[];
  meanLuminance: number[];
}

export interface CropInfo {
  /** The crop option exactly as given, for example `9:16` or `81x144+88+0`. */
  option: string;
  /** Rectangle that was screened, in pixels of the complete shown picture after rotation and pixel shape correction. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Size of that complete shown picture. */
  frameWidth: number;
  frameHeight: number;
}

export interface Settings {
  areaRule: AreaRule;
  areaLimit: number;
  window: { width: number; height: number };
  display: { width: number; height: number };
  /** Present only when a part of the picture was screened as the whole picture. */
  crop?: CropInfo;
  grid: { width: number; height: number; cellCss: number };
  thresholds: {
    generalDelta: number;
    darkLimit: number;
    redRatio: number;
    redUvDelta: number;
    redBlackFloor: number;
    failTransitions: number;
    extendedTransitions: number;
    extendedSeconds: number;
    extendedWindow: number;
  };
}

export interface Report {
  schema: 'stillfield/report@1';
  tool: { name: string; version: string };
  verdict: Verdict;
  wcag231: 'pass' | 'fail';
  /**
   * False when part of the content was not screened, or was screened at a lower frame rate than it plays at (see the
   * `incomplete`, `sample-rate`, `uncontrolled-content` and `no-frames` reasons). A `wcag231` pass then only covers
   * what was screened, and the verdict is at least `warn`.
   */
  complete: boolean;
  reasons: Reason[];
  /** Seconds over either flash threshold, counting overlaps once. Older reports omit this total. */
  failSeconds?: number;
  general: ChannelSummary;
  red: ChannelSummary;
  /** Added measurement for a general flash failure; older reports and reports without one omit it. */
  fieldMean?: FieldMeanMeasurement;
  worstWindows: WorstWindow[];
  perSecond: { second: number; general: number; red: number }[];
  timeline?: Timeline;
  settings: Settings;
  media: MediaInfo;
  disclaimer: string;
}

/**
 * JSON output for an input Stillfield could not screen at all. It deliberately has no verdict, wcag231 or complete
 * field: no screen ran, so none of those answers exists. Batch output keeps one entry per input, in input order.
 */
export interface NotScreened {
  schema: 'stillfield/not-screened@1';
  tool: { name: string; version: string };
  /** The input exactly as it was given. */
  source: string;
  /** Why no frame of it could be screened. */
  error: string;
}
