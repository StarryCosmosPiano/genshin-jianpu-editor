// Ported from mp/score/score.kt.
// Legacy JAXB-bound MusicXML methods (Score.load / Part.load / Measure.load /
// Note.load / parse*) are intentionally omitted. Browser-native MusicXML
// import/export lives in musicxml.ts and musicxml-export.ts; this file remains
// the format-neutral score, repeat and playback model.

import { Fraction } from "../common/fraction";
import { BarStyle, StartStopDiscontinue } from "./enums";
import type { HeaderTypography } from "./header-typography";

export { BarStyle, StartStopDiscontinue };

export class Credit {
  type: string | null = null;
  text = "";
  page = 0;
}

export class Time {
  beats = 4;
  beatType = 4;
  constructor(bts?: number, bt?: number) {
    if (bts !== undefined && bt !== undefined) {
      this.beats = bts;
      this.beatType = bt;
      if (![2, 4, 8, 16].includes(bt)) throw new Error("bad beatType");
    }
  }
}

export class Clef {
  sign = "";
}

export class Key {
  fifths = 0;
  get name(): string {
    return MusicCommon.keyNameOfFifths(this.fifths);
  }
}

export class Lyric {
  text = "";
  number = 0;
  refrain = false;
}

export function doPairTuplet(tupletNotes: Note[], part?: Part,
  ratios: ReadonlyMap<Chord, { actual: number; normal: number }> = new Map()): void {
  const pending = new Map<number, Note>();
  // Older callers pass endpoint pairs directly, without flags.
  if (tupletNotes.every(note => !note.tupletBegin && !note.tupletEnd)) {
    for (let i = 0; i + 1 < tupletNotes.length; i += 2) {
      tupletNotes[i].tupletBegin = true;
      tupletNotes[i + 1].tupletEnd = true;
    }
  }
  const boundaries = [...new Set(tupletNotes.map(note => note.chord))]
    .sort((a, b) => a.measure.index - b.measure.index || a.position.compareTo(b.position));
  for (const chord of boundaries) {
    const begin = chord.notes.find(note => note.tupletBegin);
    const end = chord.notes.find(note => note.tupletEnd);
    if (begin) pending.set(chord.voice, begin);
    const first = pending.get(chord.voice);
    if (!end || !first) continue;
    pending.delete(chord.voice);
    const ratio = ratios.get(first.chord) ?? ratios.get(chord);
    const group = new Tuplet(first, end, ratio?.actual, ratio?.normal, part);
    const measures = first.chord.measure === chord.measure ? [chord.measure]
      : part?.measures.slice(first.chord.measure.index, chord.measure.index + 1) ?? [first.chord.measure, chord.measure];
    for (const measure of measures) for (const entry of measure.entries) {
      if (!(entry instanceof Chord) || entry.voice !== chord.voice
        || (measure === first.chord.measure && entry.position.compareTo(first.chord.position) < 0)
        || (measure === chord.measure && entry.position.compareTo(chord.position) > 0)) continue;
      for (const note of entry.notes) {
        note.tuplet = group;
        note.tupletBegin = entry === first.chord;
        note.tupletEnd = entry === chord;
      }
    }
    group.refreshTiming();
  }
}

export class ParserTemp {
  slurStart: Chord | null = null;
  tieNotes: Note[] = [];
  tupletNotes: Note[] = [];
  tupletRatios = new Map<Chord, { actual: number; normal: number }>();
  constructor(public playData: PlayData) {}

  pairTuplet(part?: Part): void {
    doPairTuplet(this.tupletNotes, part, this.tupletRatios);
    this.tupletNotes = [];
    this.tupletRatios.clear();
  }

  pairTie(): void {
    const ordered = [...this.tieNotes].sort((a, b) =>
      a.absoluteTick.compareTo(b.absoluteTick) || a.pitch - b.pitch || a.chord.voice - b.chord.voice);
    const pending = new Map<string, Note[]>();
    for (const nt of ordered) {
      const key = `${nt.pitch}|${nt.chord.voice}`;
      if (nt.tieEnd) {
        const starts = pending.get(key);
        const start = starts?.shift();
        if (start) {
          start.tieNext = nt;
          nt.tiePrev = start;
        }
      }
      // A middle note in a tie chain is both a stop and a new start. Process
      // the stop first so A—A—A becomes one continuous performance event.
      if (nt.tieStart) {
        const starts = pending.get(key) ?? [];
        starts.push(nt);
        pending.set(key, starts);
      }
    }
    this.tieNotes = [];
  }
}

export class BeamGroup {
  chords: Chord[] = [];
  add(chord: Chord): void {
    chord.beamGroup = this;
    this.chords.push(chord);
  }
}

export const INPUT_TUPLET_COUNTS = [3, 5, 6, 7, 9] as const;
export type InputTupletCount = typeof INPUT_TUPLET_COUNTS[number];

/** Number of equal written units occupied by the usual binary-meter tuplet. */
export function standardTupletDenominator(count: number): number {
  if (!Number.isInteger(count) || count < 2) throw new Error("SCORE_TUPLET_COUNT_INVALID");
  return 2 ** Math.floor(Math.log2(count - 1));
}

export class Tuplet {
  /**
   * Editable slash-score ownership.  A tuplet created from the score input
   * cursor belongs to one concrete part/voice; a delimiter typed directly in
   * TXT keeps the legacy all-voices scope.  These fields are intentionally
   * optional so old JPW/MusicXML imports remain fully compatible.
   */
  partIndex: number | null = null;
  voiceIndex: number | null = null;
  scope: "voice" | "all" = "all";
  /** Written-to-real ratio. A normal triplet writes 3 values in the time of 2. */
  ratioNumerator: number;
  ratioDenominator: number;
  /** The actual timeline range occupied by this tuplet, when known. */
  actualStart: Fraction | null = null;
  actualEnd: Fraction | null = null;
  /** One member's ordinary written value (before the tuplet ratio is applied). */
  writtenUnit: Fraction | null = null;
  /** Binary grid restored when the editable tuplet is removed. Compact input
   * can be finer than this grid (for example 32nd members created from a
   * selected 16th cell). */
  binaryRestoreUnit: Fraction | null = null;
  /** Fixed 3:2 timing used to spell a TXT mordent. It remains serializable
   * text timing, but the numbered score shows the semantic mordent symbol
   * instead of a second, redundant tuplet bracket. */
  ornamentProxy = false;

  constructor(
    public first: Note,
    public last: Note,
    count = 3,
    normal = standardTupletDenominator(count),
    private readonly part?: Part,
  ) {
    this.ratioNumerator = count;
    this.ratioDenominator = normal;
    // A complete 3:2 span may be notated as one combined member (for
    // example three written sixteenths merged into one dotted eighth).  In
    // that spelling the same note legitimately carries both boundary flags.
    if (first !== last && first.tupletEnd) throw new Error("");
    if (first !== last && last.tupletBegin) throw new Error("");
  }

  /** Chords carrying this Tuplet, including explicit rest members. */
  memberChords(): Chord[] {
    const first = this.first.chord.measure;
    const last = this.last.chord.measure;
    const measures = first === last ? [first] : this.part
      ? this.part.measures.slice(this.part.measures.indexOf(first), this.part.measures.indexOf(last) + 1)
      : [first, last];
    return measures.flatMap(measure => measure.entries
      .filter((entry): entry is Chord => entry instanceof Chord
        && entry.notes.some((note) => note.tuplet === this))
      .sort((left, right) => left.position.compareTo(right.position)));
  }

  /** Refresh the cached actual range and written member unit from members. */
  refreshTiming(): void {
    const members = this.memberChords();
    if (members.length === 0) return;
    const first = members[0];
    const last = members[members.length - 1];
    this.actualStart = first.position;
    this.actualEnd = last.measure.position.minus(first.measure.position)
      .plus(last.position).plus(last.duration ?? new Fraction(0));
    if (this.writtenUnit === null) {
      const span = this.actualEnd.minus(this.actualStart);
      if (span.compareTo(new Fraction(0)) > 0) {
        // The ratio numerator is the number of written attacks. The base
        // written unit is the complete real span divided by the normal-time
        // denominator; it must not shrink when a member is split into finer
        // 32nd slots.
        this.writtenUnit = span.divInt(this.ratioDenominator);
      }
    }
  }

  actualMemberDuration(written: Fraction = this.writtenUnit ?? new Fraction(0)): Fraction {
    return written.timesInt(this.ratioDenominator).divInt(this.ratioNumerator);
  }

  writtenMemberDuration(actual: Fraction): Fraction {
    return actual.timesInt(this.ratioNumerator).divInt(this.ratioDenominator);
  }
}

/** Choose a tick division that exactly represents all notated boundaries.
 * Keep the established default whenever it already divides every fraction. */
export function scoreTickDivision(score: Score, preferred: number, maximum: number): number {
  let needed = 1;
  const include = (value: Fraction | undefined): void => {
    if (value && needed <= maximum && needed % value.denominator !== 0) {
      needed *= new Fraction(value.denominator, needed).numerator;
    }
  };
  for (const part of score.parts) for (const measure of part.measures) {
    include(measure.position);
    include(measure.duration);
    for (const entry of measure.entries) {
      include(entry.position);
      include(entry.duration);
    }
  }
  for (const mark of [...score.tempoMarks, ...score.textMarks, ...score.keyMarks]) include(mark.offset);
  if (!Number.isSafeInteger(needed) || needed > maximum) return preferred;
  const compatible = needed * new Fraction(preferred, needed).numerator;
  return compatible <= maximum ? compatible : needed;
}

export class MusicCommon {
  static readonly fifthCircle = [4, 1, 5, 2, 6, 3, 7];
  static readonly steps = "CDEFGAB";
  static readonly keys = [
    "bC", "bG", "bD", "bA", "bE", "bB", "F",
    "C", "G", "D", "A", "E", "B", "#F", "#C",
  ];

  static readonly _stepToPitch: Record<string, number> = {
    C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
    "1": 0, "2": 2, "3": 4, "4": 5, "5": 7, "6": 9, "7": 11,
  };

  static stepToPitch(st: string): number {
    if (!Object.prototype.hasOwnProperty.call(MusicCommon._stepToPitch, st)) {
      throw new Error("SCORE_PITCH_STEP_INVALID");
    }
    return MusicCommon._stepToPitch[st];
  }

  static jpToStep(num: string, basePitch: number, fifths: number): string {
    if (!/^[1-7]$/.test(num)) throw new Error("SCORE_JIANPU_DEGREE_INVALID");
    const key = MusicCommon.keyNameOfFifths(fifths);
    const tonic = key.replace(/[b#]/g, "");
    const expected = MusicCommon.getBasePitch(key);
    if (!Number.isInteger(basePitch) || ((basePitch - expected) % 12 + 12) % 12 !== 0) {
      throw new Error("SCORE_KEY_TONIC_MISMATCH");
    }
    // Pitch class alone cannot distinguish Gb/F#, Db/C# or Cb/B. Preserve
    // the selected key's written tonic and advance by diatonic letters.
    return MusicCommon.steps[(MusicCommon.steps.indexOf(tonic) + Number(num) - 1) % 7];
  }

  static keyNameOfFifths(fifths: number): string {
    if (!Number.isInteger(fifths) || fifths < -7 || fifths > 7) {
      throw new Error("SCORE_KEY_SIGNATURE_INVALID");
    }
    return MusicCommon.keys[fifths + 7];
  }

  static getAlter(st: string, fifths: number): number {
    const idx = MusicCommon.steps.indexOf(st);
    if (fifths < 0) {
      for (let i = fifths; i < 0; i++) {
        if (MusicCommon.fifthCircle[7 + i] === idx + 1) return -1;
      }
      return 0;
    } else if (fifths === 0) {
      return 0;
    } else {
      for (let i = 0; i < fifths; i++) {
        if (MusicCommon.fifthCircle[i] === idx + 1) return 1;
      }
      return 0;
    }
  }

  static getBasePitchOfKey(key: Key): number {
    return MusicCommon.getBasePitch(MusicCommon.keyNameOfFifths(key.fifths));
  }

  static keyNameToFifth(n: string): number {
    let nn = n;
    if (nn.length === 2) {
      if (n[1] === "b" || n[1] === "#") nn = `${n[1]}${n[0]}`;
    }
    return MusicCommon.keys.indexOf(nn) - 7;
  }

  static getBasePitch(key: string): number {
    if (typeof key !== "string") throw new Error("SCORE_KEY_NAME_INVALID");
    const match = /^(?:([b#])([A-G])|([A-G])([b#])?)$/.exec(key);
    if (!match) throw new Error("SCORE_KEY_NAME_INVALID");
    const step = match[2] ?? match[3], accidental = match[1] ?? match[4];
    return MusicCommon.stepToPitch(step) + ("AB".includes(step) ? 48 : 60)
      + (accidental === "b" ? -1 : accidental === "#" ? 1 : 0);
  }
}

export class AccidentalStat {
  alter: Record<string, number> = {};
  constructor(public fifths: number) {}

  update(step: string, alt: number): string | null {
    const def = MusicCommon.getAlter(step, this.fifths);
    const expect = step in this.alter ? this.alter[step] : def;
    if (expect === alt) return null;
    const res = def === alt ? "n" : alt < def ? "b" : "#";
    if (def === alt) delete this.alter[step];
    else this.alter[step] = alt;
    return res;
  }

  reset(k: number): void {
    this.alter = {};
    this.fifths = k;
  }
}

export abstract class Entry {
  duration?: Fraction;
  position = new Fraction(0);
  constructor(public measure: Measure) {}
  get inited(): boolean {
    return this.duration !== undefined;
  }
}

export class LineBreak extends Entry {
  newPage = false;
  pass: number | null = null;
  constructor(mea: Measure) {
    super(mea);
    this.duration = new Fraction(0);
  }
}

export class BarlineEntry extends Entry {
  style: BarStyle | null = null;
  constructor(mea: Measure) {
    super(mea);
    this.duration = new Fraction(0);
  }
}

export interface ChordTimingOriginal {
  measureIndex: number;
  position: Fraction;
  beats: number;
  beams: number;
  dot: number;
  tieStart: boolean;
  tieEnd: boolean;
}

export class Chord extends Entry {
  notes: Note[] = [];
  /** Synthetic tied segment created from a persisted rhythmic edit. */
  generatedTimingContinuation = false;
  /**
   * Keep this generated continuation when materializing the current Score as
   * JPW. Slash-score voice sustains are real notation produced from compact
   * TXT, unlike timing-edit overlays that must serialize their original chord.
   */
  persistGeneratedContinuation = false;
  /** Original editable source order, retained when a timing edit reorders attacks. */
  timingSourceIndex: number | null = null;
  /** Pre-edit notation used when the transformed score is serialized again. */
  timingOriginal: ChordTimingOriginal | null = null;
  /** Small, non-metrical notes printed before this chord. */
  graceNotes: Note[] = [];
  /** Draw a vertical arpeggio wave beside this chord. */
  arpeggio = false;
  /**
   * MIDI pitches covered by the arpeggio. `null` keeps the legacy behavior
   * where every sounding note in the written chord belongs to the roll.
   */
  arpeggioPitches: number[] | null = null;
  /** Independent rolled subsets within this chord. Null keeps the legacy
   * single group described by arpeggioPitches (or the complete chord). */
  arpeggioPitchGroups: number[][] | null = null;
  dot = 0;
  beams = 0; // 减时线
  beats = 0; // 增时线
  voice = 0;
  stemUp = true;
  rest = false;
  /**
   * A non-retriggered continuation generated by a duration marker at the
   * beginning of the next slash-score group. It keeps its own rhythm column,
   * but is drawn faintly and tied to the preceding sounding chord.
   */
  transparentContinuation = false;
  beamGroup: BeamGroup | null = null;
  slurStart = false;
  slurEnd = false;
  slurEndChord: Chord | null = null;
  fermata = false;
  /** Compact ornament data; legacy fermata/arpeggio fields remain unchanged. */
  ornaments: ChordOrnament[] = [];

  hasLrc(num: number): boolean {
    for (const nt of this.notes) {
      for (const lrc of nt.lyrics) {
        if (lrc.number !== num) continue;
        if (lrc.text.length > 0) return true;
      }
    }
    return false;
  }

  add(nt: Note): void {
    this.notes.push(nt);
    nt.chord = this;
  }
}

export class Note {
  lyrics: Lyric[] = [];
  /** Session-level score editing flag. Kept in the model so playback/export
   *  can ignore a softly deleted note while the renderer still shows it. */
  softDeleted = false;
  pitch = 0;
  step = " ";
  alter = 0;
  octave = 0;
  rest = false;
  tieStart = false;
  tieEnd = false;
  tupletBegin = false;
  tupletEnd = false;
  jpOctave = 0;
  jpAlter = " "; // b,n,#
  number = "0";
  /** Optional notation-only label. Playback, pitch editing and serializers
   *  continue to use `number` / `jpOctave`; keyboard TXT can therefore print
   *  A-Z key caps without changing the musical model. */
  displayText: string | null = null;
  displayOctave: number | null = null;
  /** Optional notation-only accidental override used by alternate staff
   *  labels. A single space suppresses the accidental without changing pitch. */
  displayAlter: string | null = null;
  /** Hide the notation-only label while preserving its measured layout box. */
  displayHidden = false;
  tieNext: Note | null = null;
  tiePrev: Note | null = null;
  tuplet: Tuplet | null = null;

  constructor(public chord: Chord) {}

  static readonly pitchMap: Record<string, number> = {
    C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
  };

  getLyric(v: number): Lyric | null {
    for (const it of this.lyrics) {
      if (it.number === v || it.refrain) return it;
    }
    return null;
  }

  get absoluteTick(): Fraction {
    const ch = this.chord;
    const res = ch.position;
    const mea = ch.measure;
    return res.plus(mea.position);
  }

  /** Derives jp number/octave/alter from MusicXML-derived step/octave/alter.
   *  Used by the MusicXML import path; the .jpwabc path sets these directly. */
  init(fifths: number, stat: AccidentalStat): void {
    const str = MusicCommon.steps;
    const idx = str.indexOf(this.step);
    const wr = idx + this.octave * 7;
    let p = this.octave * 7 + idx;
    const tonicStep = MusicCommon.keyNameOfFifths(fifths).replace(/[b#]/g, "");
    const b = str.indexOf(tonicStep);
    p -= b;
    this.number = "0";
    if (!this.rest) {
      this.number = String.fromCharCode("1".charCodeAt(0) + ((p % 7 + 7) % 7));
    }
    const relative = this.alter - MusicCommon.getAlter(this.step, fifths);
    const explicit = relative > 0 ? "#" : relative < 0 ? "b" : "n";
    this.jpAlter = stat.update(this.step, this.alter) ?? (this.jpAlter === explicit ? explicit : " ");
    // The existing numbered-score register uses A/Ab/B/Bb in octave 3,
    // but Cb is still written C4. Derive this from the same tonic spelling
    // as the importer instead of maintaining an incomplete key exception list.
    const tonicOctave = (MusicCommon.getBasePitchOfKey({ fifths } as Key)
      - MusicCommon.getAlter(tonicStep, fifths) - MusicCommon.stepToPitch(tonicStep)) / 12 - 1;
    this.jpOctave = Math.floor((wr - b) / 7) - tonicOctave;
  }
}

/** JPW writes grace notes first, then the chord from low to high. Preserve
 * explicit accidentals when they already produce the intended pitch. */
export function alignJpwWrittenAccidentals(chord: Chord, basePitch: number,
  written: Record<string, number>, rewrite = true): void {
  for (const note of [...chord.graceNotes, ...[...chord.notes].sort((a, b) => a.pitch - b.pitch)]) {
    if (note.rest || note.softDeleted) continue;
    const previous = written[note.number] ?? 0;
    const actual = note.pitch - basePitch - note.jpOctave * 12 - MusicCommon.stepToPitch(note.number);
    const spelled = note.jpAlter === "#" ? 1 : note.jpAlter === "b" ? -1 : note.jpAlter === "n" ? 0 : previous;
    if (rewrite && spelled !== actual) {
      note.jpAlter = actual === previous ? " " : actual > 0 ? "#" : actual < 0 ? "b" : "n";
    }
    written[note.number] = actual;
  }
}

export class Measure {
  entries: Entry[] = [];
  key = new Key();
  time = new Time();
  keyChange = false;
  timeChange = false;
  newSystem = false;
  newPage = false;
  position = new Fraction(0);
  /** Keeps a manually moved final attack from shortening the written bar. */
  timingMinimumDuration: Fraction | null = null;
  leftBarline: BarStyle | null = null;
  barline: BarStyle | null = null;
  repeatBackward = false;
  repeatForward = false;
  endingLeft = false;
  endingNum: Set<number> | null = null;
  endingRight: StartStopDiscontinue | null = null;
  /** A short opening measure that precedes the first numbered full measure. */
  pickup = false;
  /** Printed measure number; null intentionally suppresses the pickup number. */
  displayNumber: number | null;

  constructor(public index: number) {
    this.displayNumber = index + 1;
  }

  get duration(): Fraction {
    let end: Fraction | null = null;
    for (const e of this.entries) {
      if (!(e instanceof Chord) || !e.duration) continue;
      const cur = e.position.plus(e.duration);
      if (end === null || cur.compareTo(end) > 0) end = cur;
    }
    if (end !== null) {
      return this.timingMinimumDuration && this.timingMinimumDuration.compareTo(end) > 0
        ? this.timingMinimumDuration
        : end;
    }
    if (this.timingMinimumDuration) return this.timingMinimumDuration;
    // A hand can be silent for a complete piano measure.  Keep the shared
    // measure clock moving even though this Part has no visible chord.
    return new Fraction(this.time.beats * 4, this.time.beatType);
  }

  add(chord: Chord): void {
    this.entries.push(chord);
    chord.measure = this;
  }

  autoBeamGroup(): BeamGroup[] {
    let groupLen = new Fraction(1);
    if (this.time.beatType === 8) {
      groupLen = groupLen.divInt(2);
      groupLen = groupLen.timesInt(3);
    }
    return this.autoBeamGroupLen(groupLen);
  }

  private autoBeamGroupLen(len: Fraction): BeamGroup[] {
    const res: BeamGroup[] = [new BeamGroup()];
    this.entries.sort((a, b) => a.position.compareTo(b.position));
    let curGroup: Fraction | null = null;
    for (const ent of this.entries) {
      if (!(ent instanceof Chord)) continue;
      const chord = ent;
      if (!chord.inited) throw new Error("");
      if (chord.beams === 0) continue;
      if (chord.duration!.compareTo(len) > 0) continue;
      const start = len.timesInt(chord.position.div(len).toInt());
      if (curGroup !== null) {
        if (!curGroup.equals(start)) curGroup = null;
      }
      if (curGroup === null) {
        res.push(new BeamGroup());
      }
      res[res.length - 1].add(chord);
      curGroup = start;
    }
    return res;
  }

  jp(): string {
    let res = "";
    for (const ent of this.entries) {
      if (!(ent instanceof Chord)) continue;
      const ch = ent;
      const nt = ch.notes[0];
      res += nt.number;
      for (let i = 1; i < ch.beats; i++) res += "-";
      for (let i = 1; i < ch.beams; i++) res += "/";
      res += " ";
    }
    res += "|";
    return res;
  }

  init(opts?: { keepChords?: boolean; primaryVoice?: boolean; keepArpeggios?: boolean; keyMarks?: readonly KeyMark[] }): void {
    this.removeUnused(opts?.keepChords ?? false, opts?.primaryVoice ?? false, opts?.keepArpeggios ?? false);
    this.initPitches(opts?.keyMarks);
  }

  initPitches(keys: readonly KeyMark[] = []): void {
    const stat = new AccidentalStat(this.key.fifths);
    let keyIndex = 0;
    const chords = this.entries.filter((entry): entry is Chord => entry instanceof Chord);
    if (keys.length) chords.sort((left, right) => left.position.compareTo(right.position));
    for (const ent of chords) {
      while (keyIndex < keys.length && keys[keyIndex].offset.compareTo(ent.position) <= 0) {
        stat.reset(keys[keyIndex++].fifths);
      }
      if (ent.rest) continue;
      // JPW chordVoice writes the low note first. Accidental state spans
      // equal degrees across octaves, so initialize that same written order
      // without changing the model's top-note-first layout/lyric convention.
      for (const nt of [...ent.graceNotes, ...[...ent.notes].sort((a, b) => a.pitch - b.pitch)]) nt.init(stat.fifths, stat);
    }
  }

  private removeUnused(keepChords: boolean, primaryVoice: boolean, keepArpeggios: boolean): void {
    const rem: Chord[] = [];
    const voices = this.entries
      .filter((e): e is Chord => e instanceof Chord)
      .map((ch) => ch.voice);
    const primary = voices.length > 0 ? Math.min(...voices) : 1;
    for (const ent of this.entries) {
      if (!(ent instanceof Chord)) continue;
      const ch = ent;
      if (primaryVoice ? ch.voice !== primary : ch.voice > 1) {
        rem.push(ch);
        continue;
      }
      if (keepChords || (keepArpeggios && ch.arpeggio)) continue;
      if (ch.notes.length <= 1) continue;
      let cur = -1;
      let maxPit = 0;
      const lrc: Lyric[] = [];
      ch.notes.forEach((nt, i) => {
        const p = nt.pitch;
        if (p > maxPit) {
          cur = i;
          maxPit = p;
        }
        lrc.push(...nt.lyrics);
      });
      const v = ch.notes[cur];
      v.lyrics = [];
      v.lyrics.push(...lrc);
      ch.notes = [v];
    }
    this.entries = this.entries.filter((e) => !(e instanceof Chord && rem.includes(e)));
  }

  parseEndingNum(s: string | null): Set<number> | null {
    if (s === null) return null;
    const res = new Set<number>();
    for (const it of s.split(",")) {
      const t = it.trim();
      if (t.length === 0) continue;
      res.add(parseInt(t, 10));
    }
    return res;
  }

  lrc(num: number): string {
    let res = "";
    for (const ent of this.entries) {
      if (!(ent instanceof Chord)) continue;
      for (const nt of ent.notes) {
        for (const lrc of nt.lyrics) {
          if (lrc.number !== num) continue;
          res += lrc.text;
        }
      }
    }
    return res;
  }

  lineBreak(pg: boolean): void {
    const lb = new LineBreak(this);
    lb.newPage = pg;
    this.entries.push(lb);
  }
}

export class Part {
  measures: Measure[] = [];
  /** Piano documents use two Parts as independently editable hands. */
  hand: "right" | "left" | null = null;
  /** Full-score grouping label. Parts with the same name form one instrument. */
  instrumentName = "";
  /** Vertical order inside the instrument group; 1 is the top voice. */
  voiceIndex = 1;
  /** Original MIDI track when this part was created by MIDI import. */
  sourceTrack: number | null = null;

  jp(): string {
    let res = "";
    for (const m of this.measures) res += m.jp();
    return res;
  }

  getVerseCount(beg: number, end: number): number {
    const num = new Set<number>();
    this.measures.forEach((m, idx) => {
      if (idx < beg || idx >= end) return;
      for (const ent of m.entries) {
        if (!(ent instanceof Chord)) continue;
        for (const n of ent.notes) for (const l of n.lyrics) num.add(l.number);
      }
    });
    return num.size;
  }
}

export enum PlaySpecKind {
  Dacapo,
  DalSegno,
  ToCoda,
  Fine,
}

export class JumpSpec {
  value: unknown = null;
  constructor(public kind: PlaySpecKind) {}
}

export class PlayData {
  coda = new Map<string, TimePosition>();
  segno = new Map<string, TimePosition>();
  jumpTo = new Map<TimePosition, JumpSpec>();
  measures: PlayItem[] = [];
  hasRepeat = false;
  isSimpple = false; // no repeat, only multiple verse

  get noRepeat(): boolean {
    if (this.hasRepeat) return false;
    if (this.coda.size > 0 || this.segno.size > 0) return false;
    if (this.jumpTo.size > 0) return false;
    return true;
  }
}

export class TimePosition {
  mid = 0;
  pass = 0;
  offset = new Fraction(0);
  constructor(m?: number, t?: Fraction) {
    if (m !== undefined && t !== undefined) {
      if (m < 0) throw new Error("");
      this.mid = m;
      this.offset = t;
    }
  }
  compareTo(a: TimePosition): number {
    const diff = this.mid - a.mid;
    if (diff !== 0) return diff;
    return this.offset.minus(a.offset).compareTo(new Fraction(0));
  }
}

export class PlayItem extends TimePosition {
  end = 0;
  endOfPass = false;
  clone(): PlayItem {
    const p = new PlayItem();
    p.mid = this.mid;
    p.pass = this.pass;
    p.offset = this.offset;
    p.end = this.end;
    p.endOfPass = this.endOfPass;
    return p;
  }
}

export enum EndingType {
  None,
  Start,
  Discontinue,
}

export type TempoMarkKind = "accel" | "rit" | "tempo";
export type TempoBeatUnit = "quarter" | "dotted-quarter" | "eighth";

/** Convert the internal quarter-note BPM to the number printed for a beat unit. */
export function tempoBpmForUnit(quarterBpm: number, unit: TempoBeatUnit): number {
  if (unit === "eighth") return quarterBpm * 2;
  if (unit === "dotted-quarter") return quarterBpm / 1.5;
  return quarterBpm;
}

/** Convert a displayed metronome value back to internal quarter-note BPM. */
export function quarterBpmFromUnit(displayBpm: number, unit: TempoBeatUnit): number {
  if (unit === "eighth") return displayBpm / 2;
  if (unit === "dotted-quarter") return displayBpm * 1.5;
  return displayBpm;
}

export function formatTempoBpm(bpm: number): string {
  const rounded = Math.round(Math.max(0.1, bpm) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** A score-level tempo annotation anchored to one notated measure position. */
export class TempoMark {
  measure = 0;
  offset = new Fraction(0);
  kind: TempoMarkKind = "tempo";
  bpm: number | null = null;
  beatUnit: TempoBeatUnit = "quarter";
  /** Soft deletion keeps the mark visible as a translucent restore target. */
  softDeleted = false;
}

/** A precise local key-signature change used by notation input and JPW. */
export class KeyMark {
  constructor(
    public measure = 0,
    public offset = new Fraction(0),
    public fifths = 0,
  ) {}
}

export function keyMarksByMeasure(marks: readonly KeyMark[]): Map<number, KeyMark[]> {
  const byMeasure = new Map<number, KeyMark[]>();
  for (const mark of marks) {
    const group = byMeasure.get(mark.measure);
    if (group) group.push(mark);
    else byMeasure.set(mark.measure, [mark]);
  }
  for (const group of byMeasure.values()) group.sort((a, b) => a.offset.compareTo(b.offset));
  return byMeasure;
}

export type ChordOrnament =
  | { kind: "upper-mordent" }
  | { kind: "lower-mordent" }
  /** Nominal member division used by a semantic trill. 128 is an internal
   * value reached only when a configured 64th-note grid is subdivided; it is
   * not exposed as a normal toolbar/input division. */
  | { kind: "trill"; subdivision: 128 | 64 | 32 | 16 | 8 };

/** A rolled gesture spanning notes in more than one part/voice. */
export class CrossPartArpeggio {
  measure = 0;
  offset = new Fraction(0);
  parts: number[] = [];
  pitches: Array<{ part: number; pitch: number }> = [];
  direction: "up" | "down" = "up";
}

/** Free text anchored to a score position, for example a local instruction. */
export class ScoreTextMark {
  /** Part/voice row containing the anchored text; 0 keeps legacy global marks. */
  partIndex = 0;
  measure = 0;
  offset = new Fraction(0);
  text = "";
  placement: "above" | "below" | "left" | "right" = "above";
}

export class Score {
  parts: Part[] = [];
  /**
   * The opening meter came from an explicit editable notation setting rather
   * than a MIDI-style pickup encoding.  A complete 3/4 first measure followed
   * by 4/4 must therefore stay 3/4 when layout normalizes genuine anacruses.
   */
  openingMeterIsAuthoritative = false;
  /** True when parts[0]/parts[1] form a paired right/left-hand jianpu system. */
  piano = false;
  /** True when all parts are synchronized rows of a multi-instrument full score. */
  ensemble = false;
  /** Playback/export tempo. Old files without Tempo keep the historical 90 BPM default. */
  tempoBpm = 90;
  /** Printed beat unit; playback/export remain normalized to quarter-note BPM. */
  tempoBeatUnit: TempoBeatUnit = "quarter";
  /** Imported accelerando/ritardando and settled-tempo annotations. */
  tempoMarks: TempoMark[] = [];
  /** Precise key changes; Measure.key/keyChange remain the rendering cache. */
  keyMarks: KeyMark[] = [];
  /** Cross-part rolled chords, kept separate from Chord.arpeggio. */
  crossPartArpeggios: CrossPartArpeggio[] = [];
  /** User-entered text/technique marks anchored to the score timeline. */
  textMarks: ScoreTextMark[] = [];
  /** Persisted per-source-chord move/length deltas used by direct score editing. */
  noteTimingEdits: Array<{
    part: number;
    chord: number;
    move: string;
    duration: string;
  }> = [];
  composer = "";
  lyricist = "";
  creator = new Map<string, string>();
  credit: Credit[] = [];
  title = "";
  subtitle = "";
  headerTypography?: HeaderTypography;
  arranger = "";
  /** Displayed before the first paired piano system. */
  instrumentName = "";
  playData = new PlayData();

  clearSystemBreak(): void {
    for (const p of this.parts) {
      for (const m of p.measures) {
        m.newPage = false;
        m.newSystem = false;
        m.entries = m.entries.filter((e) => !(e instanceof LineBreak));
      }
    }
  }

  doRepeat(repeat: RepeatSpec): void {
    for (const it of repeat.items) {
      const pit = new PlayItem();
      pit.mid = it.first;
      pit.end = it.last + 1;
      pit.pass = it.verse;
      this.playData.measures.push(pit);
    }
  }

  parseRepeatInf(): void {
    const rep = new RepeatProcessor(this);
    const pos = new TimePosition();
    pos.pass = 1;
    const measures = this.parts[0].measures;
    while (pos.mid < measures.length) {
      const end = rep.process(pos);
      if (end) break;
      if (pos.pass > 10) break;
      if (rep.result.length > 20) break;
    }
    let repeatByVerse = true;
    for (const m of rep.result) {
      const mea = measures[m.end - 1];
      let repStart = m.mid;
      for (let mid = m.mid; mid < m.end; mid++) {
        if (measures[mid].repeatForward) repStart = mid;
      }
      if (!mea.repeatBackward) continue;
      const verseCnt = rep.getPassCountByLrc(repStart, m.end);
      if (verseCnt > 1) repeatByVerse = false;
    }
    this.playData.isSimpple = rep.result.length === 1;
    if (repeatByVerse) rep.repeatByLyric();
    this.playData.measures = [];
    this.playData.measures.push(...rep.result);
    for (const m of measures) {
      if (m.repeatBackward) this.playData.hasRepeat = true;
    }
  }

  jp(): string {
    return this.parts[0].jp();
  }

  lrc(num: number): string {
    let res = "";
    for (const p of this.parts) for (const m of p.measures) res += m.lrc(num);
    return res;
  }
}

function sameTime(left: Time, right: Time): boolean {
  return left.beats === right.beats && left.beatType === right.beatType;
}

/**
 * Normalize an opening anacrusis without stretching its real duration.
 *
 * Some MIDI files encode the pickup itself as a temporary short meter
 * (for example 6/16 followed by 4/4). Other import paths keep the full meter
 * but simply produce a short first measure. Both forms represent the same
 * notation: the header uses the governing full meter, the pickup is
 * unnumbered, and the following full measure is measure 1 without a repeated
 * inline time signature.
 */
export function normalizeOpeningPickup(score: Score): boolean {
  const firstMeasures = score.parts
    .map((part) => part.measures[0])
    .filter((measure): measure is Measure => measure !== undefined);
  if (firstMeasures.length === 0) return false;

  const first = firstMeasures[0];
  const second = score.parts
    .map((part) => part.measures[1])
    .find((measure): measure is Measure => measure !== undefined) ?? null;
  const firstMeterDuration = first.time.beats * 4 / first.time.beatType;
  const firstActualDuration = Math.max(...firstMeasures.map((measure) => measure.duration.toFloat()));
  const tolerance = 1 / 192 + 1e-8;
  const explicitlyMarked = firstMeasures.some((measure) =>
    measure.pickup || measure.displayNumber === null);
  const shortInFullMeter = firstActualDuration < firstMeterDuration - tolerance;
  const encodedAsShortMeter = !score.openingMeterIsAuthoritative && second !== null &&
    second.timeChange &&
    !sameTime(first.time, second.time) &&
    firstMeterDuration < second.time.beats * 4 / second.time.beatType - tolerance &&
    firstActualDuration <= firstMeterDuration + tolerance;
  if (!explicitlyMarked && !shortInFullMeter && !encodedAsShortMeter) return false;

  const governingTime = encodedAsShortMeter || (
    explicitlyMarked &&
    second !== null &&
    !sameTime(first.time, second.time) &&
    firstActualDuration < second.time.beats * 4 / second.time.beatType - tolerance
  )
    ? second!.time
    : first.time;

  for (const part of score.parts) {
    const opening = part.measures[0];
    if (!opening) continue;
    opening.pickup = true;
    opening.displayNumber = null;
    opening.time = new Time(governingTime.beats, governingTime.beatType);
    opening.timeChange = false;

    let number = 1;
    for (let index = 1; index < part.measures.length; index++) {
      const measure = part.measures[index];
      measure.displayNumber = number++;
      if (index === 1 && sameTime(measure.time, governingTime)) {
        measure.timeChange = false;
      }
    }
  }
  return true;
}

/** Meter printed in the publication header, independent of pickup length. */
export function scoreOpeningTime(score: Score): Time {
  const measures = score.parts[0]?.measures;
  if (!measures || measures.length === 0) return new Time();
  if (!measures[0].pickup) return measures[0].time;
  return measures.find((measure, index) => index > 0 && !measure.pickup)?.time ?? measures[0].time;
}

export class RepeatProcessor {
  inEnding = false;
  endingActive = false;
  loopStart = 0;
  passCount = -1;
  inJump = false;
  result: PlayItem[] = [];

  constructor(public score: Score) {}

  private doJump(m: TimePosition, t: TimePosition): void {
    this.inJump = true;
    m.mid = t.mid;
    const cur = new PlayItem();
    cur.pass = m.pass;
    cur.mid = t.mid;
    cur.end = t.mid + 1;
    cur.offset = t.offset;
    this.result.push(cur);
  }

  play(m: TimePosition): boolean {
    const p0 = this.score.parts[0];
    const mid = m.mid;
    const mea = p0.measures[mid];
    const tbeg = new TimePosition(mid, new Fraction(0));
    const tend = new TimePosition(mid, mea.duration);
    let res = false;
    let seg: string | null = null;
    let tocoda: string | null = null;
    let dacapo = false;
    for (const [t, v] of this.score.playData.jumpTo) {
      if (t.compareTo(tbeg) < 0) continue;
      if (t.compareTo(tend) > 0) continue;
      if (!this.inJump && v.kind === PlaySpecKind.DalSegno) seg = v.value as string;
      if (v.kind === PlaySpecKind.Dacapo) dacapo = true;
      if (this.inJump && v.kind === PlaySpecKind.ToCoda) tocoda = v.value as string;
      if (this.inJump && v.kind === PlaySpecKind.Fine) res = true;
    }
    let newItem = false;
    if (this.result.length === 0) {
      newItem = true;
    } else {
      const last = this.result[this.result.length - 1];
      if (mid !== last.end || m.pass !== last.pass) newItem = true;
      else last.end += 1;
    }
    if (newItem) {
      const cur = new PlayItem();
      cur.pass = m.pass;
      cur.mid = mid;
      cur.end = mid + 1;
      this.result.push(cur);
    }
    const pd = this.score.playData;
    if (seg !== null) {
      let t = pd.segno.get(seg);
      if (t === undefined) t = new TimePosition(parseInt(seg, 10) - 1, new Fraction(0));
      this.doJump(m, t);
    }
    if (tocoda !== null) {
      let t = pd.coda.get(tocoda);
      if (t === undefined) t = new TimePosition(parseInt(tocoda, 10) - 1, new Fraction(0));
      this.doJump(m, t);
      this.inJump = false;
    }
    if (dacapo) {
      m.pass++;
      m.mid = -1;
      this.inJump = true;
    }
    return res;
  }

  private getPassCountByEnding(mid: number): number {
    let res = 0;
    const meas = this.score.parts[0].measures;
    let idx = mid;
    while (idx < meas.length) {
      const mif = meas[idx++];
      const nums = mif.endingNum;
      if (!nums) continue;
      for (const n of nums) if (n > res) res = n;
      if (mif.endingRight === StartStopDiscontinue.DISCONTINUE) break;
    }
    return res;
  }

  private onStartEnding(mif: Measure, pass: number): void {
    if (this.inJump) return;
    this.inEnding = true;
    this.endingActive = mif.endingNum?.has(pass) === true;
  }

  private onRightEnding(m: TimePosition, dist: boolean): void {
    if (this.inJump) return;
    this.endingActive = false;
    this.inEnding = false;
    if (dist) {
      m.pass = 1;
      this.passCount = -1;
    }
  }

  onForward(mid: number, pass: number): void {
    if (this.inJump) return;
    if (pass > 1) return;
    this.loopStart = mid;
  }

  onBackward(m: TimePosition, mif: Measure): void {
    if (this.inJump) return;
    if (m.pass < this.passCount) {
      m.mid = this.loopStart;
      m.pass++;
    } else {
      m.mid++;
      if (mif.endingRight === null) m.pass = 1;
    }
  }

  update(m: TimePosition): boolean {
    let active = true;
    if (this.inEnding) active = this.endingActive;
    if (active) return this.play(m);
    return false;
  }

  private getPassCountByLrcAll(): number {
    const meas = this.score.parts[0].measures;
    return this.getPassCountByLrc(0, meas.length);
  }

  getPassCountByLrc(beg: number, end: number): number {
    return this.score.parts[0].getVerseCount(beg, end);
  }

  process(m: TimePosition): boolean {
    const p0 = this.score.parts[0];
    if (m.mid < 0) throw new Error("");
    const mif = p0.measures[m.mid];
    if (mif.endingLeft) {
      if (this.passCount < 0) this.passCount = this.getPassCountByEnding(m.mid);
      this.onStartEnding(mif, m.pass);
    }
    if (mif.repeatForward) this.onForward(m.mid, m.pass);
    const fine = this.update(m);
    if (fine) return true;
    if (mif.endingRight !== null) {
      this.onRightEnding(m, mif.endingRight === StartStopDiscontinue.DISCONTINUE);
    }
    if (!this.inJump && mif.repeatBackward) {
      if (this.passCount < 0) {
        const beg = this.result[this.result.length - 1].mid;
        this.passCount = this.getPassCountByLrc(beg, m.mid + 1);
        if (this.passCount <= 1) this.passCount = 2;
      }
      this.onBackward(m, mif);
    } else {
      m.mid++;
    }
    if (m.mid < 0) {
      console.error("BAD Repeat Info");
      return true;
    }
    return m.mid === p0.measures.length;
  }

  repeatByLyric(): boolean {
    const pass = this.getPassCountByLrcAll();
    if (pass <= 1) return false;
    const itemCnt = this.result.length;
    let cur = 1;
    for (let i = 1; i < pass; i++) {
      cur++;
      for (let idx = 0; idx < itemCnt; idx++) {
        const it = this.result[idx].clone();
        it.pass = cur;
        this.result.push(it);
      }
      this.result[this.result.length - 1].endOfPass = true;
    }
    return true;
  }
}

export class RepeatSpecItem {
  constructor(
    public first: number,
    public last: number,
    public verse: number,
  ) {}
  toString(): string {
    return `${this.first}-${this.last}V${this.verse}`;
  }
}

export class RepeatSpec {
  items: RepeatSpecItem[] = [];
  constructor(s: string) {
    for (const it of s.split("\n")) {
      const arr = it.split("V");
      const v = parseInt(arr[1], 10);
      const rng = arr[0].split("-");
      const first = parseInt(rng[0], 10) - 1;
      const last = parseInt(rng[rng.length - 1], 10) - 1;
      this.items.push(new RepeatSpecItem(first, last, v));
    }
  }
}
