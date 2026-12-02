import type { Score, TempoBeatUnit } from "../score/score";

/** Import UI/recommendations stop at 64; 128 is reserved for one explicit
 * TXT subdivision layer (for example a 64th-note grid inside `<...>`). */
export type MidiQuantizeDivision = 4 | 8 | 16 | 32 | 64 | 128;
export type MidiHandMode = "auto" | "single" | "double";
export type MidiOutputFormat = "jpw" | "keyboard" | "number";
export type MidiScoreMode = "hands" | "ensemble";
export type MidiSlashGroupMode = "none" | "chord" | "grace" | "arpeggio" | "triplet" | "subdivide";
export type MidiSlashOrdering =
  | "voice-asc"
  | "voice-desc"
  | "pitch-asc"
  | "pitch-desc";

/** One sounding MIDI track mapped to one ordered numbered-notation voice. */
export interface MidiTrackAssignment {
  track: number;
  instrumentName: string;
  /** 1 is the top row within an instrument group. */
  voice: number;
}

export interface ParsedMidiNote {
  startTick: number;
  endTick: number;
  pitch: number;
  velocity: number;
  channel: number;
  track: number;
}

export interface MidiTrackInfo {
  index: number;
  name: string;
  noteCount: number;
}

export interface MidiTempoEvent {
  tick: number;
  bpm: number;
}

export interface MidiTimeSignatureEvent {
  tick: number;
  beats: number;
  beatType: number;
}

export interface MidiKeySignatureEvent {
  tick: number;
  fifths: number;
  minor: boolean;
}

export interface ParsedMidi {
  format: 0 | 1;
  ppq: number;
  trackCount: number;
  title: string;
  tracks: MidiTrackInfo[];
  notes: ParsedMidiNote[];
  tempos: MidiTempoEvent[];
  timeSignatures: MidiTimeSignatureEvent[];
  keySignatures: MidiKeySignatureEvent[];
  ignoredEvents: number;
  endTick: number;
}

export interface MidiDurationCounts {
  4: number;
  8: number;
  16: number;
  32: number;
  64: number;
  /** Internal explicit-subdivision bucket; normal MIDI analysis UI omits it. */
  128: number;
}

export interface MidiAnalysis {
  noteCount: number;
  durationQuarterNotes: number;
  durationCounts: MidiDurationCounts;
  tripletNoteCount: number;
  graceGroupCount: number;
  arpeggioGroupCount: number;
  recommendedQuantize: MidiQuantizeDivision;
  suspectedGraceDivision: MidiQuantizeDivision | null;
  suspectedGraceCount: number;
  autoHandMode: "single" | "double";
  splitPitch: number;
  tempoBpm: number;
  beats: number;
  beatType: number;
  fifths: number;
  tempoChangeCount: number;
  keyChangeCount: number;
}

export interface MidiImportOptions {
  quantize: MidiQuantizeDivision;
  detectTriplets: boolean;
  handMode: MidiHandMode;
  splitPitch: number;
  fifths: number;
  beats: number;
  beatType: number;
  tempoBpm?: number;
  /** Display unit only; tempoBpm remains normalized to quarter-note BPM. */
  tempoBeatUnit?: TempoBeatUnit;
  title?: string;
  subtitle?: string;
  composer?: string;
  arranger?: string;
  lyricist?: string;
  instrumentName?: string;
  /** Traditional auto single/piano import, or explicit multi-track full score. */
  scoreMode?: MidiScoreMode;
  trackAssignments?: MidiTrackAssignment[];
  /** Editor text produced after conversion. Slash formats merge all hands into one vertical-chord staff. */
  outputFormat?: MidiOutputFormat;
  /** Keyboard TXT output only: render key names on the staff instead of 1-7. */
  keyboardKeyLabels?: boolean;
  /** Keyboard/number TXT output only: keep explicit 0 rest tokens. */
  showExplicitRests?: boolean;
  /** Keyboard-key view only: show tied continuation labels as visual 0s. */
  keyboardTieAsZero?: boolean;
  /** Keyboard-key view only: hide tied continuation labels; takes precedence over 0. */
  keyboardHideTieLabels?: boolean;
  /** Meaning assigned to curly/square groups in generated keyboard/number text. */
  slashBraceMode?: MidiSlashGroupMode;
  slashBracketMode?: MidiSlashGroupMode;
  slashBarMode?: MidiSlashGroupMode;
  slashAngleMode?: MidiSlashGroupMode;
  slashParenMode?: MidiSlashGroupMode;
  /** Ordering used inside generated keyboard/number vertical chords. */
  slashOrdering?: MidiSlashOrdering;
  /**
   * Keep source TXT duration contributions intact. Ordinary MIDI import leaves
   * this off so off-beat values are split at readable metrical boundaries.
   */
  preserveSourceRhythmSpelling?: boolean;
  /**
   * Faithful piano import: retain each source note occurrence and its own
   * exact onset/release, without gesture inference, chord-tail averaging,
   * overlap clipping or duplicate removal. Unsupported written timing fails
   * explicitly instead of silently quantizing the source.
   */
  preserveIndependentNoteEnds?: boolean;
}

export interface MidiImportSummary {
  handCount: 1 | 2;
  layoutMode: "single" | "piano" | "ensemble";
  partCount: number;
  instrumentCount: number;
  quantize: MidiQuantizeDivision;
  tripletGroups: number;
  graceGroups: number;
  arpeggioGroups: number;
  suspectedGraceCount: number;
  simplifiedOverlaps: number;
  ignoredEvents: number;
  warnings: string[];
  /** Present only for faithful import; notation pads the final measure. */
  preserveIndependentNoteEnds?: boolean;
  sourceEndQuarter?: number;
  notationEndQuarter?: number;
  trailingPaddingQuarter?: number;
}

export interface MidiImportResult {
  score: Score;
  summary: MidiImportSummary;
}
