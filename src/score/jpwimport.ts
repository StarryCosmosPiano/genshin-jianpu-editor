// Ported from JpwImport (mp/score/jpw.kt lines 13-340).
// Builds a Score from a parsed .jpwabc JpwFile (the .jpwabc edit path).

import { approximateFraction, Fraction } from "../common/fraction";
import { setChordArpeggioPitchGroups } from "./arpeggio";
import { parseHeaderTypography } from "./header-typography";
import {
  JpwFile,
  RepeatSection,
  VoiceSection,
  WordsSection,
  WordsSegment,
} from "../jpword/jpwfile";
import type { NoteContext } from "../jpword/parser/JpwabcParser";
import {
  alignJpwWrittenAccidentals,
  BarStyle,
  BarlineEntry,
  Chord,
  Credit,
  Tuplet,
  Key,
  LineBreak,
  Measure,
  MusicCommon,
  Note,
  Lyric,
  normalizeOpeningPickup,
  Part,
  PlayItem,
  RepeatSpec,
  Score,
  KeyMark,
  keyMarksByMeasure,
  CrossPartArpeggio,
  ScoreTextMark,
  type ChordOrnament,
  TempoMark,
  Time,
} from "./score";
import {
  applyNoteTimingEdits,
  applyExplicitNoteTies,
  normalizeScoreRhythmicSpelling,
  parseJpwNoteTimingEdits,
} from "./note-timing";

class JpState {
  tuplet: Tuplet | null = null;
  innerSlur = false;
  constructor(readonly part: Part) {}
  alter: Record<string, number> = {};
  writtenAlter: Record<string, number> = {};
  basePitch = 0;
  fifths = 0;
}

function unescape(str: string): string {
  return str.replace(/\\n/g, "\n");
}

function calcPitch(stat: JpState, nt: Note): void {
  if (nt.number === "0") {
    nt.pitch = 0;
    nt.rest = true;
    return;
  }
  let res = stat.basePitch;
  res += nt.jpOctave * 12;
  res += MusicCommon.stepToPitch(nt.number);
  nt.step = MusicCommon.jpToStep(nt.number, stat.basePitch, stat.fifths);
  switch (nt.jpAlter) {
    case " ": break;
    case "b": stat.alter[nt.number] = -1; break;
    case "n": delete stat.alter[nt.number]; break;
    case "#": stat.alter[nt.number] = 1; break;
  }
  res += stat.alter[nt.number] ?? 0;
  nt.pitch = res;
  // JPW accidentals are relative to the scale degree. In a flat key #b
  // cancels the previous degree alteration and restores the key's flat; it
  // must not be erased or interpreted as a natural of the absolute letter.
  nt.alter = MusicCommon.getAlter(nt.step, stat.fifths) + (stat.alter[nt.number] ?? 0);
  nt.octave = (nt.pitch - nt.alter - MusicCommon.stepToPitch(nt.step)) / 12 - 1;
}

/** Parentheses have the same visual shape for slurs and ties in JPW text.
 *  When every chord under the arc contains the same sounding pitches, restore
 *  an adjacent semantic tie chain.  In particular `(A A A)` becomes
 *  `A -> A -> A`, rather than the old A -> last-A shortcut that retriggered
 *  the middle chord.  A phrase containing any different chord remains a slur. */
function convertSamePitchSlurToTie(chords: readonly Chord[]): boolean {
  if (chords.length < 2) return false;
  const sounding = chords.map((chord) =>
    chord.notes.filter((note) => !note.rest).sort((a, b) => a.pitch - b.pitch));
  const first = sounding[0];
  if (first.length === 0) return false;
  if (sounding.some((notes) =>
    notes.length !== first.length ||
    notes.some((note, index) => note.pitch !== first[index].pitch))) return false;

  for (let chordIndex = 0; chordIndex < sounding.length - 1; chordIndex++) {
    const starts = sounding[chordIndex];
    const ends = sounding[chordIndex + 1];
    for (let noteIndex = 0; noteIndex < starts.length; noteIndex++) {
      const start = starts[noteIndex];
      const end = ends[noteIndex];
      start.tieStart = true;
      start.tieNext = end;
      end.tieEnd = true;
      end.tiePrev = start;
    }
  }
  for (const chord of chords) {
    chord.slurStart = false;
    chord.slurEnd = false;
    chord.slurEndChord = null;
  }
  return true;
}

function makeChord(note: NoteContext, mea: Measure, stat: JpState): Chord {
  const res = new Chord(mea);
  res.beats = 1;
  let txt = note.Note().getText();
  const group = /\{\(([0-9])\}/.exec(txt);
  if (group) {
    if (stat.tuplet) throw new Error("JPW_TUPLET_NESTED");
    txt = txt.replace(group[0], "");
  }
  // 演奏记号 {DunYin|BoYin|YanYin|ZhongYin}（Jpwabc.g4 Articulation）。目前仅渲染延音(fermata)。
  const artMatch = txt.match(/\{(?:DunYin|BoYin|YanYin|ZhongYin)(?:,(?:DunYin|BoYin|YanYin|ZhongYin))*\}/);
  if (artMatch) {
    if (artMatch[0].includes("YanYin")) res.fermata = true;
    txt = txt.replace(artMatch[0], "");
  }

  // Strip JP-Word control blocks before looking for pitches.  Otherwise the
  // numbers in `{C:...}` can be mistaken for notes.  Chords use the existing
  // grammar form `[135]`; every pitch becomes a Note in one Chord and is later
  // rendered as a vertical numbered stack.
  let musical = txt.replace(/\{C:[^}]*\}/g, "");
  const graceMatch = musical.match(/\{((?:(?:#b|#|b)?[0-7](?:[,'gd])*)+)\}/);
  if (graceMatch) musical = musical.replace(graceMatch[0], "");
  const bracket = musical.match(/\[([^\]]+)\]/);
  const pitchSource = bracket?.[1] ?? musical;
  const pitchTexts = pitchSource.match(/(?:#b|#|b)?[0-7](?:[,'gd])*/g) ?? [];
  if (pitchTexts.length === 0) throw new Error("note without pitch");
  const parsePitch = (pitchText: string): Note => {
    const nt = new Note(res);
    const num = pitchText.match(/[0-7]/)?.[0];
    if (!num) throw new Error("note without pitch number");
    nt.number = num;
    if (pitchText.startsWith("#b")) nt.jpAlter = "n";
    else if (pitchText.startsWith("#")) nt.jpAlter = "#";
    else if (pitchText.startsWith("b")) nt.jpAlter = "b";
    nt.jpOctave = (pitchText.match(/'/g)?.length ?? 0) - (pitchText.match(/,/g)?.length ?? 0);
    calcPitch(stat, nt);
    return nt;
  };
  const gracePitches = graceMatch?.[1].match(/(?:#b|#|b)?[0-7](?:[,'gd])*/g) ?? [];
  for (const pitchText of gracePitches) {
    res.graceNotes.push(parsePitch(pitchText));
  }
  for (const pitchText of pitchTexts) {
    res.add(parsePitch(pitchText));
  }
  // Keep the melodic/top note at index 0 because lyrics, ties, selection and
  // several legacy code paths intentionally use notes[0].
  res.notes.sort((a, b) => b.pitch - a.pitch);
  alignJpwWrittenAccidentals(res, stat.basePitch, stat.writtenAlter);
  const nt = res.notes[0];
  res.rest = res.notes.every((n) => n.rest);

  if (group) {
    stat.tuplet = new Tuplet(nt, nt, Number(group[1]), undefined, stat.part);
    stat.tuplet.voiceIndex = stat.part.voiceIndex;
    nt.tupletBegin = true;
  }
  const tuplet = stat.tuplet;
  if (tuplet) {
    tuplet.last = nt;
    for (const member of res.notes) member.tuplet = tuplet;
  }
  const writtenPitch = bracket?.[0] ?? pitchTexts[0]!;
  for (const ch of musical.replace(writtenPitch, "")) {
    switch (ch) {
      case "_": res.beams += 1; break;
      case "-": res.beats++; break;
      case ".": res.dot++; break;
      case "(": res.slurStart = true; break;
      case ")":
        if (stat.innerSlur) {
          res.slurEnd = true;
          stat.innerSlur = false;
        } else if (stat.tuplet) {
          stat.tuplet = null;
          nt.tupletEnd = true;
        } else {
          res.slurEnd = true;
        }
        break;
      default: break;
    }
  }
  if (stat.tuplet && !group && res.slurStart) stat.innerSlur = true;
  let dur = new Fraction(res.beats);
  if (res.dot === 1) {
    dur = dur.timesInt(3);
    dur = dur.divInt(2);
  }
  if (tuplet) dur = tuplet.actualMemberDuration(dur);
  dur = dur.divInt(1 << res.beams);
  res.duration = dur;
  return res;
}

function updateTimeInf(part: Part): void {
  let position = new Fraction(0);
  const tuplets = new Set<Tuplet>();
  for (const measure of part.measures) {
    measure.position = position;
    // A closing barline with no notes still owns one metered bar of silence.
    let offset = measure.entries.some(entry => entry instanceof Chord) ? new Fraction(0) : measure.duration;
    for (const entry of measure.entries) {
      entry.position = offset;
      if (entry instanceof Chord) {
        offset = offset.plus(entry.duration!);
        const tuplet = entry.notes[0]?.tuplet;
        if (tuplet) tuplets.add(tuplet);
      } else {
        entry.duration = new Fraction(0);
      }
    }
    position = position.plus(offset);
  }
  for (const tuplet of tuplets) tuplet.refreshTiming();
}

function makePart(
  sec: VoiceSection,
  key: Key,
  ts: Time,
  keyChanges: readonly KeyMark[],
): Part {
  const res = new Part();
  res.hand = sec.hand;
  res.instrumentName = sec.instrumentName ?? "";
  res.voiceIndex = sec.voiceIndex ?? 1;
  const data = sec.voiceData;
  let mea: Measure | null = null;
  let newMeasure = false;
  let slurChords: Chord[] | null = null;
  const stat = new JpState(res);
  stat.basePitch = MusicCommon.getBasePitchOfKey(key);
  stat.fifths = key.fifths;
  let mid = 0;
  let currentTime = new Time(ts.beats, ts.beatType);
  let pendingTimeChange = false;
  let pendingRepeatForward = false;
  let keyIndex = 0;
  let offset = new Fraction(0);

  for (const e of data.entry_list()) {
    const noteCtx = e.note();
    const barlineCtx = e.barline();
    const linebreakCtx = e.linebreak();
    const timeCtx = e.timesig();
    const bar = barlineCtx?.Barline().getText();
    if (bar === "|:") newMeasure = true;
    if (noteCtx || barlineCtx) {
      if (mea === null || newMeasure) {
        offset = new Fraction(0);
        stat.alter = {};
        stat.writtenAlter = {};
        mea = new Measure(mid);
        mea.time = new Time(currentTime.beats, currentTime.beatType);
        mea.timeChange = mid > 0 && pendingTimeChange;
        mea.repeatForward = pendingRepeatForward || bar === "|:";
        if (mea.repeatForward) mea.leftBarline = BarStyle.HEAVY_LIGHT;
        pendingRepeatForward = false;
        pendingTimeChange = false;
        mid++;
        res.measures.push(mea);
        newMeasure = false;
      }
      // KeyChanges uses real quarter-note offsets, including inside tuplets.
      // A change during a sustained note governs the next attack in either bar.
      while (keyIndex < keyChanges.length) {
        const mark = keyChanges[keyIndex];
        if (mark.measure > mea.index ||
          (mark.measure === mea.index && mark.offset.compareTo(offset) > 0)) break;
        stat.fifths = mark.fifths;
        stat.basePitch = MusicCommon.getBasePitch(MusicCommon.keyNameOfFifths(mark.fifths));
        stat.alter = {};
        stat.writtenAlter = {};
        if (mark.measure === mea.index && mark.offset.equals(0) && mea.index > 0) mea.keyChange = true;
        keyIndex++;
      }
      if (offset.equals(0)) mea.key.fifths = stat.fifths;
    }
    if (noteCtx && mea) {
      const chord = makeChord(noteCtx, mea, stat);
      offset = offset.plus(chord.duration!);
      // A serialized tie-chain middle chord is written as `(A (A) A)`, so it
      // simultaneously closes one arc and opens the next.  Pairing the first
      // segment clears its visual slur flags; retain this fact before pairing
      // so the same chord can still seed the following segment.
      const startsFollowingSlur = chord.slurStart;
      if (slurChords !== null && !slurChords.includes(chord)) slurChords.push(chord);
      if (chord.slurEnd) {
        if (slurChords !== null && !convertSamePitchSlurToTie(slurChords)) {
          slurChords[0].slurEndChord = chord;
        }
        slurChords = null;
      }
      if (startsFollowingSlur) {
        chord.slurStart = true;
        slurChords = [chord];
      }
      mea.entries.push(chord);
    } else if (bar && mea) {
      // A forward repeat is the left edge of its own measure. All other
      // supported boundaries close the current measure, including an empty one.
      if (bar === "|:") continue;
      const ent = new BarlineEntry(mea);
      switch (bar) {
        case "|": ent.style = BarStyle.REGULAR; break;
        case "|]": ent.style = BarStyle.LIGHT_HEAVY; break;
        case "[|]": ent.style = BarStyle.NONE; break;
        case "||": ent.style = BarStyle.LIGHT_LIGHT; break;
        case ":|": case ":|:": case "::":
          ent.style = BarStyle.LIGHT_HEAVY;
          mea.repeatBackward = true;
          pendingRepeatForward = bar !== ":|";
          break;
        default: throw new Error(`bad barline: ${bar}`);
      }
      mea.entries.push(ent);
      mea.barline = ent.style;
      newMeasure = true;
    } else if (timeCtx) {
      const match = /^(\d+)\/(\d+)/.exec(timeCtx.TimeSig().getText());
      if (match) {
        const beats = parseInt(match[1], 10);
        const beatType = parseInt(match[2], 10);
        if (beats > 0 && [2, 4, 8, 16].includes(beatType)) {
          currentTime = new Time(beats, beatType);
          pendingTimeChange = true;
        }
      }
    } else if (linebreakCtx) {
      const ret = linebreakCtx.Return().getText();
      const args = substringBefore(substringAfter(ret, "("), ")").split(",");
      let pg = false;
      if (args.length >= 4) pg = args[3].toLowerCase() === "true";
      mea?.lineBreak(pg);
    }
    // TextContext / TimesigContext / prelude: ignored (as in original)
  }

  updateTimeInf(res);
  if (stat.tuplet) throw new Error("JPW_TUPLET_UNCLOSED");
  return res;
}

function parseAnnotations(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function parseKeyOffset(raw: unknown): Fraction | null {
  if (typeof raw === "number") return raw >= 0 && raw <= Number.MAX_SAFE_INTEGER ? approximateFraction(raw) : null;
  if (typeof raw !== "string" || !/^\d+(?:\/[1-9]\d*)?$/.test(raw)
    || !raw.split("/").every(component => Number.isSafeInteger(Number(component)))) return null;
  return Fraction.fromString(raw);
}

function parseKeyMarks(text: string | null, annotations: Record<string, unknown> | null): KeyMark[] {
  const result = new Map<string, KeyMark>();
  const add = (measure: number, offset: Fraction | null, fifths: number): void => {
    if (!Number.isSafeInteger(measure) || measure < 0 || !offset
      || !Number.isInteger(fifths) || fifths < -7 || fifths > 7) return;
    result.set(`${measure}@${offset}`, new KeyMark(measure, offset, fifths));
  };
  // Files written during the transition may carry both fields. KeyChanges is
  // authoritative at a shared position; keep distinct legacy-only changes.
  for (const item of Array.isArray(annotations?.keyMarks) ? annotations.keyMarks : []) {
    if (item && typeof item === "object") add(Number(item.measure), parseKeyOffset(item.offset), Number(item.fifths));
  }
  for (const token of text?.split(";") ?? []) {
    const match = /^(\d+)(?:@([^=]+))?\s*=\s*([^;]+)$/.exec(token.trim());
    if (!match) continue;
    const measure = parseInt(match[1], 10) - 1;
    const offset = parseKeyOffset(match[2]?.trim() ?? "0");
    const raw = match[3].trim();
    const numeric = /^-?\d+$/.test(raw) ? parseInt(raw, 10) : null;
    const fifths = numeric ?? MusicCommon.keyNameToFifth(raw);
    add(measure, offset, fifths);
  }
  return [...result.values()].sort((a, b) => a.measure - b.measure || a.offset.compareTo(b.offset));
}

function applyTitleAnnotations(
  score: Score,
  tempoText: string | null,
  arpeggioText: string | null,
  value: Record<string, unknown> | null,
): void {
  for (const token of tempoText?.split(";") ?? []) {
    const match = /^(\d+)@([^=]+)=(accel|rit|tempo)(?::(\d+(?:\.\d+)?))?$/.exec(token.trim());
    if (!match) continue;
    const measure = parseInt(match[1], 10) - 1;
    const offset = Fraction.fromString(match[2]);
    if (measure < 0 || !Number.isFinite(offset.toFloat())) continue;
    const mark = new TempoMark();
    mark.measure = measure;
    mark.offset = offset;
    mark.kind = match[3] as TempoMark["kind"];
    mark.bpm = match[4] ? Math.max(0.1, parseFloat(match[4])) : null;
    if (mark.kind === "tempo" && mark.bpm === null) continue;
    score.tempoMarks.push(mark);
  }

  for (const token of arpeggioText?.split(";") ?? []) {
    const match = /^(\d+):(\d+)@(.+)$/.exec(token.trim());
    if (!match) continue;
    const part = score.parts[parseInt(match[1], 10) - 1];
    const measure = part?.measures[parseInt(match[2], 10) - 1];
    if (!measure) continue;
    const offset = Fraction.fromString(match[3]);
    const chord = measure.entries.find((entry): entry is Chord =>
      entry instanceof Chord && entry.position.equals(offset));
    if (chord) chord.arpeggio = true;
  }

  // New annotations are deliberately JSON so unknown future fields can be
  // ignored without making an otherwise valid JPW file unloadable.
  if (!value) return;
  applyExplicitNoteTies(score, value.noteTies);
  const number = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const fraction = (v: unknown): Fraction | null => {
    if (typeof v !== "string" && typeof v !== "number") return null;
    try {
      const f = Fraction.fromString(String(v));
      return Number.isFinite(f.toFloat()) ? f : null;
    } catch { return null; }
  };
  // Musical membership is defined by the written bracket. Optional input
  // properties preserve voice ownership and the binary grid used on removal.
  for (const item of Array.isArray(value.tupletInputs) ? value.tupletInputs : []) {
    if (!item || !Number.isInteger(item.part) || !Number.isInteger(item.measure)) continue;
    const measure = score.parts[item.part]?.measures[item.measure];
    const offset = fraction(item.offset);
    const start = measure?.entries.find((entry): entry is Chord =>
      entry instanceof Chord && offset !== null && entry.position.equals(offset));
    const group = start?.notes.find(note => note.tupletBegin)?.tuplet;
    if (!group || group.ratioNumerator !== item.count) continue;
    if (item.scope === "voice") {
      group.scope = "voice";
      group.partIndex = item.part;
      if (Number.isInteger(item.voice) && item.voice > 0) group.voiceIndex = item.voice;
    }
    const unit = fraction(item.writtenUnit), restore = fraction(item.restoreUnit);
    if (unit && unit.compareTo(new Fraction(0)) > 0) group.writtenUnit = unit;
    if (restore && restore.compareTo(new Fraction(0)) > 0) group.binaryRestoreUnit = restore;
  }
  const marks = Array.isArray(value.textMarks) ? value.textMarks : [];
  for (const raw of marks) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const measure = number(item.measure);
    const offset = fraction(item.offset);
    if (measure === null || offset === null || typeof item.text !== "string") continue;
    const mark = new ScoreTextMark();
    const partIndex = number(item.partIndex);
    if (partIndex !== null && partIndex >= 0) mark.partIndex = Math.round(partIndex);
    mark.measure = Math.max(0, Math.round(measure));
    mark.offset = offset;
    mark.text = item.text;
    if (item.placement === "below" || item.placement === "left" || item.placement === "right") {
      mark.placement = item.placement;
    }
    score.textMarks.push(mark);
  }
  const arpeggioGroups = Array.isArray(value.arpeggioGroups) ? value.arpeggioGroups : [];
  for (const raw of arpeggioGroups) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const part = number(item.part), measure = number(item.measure);
    const offset = fraction(item.offset);
    if (part === null || measure === null || offset === null || !Array.isArray(item.groups)) continue;
    const chord = score.parts[Math.round(part)]?.measures[Math.round(measure)]?.entries
      .find((entry): entry is Chord => entry instanceof Chord && entry.position.equals(offset));
    if (!chord) continue;
    const groups = item.groups.flatMap(group => Array.isArray(group)
      ? [group.flatMap(value => {
        const pitch = number(value);
        return pitch !== null && Number.isInteger(pitch) && pitch >= 0 && pitch <= 127 ? [pitch] : [];
      })] : []);
    setChordArpeggioPitchGroups(chord, groups);
  }
  const cross = Array.isArray(value.crossPartArpeggios) ? value.crossPartArpeggios : [];
  for (const raw of cross) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const measure = number(item.measure);
    const offset = fraction(item.offset);
    if (measure === null || offset === null) continue;
    const mark = new CrossPartArpeggio();
    mark.measure = Math.max(0, Math.round(measure));
    mark.offset = offset;
    if (Array.isArray(item.parts)) {
      mark.parts = item.parts.flatMap((v) => {
        const n = number(v); return n === null || n < 0 ? [] : [Math.round(n)];
      });
    }
    if (Array.isArray(item.pitches)) {
      mark.pitches = item.pitches.flatMap((v) => {
        if (!v || typeof v !== "object") return [];
        const p = v as Record<string, unknown>;
        const part = number(p.part); const pitch = number(p.pitch);
        return part === null || pitch === null ? [] : [{ part: Math.round(part), pitch: Math.round(pitch) }];
      });
    }
    if (item.direction === "down") mark.direction = "down";
    score.crossPartArpeggios.push(mark);
  }
  const ornaments = Array.isArray(value.ornaments) ? value.ornaments : [];
  for (const raw of ornaments) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const part = number(item.part); const measure = number(item.measure);
    const offset = fraction(item.offset);
    if (part === null || measure === null || offset === null) continue;
    const target = score.parts[Math.round(part)]?.measures[Math.round(measure)]?.entries
      .find((entry): entry is Chord => entry instanceof Chord && entry.position.equals(offset));
    if (!target || !Array.isArray(item.items)) continue;
    for (const ornament of item.items) {
      if (!ornament || typeof ornament !== "object") continue;
      const o = ornament as Record<string, unknown>;
      if (o.kind === "upper-mordent" || o.kind === "lower-mordent") {
        target.ornaments.push({ kind: o.kind });
      } else if (o.kind === "trill" && (o.subdivision === 8 || o.subdivision === 16 || o.subdivision === 32)) {
        target.ornaments.push({ kind: "trill", subdivision: o.subdivision } as ChordOrnament);
      }
    }
  }
}

export function fromJpw(f: JpwFile): Score | null {
  const res = new Score();
  const title = f.getTitle();
  res.title = unescape(title?.title ?? "");
  res.subtitle = unescape(title?.subtitle ?? "");
  res.headerTypography = parseHeaderTypography(title?.headerTypography);
  res.composer = unescape(title?.composer ?? "");
  res.arranger = unescape(title?.arranger ?? "");
  res.lyricist = unescape(title?.lyricist ?? "");
  res.instrumentName = unescape(title?.instrument ?? "");
  res.tempoBpm = title?.tempo ?? 90;
  res.tempoBeatUnit = title?.tempoUnit ?? "quarter";
  const key = title?.key ?? "C";
  const author = title?.wordsMusicBy ?? null;
  if (author !== null) {
    for (const line of unescape(author).split("\n")) {
      const match = /^(作词|词|作曲|曲|编曲|编)\s*[：:]\s*(.+)$/.exec(line.trim());
      if (!match) continue;
      if ((match[1] === "作词" || match[1] === "词") && !res.lyricist) res.lyricist = match[2].trim();
      if ((match[1] === "作曲" || match[1] === "曲") && !res.composer) res.composer = match[2].trim();
      if ((match[1] === "编曲" || match[1] === "编") && !res.arranger) res.arranger = match[2].trim();
    }
    const cred = new Credit();
    cred.text = unescape(author);
    cred.page = 0;
    res.credit.push(cred);
  }
  const tm = title?.meter ?? "4/4";
  const tmArr = tm.split("/");
  const ts = new Time();
  ts.beatType = parseInt(tmArr[1], 10);
  ts.beats = parseInt(tmArr[0], 10);
  const kk = new Key();
  kk.fifths = MusicCommon.keyNameToFifth(key);
  const annotations = parseAnnotations(title?.annotations ?? null);
  const keyChanges = parseKeyMarks(title?.keyChanges ?? null, annotations);
  res.keyMarks = keyChanges;
  const voices = f.getVoices();
  if (voices.length === 0) return null;
  const ensembleVoices = voices.filter((voice) => voice.instrumentName !== null && voice.voiceIndex !== null);
  if (ensembleVoices.length > 0) {
    if (ensembleVoices.length !== voices.length) {
      throw new Error("总谱声部不能与 .Voice 或 .Voice.RH/.Voice.LH 混用");
    }
    const seenVoiceKeys = new Set<string>();
    for (const voice of ensembleVoices) {
      const key = `${voice.instrumentName!.trim().toLowerCase()}\u0000${voice.voiceIndex}`;
      if (seenVoiceKeys.has(key)) throw new Error(`总谱声部编号重复: ${voice.instrumentName}.V${voice.voiceIndex}`);
      seenVoiceKeys.add(key);
    }
    const groupOrder = new Map<string, number>();
    for (const voice of ensembleVoices) {
      const name = voice.instrumentName!;
      if (!groupOrder.has(name)) groupOrder.set(name, groupOrder.size);
    }
    const ordered = [...ensembleVoices].sort((a, b) =>
      groupOrder.get(a.instrumentName!)! - groupOrder.get(b.instrumentName!)! ||
      a.voiceIndex! - b.voiceIndex!,
    );
    for (const voice of ordered) res.parts.push(makePart(voice, kk, ts, keyChanges));
    res.ensemble = true;
    applyTitleAnnotations(res, title?.tempoMarks ?? null, title?.arpeggios ?? null, annotations);
    const primary = res.parts[0];
    const lrc = f.getLyric();
    let pass = 0;
    if (lrc !== null) {
      assignLrcSection(primary, lrc);
      for (const it of lrc.segments) pass = Math.max(pass, it.passLast);
    }
    normalizeOpeningPickup(res);
    normalizeScoreRhythmicSpelling(res);
    applyJpwTiming(res, title?.noteTimingEdits);
    processRepeat(res, primary, pass, f.getSection(RepeatSection));
    return res;
  }
  // Multiple plain `.Voice` sections are independent simultaneous voices.
  // Historically the fallback below called getVoice(), silently discarding
  // every section after the first one. Keep them as an ensemble with stable
  // ordinal voice indices so a text document can describe polyphony without
  // requiring artificial instrument names.
  const plainVoices = voices.filter((voice) => voice.hand === null);
  if (plainVoices.length > 0 && plainVoices.length !== voices.length) {
    throw new Error("普通 .Voice 不能与 .Voice.RH/.Voice.LH 混用");
  }
  if (plainVoices.length > 1) {
    for (const [index, voice] of plainVoices.entries()) {
      const part = makePart(voice, kk, ts, keyChanges);
      part.voiceIndex = index + 1;
      res.parts.push(part);
    }
    res.ensemble = true;
    applyTitleAnnotations(res, title?.tempoMarks ?? null, title?.arpeggios ?? null, annotations);
    const primary = res.parts[0];
    const lrc = f.getLyric();
    let pass = 0;
    if (lrc !== null) {
      assignLrcSection(primary, lrc);
      for (const it of lrc.segments) pass = Math.max(pass, it.passLast);
    }
    normalizeOpeningPickup(res);
    normalizeScoreRhythmicSpelling(res);
    applyJpwTiming(res, title?.noteTimingEdits);
    processRepeat(res, primary, pass, f.getSection(RepeatSection));
    return res;
  }
  const rightVoice = f.getVoice("right");
  const leftVoice = f.getVoice("left");
  if (voices.filter((voice) => voice.hand === "right").length > 1
    || voices.filter((voice) => voice.hand === "left").length > 1) {
    throw new Error("钢琴声部 RH/LH 不能重复；更多声部请使用 .Voice.<乐器>.Vn");
  }
  const piano = rightVoice !== null || leftVoice !== null;
  if (piano && (!rightVoice || !leftVoice)) {
    throw new Error("钢琴简谱需要同时包含 .Voice.RH 和 .Voice.LH");
  }
  const part = makePart((piano ? rightVoice : f.getVoice())!, kk, ts, keyChanges);
  const lrc = f.getLyric();
  let pass = 0;
  if (lrc !== null) {
    assignLrcSection(part, lrc);
    for (const it of lrc.segments) pass = Math.max(pass, it.passLast);
  }
  res.parts.push(part);
  if (piano) {
    const left = makePart(leftVoice!, kk, ts, keyChanges);
    res.parts.push(left);
    res.piano = true;
    if (!res.instrumentName.trim()) res.instrumentName = "钢琴";
  }
  applyTitleAnnotations(res, title?.tempoMarks ?? null, title?.arpeggios ?? null, annotations);
  normalizeOpeningPickup(res);
  normalizeScoreRhythmicSpelling(res);
  applyJpwTiming(res, title?.noteTimingEdits);
  processRepeat(res, part, pass, f.getSection(RepeatSection));
  return res;
}

/** Keep sounding pitches when an overlay moves attacks across a key change,
 * then show their numbered spelling at the performed positions. */
function applyJpwTiming(score: Score, field: string | null | undefined): void {
  const edits = parseJpwNoteTimingEdits(field);
  applyNoteTimingEdits(score, edits, "jpw");
  if (!score.keyMarks.length || !edits.some(edit => edit.move !== "0")) return;
  const keys = keyMarksByMeasure(score.keyMarks);
  for (const part of score.parts) {
    for (const measure of part.measures) measure.initPitches(keys.get(measure.index));
  }
}

function processRepeat(
  res: Score,
  part: Part,
  pass: number,
  rep: RepeatSection | null,
): void {
  if (rep === null) {
    if (part.measures.some(measure => measure.repeatBackward)) {
      res.parseRepeatInf();
      return;
    }
    const end = res.piano || res.ensemble
      ? Math.max(...res.parts.map((p) => p.measures.length))
      : part.measures.length;
    for (let pp = 0; pp < Math.max(1, pass); pp++) {
      const p = new PlayItem();
      p.pass = 1 + pp;
      p.mid = 0;
      p.end = end;
      res.playData.measures.push(p);
    }
    res.playData.isSimpple = true;
  } else {
    const ss = rep.data.join("\n");
    const spec = new RepeatSpec(ss);
    res.doRepeat(spec);
    res.playData.hasRepeat = true;
  }
}

function assignLrcSeg(part: Part, seg: WordsSegment): void {
  const notes: Note[] = [];
  let mid = 0;
  for (const m of part.measures) {
    mid++;
    let nid = 0;
    for (const ent of m.entries) {
      if (ent instanceof LineBreak) {
        if (ent !== m.entries[m.entries.length - 1]) {
          mid++;
          nid = 0;
        }
        continue;
      }
      if (!(ent instanceof Chord)) continue;
      nid++;
      if (mid < seg.measure) continue;
      if (mid === seg.measure && nid < seg.noteIndex) continue;
      notes.push(ent.notes[0]);
    }
  }
  let idx = 0;
  for (const it of seg.data) {
    if (idx >= notes.length) break;
    for (let pass = seg.passFirst; pass <= seg.passLast; pass++) {
      const lrc = new Lyric();
      lrc.number = pass;
      if (it.text.length > 0) {
        lrc.text = it.text;
        notes[idx].lyrics.push(lrc);
      }
    }
    idx++;
  }
}

function assignLrcSection(part: Part, sec: WordsSection): void {
  for (const seg of sec.segments) assignLrcSeg(part, seg);
}

// Kotlin substringAfter/substringBefore semantics.
function substringAfter(s: string, delim: string): string {
  const i = s.indexOf(delim);
  return i < 0 ? s : s.substring(i + delim.length);
}
function substringBefore(s: string, delim: string): string {
  const i = s.indexOf(delim);
  return i < 0 ? s : s.substring(0, i);
}
