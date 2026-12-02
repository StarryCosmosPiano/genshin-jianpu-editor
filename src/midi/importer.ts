import { Fraction } from "../common/fraction";
import {
  AccidentalStat,
  BarStyle,
  Chord,
  Key,
  Measure,
  MusicCommon,
  Note,
  normalizeOpeningPickup,
  Part,
  Score,
  TempoMark,
  Time,
  Tuplet,
} from "../score/score";
import type {
  MidiAnalysis,
  MidiDurationCounts,
  MidiImportOptions,
  MidiImportResult,
  MidiQuantizeDivision,
  MidiTrackAssignment,
  ParsedMidi,
  ParsedMidiNote,
} from "./types";
import {
  detectMidiSlashGestures,
  rememberMidiSlashGestures,
  type MidiSlashGesture,
  type MidiSlashGestureAnalysis,
} from "./gestures";
import { detectMidiTempoMarks } from "./tempo";

const DIVISIONS: MidiQuantizeDivision[] = [4, 8, 16, 32, 64];
const RECOMMENDATION_MIN_SHARE = 0.02;
const STEP_PC = [0, 2, 4, 5, 7, 9, 11];
const STEP_NAME = "CDEFGAB";

interface WorkNote {
  source: ParsedMidiNote;
  start: number;
  end: number;
  pitch: number;
}

interface TripletMark {
  id: number;
  division: MidiQuantizeDivision;
  index: 0 | 1 | 2;
  anchor: number;
  cell: number;
}

interface OnsetGroup {
  start: number;
  notes: WorkNote[];
  triplet?: Omit<TripletMark, "index">;
  tripletIndex?: 0 | 1 | 2;
}

interface QuantizedNote {
  start: number;
  end: number;
  pitch: number;
  triplet: TripletMark | null;
}

interface QuantizedChord {
  start: number;
  end: number;
  sourceEnds: number[];
  pitches: number[];
  triplet: TripletMark | null;
}

interface HandEvents {
  events: QuantizedChord[];
  tripletGestures: MidiSlashGesture[];
  tripletGroups: number;
  simplifiedOverlaps: number;
}

interface MeasureBound {
  start: number;
  end: number;
  beats: number;
  beatType: number;
  timeChange: boolean;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function workNotes(parsed: ParsedMidi): WorkNote[] {
  return parsed.notes.map((n) => ({
    source: n,
    start: n.startTick / parsed.ppq,
    end: n.endTick / parsed.ppq,
    pitch: n.pitch,
  }));
}

function isDetectedGraceNote(note: WorkNote, gestures: MidiSlashGestureAnalysis): boolean {
  const tolerance = 1 / 192 + 1e-8;
  for (const gesture of gestures.grace) {
    for (const event of gesture.events.slice(0, -1)) {
      if (event.track !== undefined && event.track !== note.source.track) continue;
      if (event.channel !== undefined && event.channel !== note.source.channel) continue;
      if (Math.abs(event.start - note.start) > tolerance) continue;
      if (event.pitches.includes(note.pitch)) return true;
    }
  }
  return false;
}

function snapDetectedArpeggios(
  notes: readonly WorkNote[],
  gestures: MidiSlashGestureAnalysis,
): WorkNote[] {
  const tolerance = 1 / 192 + 1e-8;
  return notes.map((note) => {
    for (const gesture of gestures.arpeggio) {
      const matched = gesture.events.some((event) => {
        if (event.track !== undefined && event.track !== note.source.track) return false;
        if (event.channel !== undefined && event.channel !== note.source.channel) return false;
        return Math.abs(event.start - note.start) <= tolerance && event.pitches.includes(note.pitch);
      });
      if (!matched) continue;
      return {
        ...note,
        start: gesture.anchor,
        end: Math.max(note.end, gesture.anchor + 1 / 384),
      };
    }
    return note;
  });
}

function onsetGroups(notes: WorkNote[], tolerance = 1 / 64): OnsetGroup[] {
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const groups: OnsetGroup[] = [];
  for (const note of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(note.start - last.start) <= tolerance) {
      last.notes.push(note);
      last.start = median(last.notes.map((n) => n.start));
    } else {
      groups.push({ start: note.start, notes: [note] });
    }
  }
  return groups;
}

function nearestGridError(value: number, step: number): number {
  return Math.abs(value - Math.round(value / step) * step);
}

/** Mark non-overlapping, complete local 3:2 groups. Binary wins on close calls. */
function markTriplets(groups: OnsetGroup[], maxDivision: MidiQuantizeDivision): number {
  let nextId = 1;
  let count = 0;
  const allowed = DIVISIONS.filter((d) => d <= maxDivision);
  for (let i = 0; i + 2 < groups.length;) {
    let best: { division: MidiQuantizeDivision; anchor: number; cell: number; error: number } | null = null;
    for (const division of allowed) {
      const nominal = 4 / division;
      const cell = nominal * 2 / 3;
      const anchor = Math.round(groups[i].start / nominal) * nominal;
      const expected = [anchor, anchor + cell, anchor + 2 * cell];
      const errors = expected.map((x, k) => Math.abs(groups[i + k].start - x));
      const rms = Math.sqrt(errors.reduce((s, x) => s + x * x, 0) / 3);
      if (rms > cell * 0.2) continue;
      const binaryStep = 4 / maxDivision;
      const binaryRms = Math.sqrt(
        [0, 1, 2].reduce((s, k) => s + nearestGridError(groups[i + k].start, binaryStep) ** 2, 0) / 3,
      );
      if (binaryRms <= 1e-9 || rms > binaryRms * 0.65) continue;
      if (!best || rms < best.error) best = { division, anchor, cell, error: rms };
    }
    if (!best) {
      i++;
      continue;
    }
    const mark = { id: nextId++, division: best.division, anchor: best.anchor, cell: best.cell };
    for (let k = 0; k < 3; k++) {
      groups[i + k].triplet = mark;
      groups[i + k].tripletIndex = k as 0 | 1 | 2;
    }
    count++;
    i += 3;
  }
  return count;
}

function classifyDuration(duration: number): { division: MidiQuantizeDivision; triplet: boolean } {
  if (duration >= 1) return { division: 4, triplet: false };
  let best: { division: MidiQuantizeDivision; triplet: boolean; error: number; rank: number } | null = null;
  for (const division of DIVISIONS) {
    const base = 4 / division;
    const variants = [
      { value: base, triplet: false, rank: 0 },
      { value: base * 1.5, triplet: false, rank: 1 },
      { value: base * 2 / 3, triplet: true, rank: 2 },
    ];
    for (const variant of variants) {
      const error = Math.abs(duration - variant.value) / variant.value;
      if (!best || error < best.error - 1e-9 || (Math.abs(error - best.error) < 1e-9 && variant.rank < best.rank)) {
        best = { division, triplet: variant.triplet, error, rank: variant.rank };
      }
    }
  }
  return { division: best?.division ?? 64, triplet: best?.triplet ?? false };
}

function pitchClassCost(parsed: ParsedMidi, fifths: number): number {
  const tonic = ((7 * fifths) % 12 + 12) % 12;
  const scale = new Set([0, 2, 4, 5, 7, 9, 11].map((x) => (x + tonic) % 12));
  let cost = Math.abs(fifths) * 0.001;
  for (const note of parsed.notes) {
    if (!scale.has(note.pitch % 12)) cost += (note.endTick - note.startTick) / parsed.ppq;
  }
  return cost;
}

function inferFifths(parsed: ParsedMidi): number {
  const first = parsed.keySignatures[0];
  if (first) return clamp(first.fifths, -7, 7);
  let best = 0;
  let bestCost = Infinity;
  for (let fifths = -7; fifths <= 7; fifths++) {
    const cost = pitchClassCost(parsed, fifths);
    if (cost < bestCost) { bestCost = cost; best = fifths; }
  }
  return best;
}

function namedHands(parsed: ParsedMidi): { right: Set<number>; left: Set<number> } {
  const right = new Set<number>();
  const left = new Set<number>();
  for (const track of parsed.tracks) {
    if (/(?:\brh\b|right|treble|右手)/i.test(track.name)) right.add(track.index);
    if (/(?:\blh\b|left|bass|左手)/i.test(track.name)) left.add(track.index);
  }
  return { right, left };
}

function trackMedians(parsed: ParsedMidi): Array<{ track: number; count: number; pitch: number }> {
  return parsed.tracks
    .map((track) => {
      const pitches = parsed.notes.filter((n) => n.track === track.index).map((n) => n.pitch);
      return { track: track.index, count: pitches.length, pitch: median(pitches) };
    })
    .filter((x) => x.count > 0)
    .sort((a, b) => a.pitch - b.pitch);
}

function inferHands(parsed: ParsedMidi): { mode: "single" | "double"; split: number } {
  const names = namedHands(parsed);
  const medians = trackMedians(parsed);
  if (names.right.size > 0 && names.left.size > 0) {
    const lp = median(parsed.notes.filter((n) => names.left.has(n.track)).map((n) => n.pitch));
    const rp = median(parsed.notes.filter((n) => names.right.has(n.track)).map((n) => n.pitch));
    return { mode: "double", split: Math.round(clamp((lp + rp) / 2, 48, 72)) };
  }
  if ((names.right.size > 0 || names.left.size > 0) && medians.length === 1) {
    return { mode: "single", split: 60 };
  }
  const total = parsed.notes.length;
  if (medians.length >= 2) {
    const lo = medians[0];
    const hi = medians[medians.length - 1];
    if (lo.count / total >= 0.05 && hi.count / total >= 0.05 && hi.pitch - lo.pitch >= 7) {
      return { mode: "double", split: Math.round(clamp((lo.pitch + hi.pitch) / 2, 48, 72)) };
    }
  }

  const pitches = parsed.notes.map((n) => n.pitch);
  let c0 = Infinity, c1 = -Infinity;
  for (const pitch of pitches) { c0 = Math.min(c0, pitch); c1 = Math.max(c1, pitch); }
  let a: number[] = [], b: number[] = [];
  for (let iter = 0; iter < 12; iter++) {
    a = []; b = [];
    for (const p of pitches) (Math.abs(p - c0) <= Math.abs(p - c1) ? a : b).push(p);
    if (a.length) c0 = a.reduce((s, x) => s + x, 0) / a.length;
    if (b.length) c1 = b.reduce((s, x) => s + x, 0) / b.length;
  }
  if (c0 > c1) [c0, c1, a, b] = [c1, c0, b, a];
  const split = Math.round(clamp((c0 + c1) / 2, 48, 72));
  const groups = onsetGroups(workNotes(parsed));
  const bothSides = groups.filter((g) => g.notes.some((n) => n.pitch < split) && g.notes.some((n) => n.pitch >= split)).length;
  const double = c1 - c0 >= 12 && a.length / total >= 0.15 && b.length / total >= 0.15 && bothSides / groups.length >= 0.05;
  return { mode: double ? "double" : "single", split: double ? split : 60 };
}

function durationStatistics(notes: readonly WorkNote[], tripletSources?: ReadonlySet<ParsedMidiNote>) {
  const counts: MidiDurationCounts = { 4: 0, 8: 0, 16: 0, 32: 0, 64: 0, 128: 0 };
  const durations = new Map<number, ReturnType<typeof classifyDuration>>();
  let tripletNoteCount = 0;
  for (const note of notes) {
    const duration = note.end - note.start;
    let classified = durations.get(duration);
    if (!classified) { classified = classifyDuration(duration); durations.set(duration, classified); }
    counts[classified.division]++;
    if (classified.triplet || tripletSources?.has(note.source)) tripletNoteCount++;
  }
  let recommended: MidiQuantizeDivision = 4;
  for (const division of DIVISIONS) {
    if (counts[division] / notes.length > RECOMMENDATION_MIN_SHARE) {
      recommended = division;
    }
  }
  let suspectedGraceDivision: MidiQuantizeDivision | null = null;
  let suspectedGraceCount = 0;
  const finestPresent = [...DIVISIONS].reverse().find((division) => counts[division] > 0);
  const finestCount = finestPresent ? counts[finestPresent] : 0;
  if (finestPresent !== undefined && finestPresent > 4 &&
    finestCount <= 3 && finestCount / notes.length <= RECOMMENDATION_MIN_SHARE) {
    suspectedGraceDivision = finestPresent;
    suspectedGraceCount = finestCount;
  }
  return { counts, tripletNoteCount, recommended, suspectedGraceDivision, suspectedGraceCount };
}

export function analyzeMidi(parsed: ParsedMidi): MidiAnalysis {
  const notes = workNotes(parsed);
  const groups = onsetGroups(notes);
  markTriplets(groups, 64);
  const tripletSources = new Set<ParsedMidiNote>();
  for (const group of groups) if (group.triplet) for (const note of group.notes) tripletSources.add(note.source);
  const { counts, tripletNoteCount, recommended, suspectedGraceDivision, suspectedGraceCount } = durationStatistics(notes, tripletSources);
  const hand = inferHands(parsed);
  const gestures = detectMidiSlashGestures(parsed, recommended);
  const time = parsed.timeSignatures[0];
  const tempo = parsed.tempos[0];
  return {
    noteCount: notes.length,
    durationQuarterNotes: parsed.endTick / parsed.ppq,
    durationCounts: counts,
    tripletNoteCount,
    graceGroupCount: gestures.grace.length,
    arpeggioGroupCount: gestures.arpeggio.length,
    recommendedQuantize: recommended,
    suspectedGraceDivision,
    suspectedGraceCount,
    autoHandMode: hand.mode,
    splitPitch: hand.split,
    tempoBpm: Math.round(tempo?.bpm ?? 90),
    beats: time?.beats ?? 4,
    beatType: [2, 4, 8, 16].includes(time?.beatType ?? 4) ? (time?.beatType ?? 4) : 4,
    fifths: inferFifths(parsed),
    tempoChangeCount: Math.max(0, parsed.tempos.length - 1),
    keyChangeCount: Math.max(0, parsed.keySignatures.length - 1),
  };
}

function splitHands(parsed: ParsedMidi, notes: WorkNote[], mode: "single" | "double", splitPitch: number): WorkNote[][] {
  if (mode === "single") return [notes];
  const names = namedHands(parsed);
  const medians = trackMedians(parsed);
  const trackSide = new Map<number, 0 | 1>(); // 0=right, 1=left
  if (names.right.size > 0 || names.left.size > 0) {
    for (const track of names.right) trackSide.set(track, 0);
    for (const track of names.left) trackSide.set(track, 1);
  } else if (medians.length >= 2 && medians[medians.length - 1].pitch - medians[0].pitch >= 7) {
    for (const item of medians) trackSide.set(item.track, item.pitch >= splitPitch ? 0 : 1);
  }
  const right: WorkNote[] = [];
  const left: WorkNote[] = [];
  let lastRight = splitPitch + 5;
  let lastLeft = splitPitch - 5;
  for (const note of [...notes].sort((a, b) => a.start - b.start || b.pitch - a.pitch)) {
    const fixed = trackSide.get(note.source.track);
    let side = fixed;
    if (side === undefined) {
      if (Math.abs(note.pitch - splitPitch) <= 3) {
        side = Math.abs(note.pitch - lastRight) <= Math.abs(note.pitch - lastLeft) ? 0 : 1;
      } else {
        side = note.pitch >= splitPitch ? 0 : 1;
      }
    }
    if (side === 0) { right.push(note); lastRight = note.pitch; }
    else { left.push(note); lastLeft = note.pitch; }
  }
  return [right, left];
}

function quantizeHand(
  notes: WorkNote[],
  division: MidiQuantizeDivision,
  detectTriplets: boolean,
  sourceTriplets: readonly MidiSlashGesture[] = [],
  preserveSourceRhythmSpelling = false,
  preserveIndependentNoteEnds = false,
): HandEvents {
  const groups = onsetGroups(notes, preserveSourceRhythmSpelling || preserveIndependentNoteEnds ? 1e-8 : 1 / 64);
  const tripletGroups = detectTriplets && !preserveSourceRhythmSpelling && !preserveIndependentNoteEnds
    ? markTriplets(groups, division) : 0;
  // A local group can remain complete even when another hand has an ordinary
  // attack between its members. Register the exact decisions used below, so
  // export never drops those attacks after consulting only the global stream.
  const tripletGestures: MidiSlashGesture[] = groups.flatMap((group, index) => {
    if (!group.triplet || group.tripletIndex !== 0) return [];
    const mark = group.triplet;
    return [{
      kind: "triplet", anchor: mark.anchor, end: mark.anchor + 3 * mark.cell,
      division: mark.division,
      events: groups.slice(index, index + 3).map((member, memberIndex) => ({
        start: mark.anchor + memberIndex * mark.cell,
        pitches: [...new Set(member.notes.map((note) => note.pitch))],
        sourceNotes: member.notes.map((note) => note.source),
      })),
    }];
  });
  const step = 4 / division;
  const snap = (value: number, grid: number, origin = 0): number =>
    origin + Math.round((value - origin) / grid) * grid;
  // Detect once before splitting hands/tracks. A tuplet can alternate between
  // parts, so no individual stream necessarily contains all three attacks.
  // Keep the source identity rather than re-matching an already rounded onset.
  const sourceStarts = new Map<ParsedMidiNote, number>();
  const tripletBoundaries: number[] = [];
  for (const gesture of sourceTriplets) {
    for (const event of gesture.events) {
      for (const source of event.sourceNotes ?? []) sourceStarts.set(source, event.start);
      tripletBoundaries.push(event.start);
    }
    tripletBoundaries.push(gesture.end);
  }
  const snapRelease = (value: number): number => {
    const binary = snap(value, step);
    const exact = tripletBoundaries.find((boundary) =>
      Math.abs(boundary - value) <= 1 / 192 + 1e-8
      && Math.abs(boundary - value) < Math.abs(binary - value) - 1e-8);
    return exact ?? binary;
  };
  const quantized: QuantizedNote[] = [];
  for (const group of groups) {
    for (const note of group.notes) {
      let start: number, end: number, triplet: TripletMark | null = null;
      if (preserveSourceRhythmSpelling || preserveIndependentNoteEnds) {
        // The TXT bridge already supplied exact per-voice timing. Rounding it
        // again creates binary-grid attacks alongside restored tuplet members.
        start = note.start;
        end = note.end;
      } else if (group.triplet && group.tripletIndex !== undefined) {
        start = group.triplet.anchor + group.tripletIndex * group.triplet.cell;
        // One triplet member still has one notated cell, but its MIDI release
        // can extend beyond that cell. Keep that sounding endpoint here;
        // makePart writes the excess as an ordinary tied tail outside the
        // tuplet. Later attacks in this hand still clip overlaps below.
        end = Math.max(start + group.triplet.cell, snapRelease(note.end));
        triplet = { ...group.triplet, index: group.tripletIndex };
      } else {
        // Quantize the attack and the release independently.  In particular,
        // the right-hand end of a MIDI note must land on a rhythm grid line;
        // it is not inferred later from the next attack.
        start = sourceStarts.get(note.source) ?? snap(note.start, step);
        end = snapRelease(note.end);
        if (end <= start) end = start + step;
      }
      quantized.push({ start: Math.max(0, start), end, pitch: note.pitch, triplet });
    }
  }

  quantized.sort((a, b) => a.start - b.start || b.pitch - a.pitch);
  if (preserveIndependentNoteEnds) {
    // Each record is an occurrence, including equal pitches with equal
    // onsets. The independent writer slices notation at every boundary and
    // connects these records by identity rather than a shared chord tail.
    if (quantized.some((note) => [note.start, note.end].some((value) =>
      Math.abs(value * 32 - Math.round(value * 32)) > 1e-8))) {
      throw new Error("SCORE_MIDI_FAITHFUL_TIMING_UNSUPPORTED");
    }
    return {
      events: quantized.map((note) => ({ ...note, sourceEnds: [note.end], pitches: [note.pitch] })),
      tripletGestures: [], tripletGroups: 0, simplifiedOverlaps: 0,
    };
  }
  const chords: QuantizedChord[] = [];
  let simplifiedOverlaps = 0;
  for (const note of quantized) {
    const last = chords[chords.length - 1];
    if (last && Math.abs(last.start - note.start) < 1e-8) {
      if (!last.pitches.includes(note.pitch)) last.pitches.push(note.pitch);
      last.sourceEnds.push(note.end);
      // Taking the median of individually quantized chord-tone releases can
      // itself produce a half-grid value (for example 1 and 1.25 -> 1.125).
      // Re-snap the common tail so the finished vertical chord remains on the
      // selected binary/triplet grid.
      const medianRelease = median(last.sourceEnds);
      // Beyond a tuplet member, the tied tail uses ordinary written values.
      // Re-snapping unequal chord releases to the old triplet ruler creates
      // an unmarked fractional tail that changes duration after JPW saving.
      const ordinaryTail = last.triplet !== null
        && medianRelease > last.start + last.triplet.cell + 1e-8;
      const commonGrid = ordinaryTail ? step : last.triplet?.cell ?? step;
      const commonOrigin = ordinaryTail ? 0 : last.triplet?.anchor ?? 0;
      const sameRelease = last.sourceEnds.every((end) => Math.abs(end - last.sourceEnds[0]) < 1e-8);
      const common = sameRelease ? last.sourceEnds[0] : preserveSourceRhythmSpelling
        ? medianRelease : snap(medianRelease, commonGrid, commonOrigin);
      if (Math.abs(note.end - last.end) > 1e-8) simplifiedOverlaps++;
      last.end = Math.max(last.start + (sameRelease || preserveSourceRhythmSpelling ? 1 / 384 : commonGrid), common);
      if (!last.triplet && note.triplet) last.triplet = note.triplet;
    } else {
      chords.push({ start: note.start, end: note.end, sourceEnds: [note.end], pitches: [note.pitch], triplet: note.triplet });
    }
  }
  for (let i = 0; i + 1 < chords.length; i++) {
    if (chords[i].end > chords[i + 1].start + 1e-8) {
      chords[i].end = chords[i + 1].start;
      simplifiedOverlaps++;
    }
    if (chords[i].end <= chords[i].start) chords[i].end = chords[i].start + step;
  }
  for (const chord of chords) chord.pitches.sort((a, b) => b - a);
  return { events: chords, tripletGestures, tripletGroups, simplifiedOverlaps };
}

function buildMeasureBounds(parsed: ParsedMidi, options: MidiImportOptions, end: number, warnings: string[]): MeasureBound[] {
  const preserveOpeningMeter = options.preserveSourceRhythmSpelling === true;
  const changes = parsed.timeSignatures
    .filter((x) => (x.tick > 0 || preserveOpeningMeter && x.tick >= 0)
      && x.beats > 0 && [2, 4, 8, 16].includes(x.beatType))
    .map((x) => ({ at: x.tick / parsed.ppq, beats: x.beats, beatType: x.beatType }))
    .sort((left, right) => left.at - right.at);
  const out: MeasureBound[] = [];
  let start = 0;
  let beats = options.beats;
  let beatType = options.beatType;
  let ci = 0;
  // Compact TXT scores use the MIDI conversion path internally, so their
  // tick-zero row meter is authoritative. Ordinary MIDI import still lets the
  // dialog override the opening meter; later MIDI meter changes remain active
  // in both modes.
  while (ci < changes.length && changes[ci].at <= 1e-6) {
    beats = changes[ci].beats;
    beatType = changes[ci].beatType;
    ci++;
  }
  while (start < end - 1e-8 || out.length === 0) {
    let changed = out.length === 0;
    while (ci < changes.length && changes[ci].at <= start + 1e-6) {
      beats = changes[ci].beats;
      beatType = changes[ci].beatType;
      changed = true;
      ci++;
    }
    const length = beats * 4 / beatType;
    const finish = start + length;
    if (ci < changes.length && changes[ci].at < finish - 1e-6) {
      warnings.push(`拍号变化位于小节中间，已移动到下一小节：${changes[ci].beats}/${changes[ci].beatType}`);
      changes[ci].at = finish;
    }
    out.push({ start, end: finish, beats, beatType, timeChange: changed });
    start = finish;
  }
  return out;
}

function spelling(pitch: number, fifths: number): { step: string; alter: number; octave: number } {
  let best: { step: number; alter: number; octave: number; cost: number } | null = null;
  for (let si = 0; si < 7; si++) {
    const defaultAlter = MusicCommon.getAlter(STEP_NAME[si], fifths);
    for (let alter = -1; alter <= 1; alter++) {
      const pc = ((STEP_PC[si] + alter) % 12 + 12) % 12;
      if (pc !== pitch % 12) continue;
      const octave = Math.floor((pitch - STEP_PC[si] - alter) / 12) - 1;
      const cost = (alter === defaultAlter ? 0 : 4) + Math.abs(alter) + (fifths >= 0 && alter < 0 ? 0.2 : 0) + (fifths < 0 && alter > 0 ? 0.2 : 0);
      if (!best || cost < best.cost) best = { step: si, alter, octave, cost };
    }
  }
  const found = best ?? { step: 0, alter: 0, octave: Math.floor(pitch / 12) - 1, cost: 0 };
  return { step: STEP_NAME[found.step], alter: found.alter, octave: found.octave };
}

function durationShape(duration: number, triplet: TripletMark | null): { beats: number; beams: number; dot: number; fraction: Fraction } {
  if (triplet) {
    let beams = Math.log2(triplet.division / 4);
    let cells = Math.max(1, Math.round(duration / triplet.cell));
    while (beams > 0 && cells % 2 === 0) { cells /= 2; beams--; }
    return { beats: cells, beams, dot: 0, fraction: new Fraction(cells * 2, 3 * (1 << beams)) };
  }
  // Cross-part tuplets can leave a fractional note/rest in a stream which
  // does not itself contain all three onsets. Preserve its exact rational
  // duration even before a complete visual Tuplet can be attached.
  if (Math.abs(duration * 32 - Math.round(duration * 32)) > 1e-8) {
    const written = durationShape(Math.max(1 / 32, Math.round(duration * 1.5 * 32) / 32), null);
    return { ...written, fraction: new Fraction(Math.round(duration * 384), 384) };
  }
  // A user-facing MIDI import stops at 64th notes, but the TXT bridge may
  // explicitly subdivide that grid once. Keep a fifth beam level internally
  // so a 128th value is not rounded back to 64 after parsing `<...>`.
  let beams = 5;
  let cells = Math.max(1, Math.round(duration * (1 << beams)));
  while (beams > 0 && cells % 2 === 0) { cells /= 2; beams--; }
  if (cells === 3 && beams === 0) {
    return { beats: 2, beams: 0, dot: 1, fraction: new Fraction(3) };
  }
  if (cells === 3 && beams > 0) {
    return { beats: 1, beams: beams - 1, dot: 1, fraction: new Fraction(3, 2 * (1 << (beams - 1))) };
  }
  return { beats: cells, beams, dot: 0, fraction: new Fraction(cells, 1 << beams) };
}

/** Split binary-grid durations into canonical JPW values, including long dotted notes. */
function splitNormalDuration(duration: number): number[] {
  const pieces: number[] = [];
  let left = Math.round(duration * 32) / 32;
  const candidates = [
    4, 3, 2, 1.5, 1,
    0.75, 0.5, 0.375, 0.25, 0.1875, 0.125, 0.09375, 0.0625, 0.046875, 0.03125,
  ];
  for (const candidate of candidates) {
    while (left >= candidate - 1e-8) {
      pieces.push(candidate);
      left -= candidate;
    }
  }
  if (pieces.length === 0) pieces.push(1 / 32);
  return pieces;
}

function splitMetricalDuration(
  duration: number,
  start: number,
  beatDuration = 1,
): number[] {
  const candidates = [
    { value: 4, alignment: 4 },
    { value: 3, alignment: 1 },
    { value: 2, alignment: 1 },
    { value: 1.5, alignment: 2 },
    { value: 1, alignment: 1 },
    { value: 0.75, alignment: 1 },
    { value: 0.5, alignment: 0.5 },
    { value: 0.375, alignment: 0.5 },
    { value: 0.25, alignment: 0.25 },
    { value: 0.1875, alignment: 0.25 },
    { value: 0.125, alignment: 0.125 },
    { value: 0.09375, alignment: 0.125 },
    { value: 0.0625, alignment: 0.0625 },
    { value: 0.046875, alignment: 0.0625 },
    { value: 0.03125, alignment: 0.03125 },
  ] as const;
  const pieces: number[] = [];
  let position = Math.round(start * 64) / 64;
  let remaining = Math.round(duration * 64) / 64;
  let guard = 0;
  while (remaining > 1e-8 && guard++ < 1024) {
    const written = candidates.find((candidate) => {
      const cell = position / candidate.alignment;
      const beatIndex = Math.floor((position + 1e-8) / beatDuration);
      const availableInBeat = beatDuration * (beatIndex + 1) - position;
      const crossesSimpleBeatAsDottedQuarter =
        Math.abs(candidate.value - 1.5) <= 1e-8
        && beatDuration < 1.5 - 1e-8;
      return candidate.value <= remaining + 1e-8
        && (
          (!crossesSimpleBeatAsDottedQuarter
            && Math.abs(cell - Math.round(cell)) <= 1e-8)
          || candidate.value <= availableInBeat + 1e-8
        );
    });
    const value = written?.value ?? Math.min(remaining, 1 / 32);
    pieces.push(value);
    position = Math.round((position + value) * 64) / 64;
    remaining = Math.round((remaining - value) * 64) / 64;
  }
  if (pieces.length === 0) pieces.push(1 / 32);
  return pieces;
}

function addChord(measure: Measure, start: number, duration: number, pitches: number[], fifths: number, triplet: TripletMark | null): Chord {
  const chord = new Chord(measure);
  const shape = durationShape(duration, triplet);
  // 384 is the common denominator for binary 128ths and triplet 64ths.
  chord.position = new Fraction(Math.round(start * 384), 384);
  chord.duration = shape.fraction;
  chord.beats = shape.beats;
  chord.beams = shape.beams;
  chord.dot = shape.dot;
  chord.voice = 1;
  chord.rest = pitches.length === 0;
  if (pitches.length === 0) {
    const note = new Note(chord);
    note.rest = true;
    note.number = "0";
    chord.add(note);
  } else {
    for (const pitch of pitches) {
      const note = new Note(chord);
      const sp = spelling(pitch, fifths);
      note.pitch = pitch;
      note.step = sp.step;
      note.alter = sp.alter;
      note.octave = sp.octave;
      chord.add(note);
    }
  }
  measure.add(chord);
  return chord;
}

function linkTiedChords(left: Chord, right: Chord): void {
  for (const next of right.notes) {
    if (next.rest) continue;
    const previous = left.notes.find((note) => !note.rest && note.pitch === next.pitch);
    if (!previous) continue;
    previous.tieStart = true;
    previous.tieNext = next;
    next.tieEnd = true;
    next.tiePrev = previous;
  }
}

function addSegment(
  measure: Measure,
  start: number,
  duration: number,
  pitches: number[],
  fifths: number,
  triplet: TripletMark | null,
  preserveSourceRhythmSpelling = false,
  beatDuration = 1,
): Chord[] {
  if (triplet || Math.abs(duration * 32 - Math.round(duration * 32)) > 1e-8) {
    return [addChord(measure, start, duration, pitches, fifths, triplet)];
  }
  const pieces = preserveSourceRhythmSpelling
    ? splitNormalDuration(duration)
    : splitMetricalDuration(duration, start, beatDuration);
  const chords: Chord[] = [];
  let position = start;
  for (const piece of pieces) {
    chords.push(addChord(measure, position, piece, pitches, fifths, null));
    position += piece;
  }
  if (pitches.length > 0 && chords.length > 1) {
    for (let index = 1; index < chords.length; index++) {
      linkTiedChords(chords[index - 1], chords[index]);
    }
  }
  return chords;
}

interface PositionedChord {
  chord: Chord;
  partIndex: number;
  start: number;
  pitches: number[];
}

function positionedChords(score: Score): PositionedChord[] {
  const result: PositionedChord[] = [];
  score.parts.forEach((part, partIndex) => {
    for (const measure of part.measures) {
      const measureStart = measure.position.toFloat();
      for (const entry of measure.entries) {
        if (!(entry instanceof Chord) || entry.rest) continue;
        result.push({
          chord: entry,
          partIndex,
          start: measureStart + entry.position.toFloat(),
          pitches: entry.notes.filter((note) => !note.rest).map((note) => note.pitch),
        });
      }
    }
  });
  return result;
}

function gestureTarget(
  score: Score,
  chords: readonly PositionedChord[],
  gesture: MidiSlashGesture,
  expectedPitches: readonly number[],
): Chord | null {
  const track = gesture.events.find((event) => event.track !== undefined)?.track;
  const candidates = chords.filter((item) => {
    if (Math.abs(item.start - gesture.anchor) > 1 / 96) return false;
    const sourceTrack = score.parts[item.partIndex]?.sourceTrack;
    if (track !== undefined && sourceTrack !== null && sourceTrack !== track) return false;
    return expectedPitches.some((pitch) => item.pitches.includes(pitch));
  });
  candidates.sort((left, right) => {
    const leftMatches = expectedPitches.filter((pitch) => left.pitches.includes(pitch)).length;
    const rightMatches = expectedPitches.filter((pitch) => right.pitches.includes(pitch)).length;
    return rightMatches - leftMatches ||
      Math.abs(left.start - gesture.anchor) - Math.abs(right.start - gesture.anchor) ||
      left.partIndex - right.partIndex;
  });
  return candidates[0]?.chord ?? null;
}

function decorativeNote(chord: Chord, pitch: number): Note {
  const note = new Note(chord);
  const fifths = chord.measure.key.fifths;
  const spelled = spelling(pitch, fifths);
  note.pitch = pitch;
  note.step = spelled.step;
  note.alter = spelled.alter;
  note.octave = spelled.octave;
  note.init(fifths, new AccidentalStat(fifths));
  return note;
}

function applyMidiOrnaments(score: Score, gestures: MidiSlashGestureAnalysis): void {
  const chords = positionedChords(score);
  for (const gesture of gestures.arpeggio) {
    const expected = [...new Set(gesture.events.flatMap((event) => event.pitches))];
    const chord = gestureTarget(score, chords, gesture, expected);
    if (chord && expected.length >= 3) chord.arpeggio = true;
  }
  for (const gesture of gestures.grace) {
    const main = gesture.events[gesture.events.length - 1];
    if (!main) continue;
    const chord = gestureTarget(score, chords, gesture, main.pitches);
    if (!chord) continue;
    chord.graceNotes = gesture.events
      .slice(0, -1)
      .flatMap((event) => event.pitches.map((pitch) => decorativeNote(chord, pitch)));
  }
}

function applyMidiTempoMarks(
  score: Score,
  parsed: ParsedMidi,
  bounds: readonly MeasureBound[],
): number {
  for (const item of detectMidiTempoMarks(parsed)) {
    let index = bounds.findIndex((bound) => item.position < bound.end - 1e-8);
    if (index < 0) index = Math.max(0, bounds.length - 1);
    const bound = bounds[index];
    if (!bound) continue;
    const mark = new TempoMark();
    mark.measure = index;
    mark.offset = new Fraction(Math.round(Math.max(0, item.position - bound.start) * 192), 192);
    mark.kind = item.kind;
    mark.bpm = item.bpm;
    score.tempoMarks.push(mark);
  }
  return score.tempoMarks.length;
}

// quantizeHand orders attacks by start. Carry every still-sounding occurrence
// across barlines, in its original order, visiting later attacks only once.
function* eventsInMeasures(bounds: readonly MeasureBound[], events: readonly QuantizedChord[]) {
  let next = 0;
  let overlapping: QuantizedChord[] = [];
  for (const [index, bound] of bounds.entries()) {
    overlapping = overlapping.filter(event => event.end > bound.start + 1e-8);
    while (next < events.length && events[next].start < bound.end - 1e-8) {
      const event = events[next++];
      if (event.end > bound.start + 1e-8) overlapping.push(event);
    }
    yield { index, bound, overlapping };
  }
}

/** Write independent source occurrences using the existing per-note tie model.
 * Every attack/release splits the hand's current chord, so one chord tone can
 * stop while another continues, and a fresh same-pitch attack stays distinct. */
function makeIndependentPart(
  bounds: MeasureBound[],
  hand: "right" | "left" | null,
  events: QuantizedChord[],
  fifths: number,
  metadata?: { instrumentName: string; voiceIndex: number; sourceTrack: number },
  preserveSourceRhythmSpelling = false,
): Part {
  const part = new Part();
  part.hand = hand;
  if (metadata) {
    part.instrumentName = metadata.instrumentName;
    part.voiceIndex = metadata.voiceIndex;
    part.sourceTrack = metadata.sourceTrack;
  }
  const lastByOccurrence = new Map<QuantizedChord, Note>();
  for (const { index, bound, overlapping } of eventsInMeasures(bounds, events)) {
    const measure = new Measure(index);
    measure.position = new Fraction(Math.round(bound.start * 32), 32);
    measure.time = new Time(bound.beats, bound.beatType);
    measure.timeChange = index > 0 && bound.timeChange;
    measure.key = new Key();
    measure.key.fifths = fifths;
    if (index === bounds.length - 1) measure.barline = BarStyle.LIGHT_HEAVY;
    const beatDuration = bound.beatType === 8 && bound.beats >= 6 && bound.beats % 3 === 0
      ? 1.5 : 4 / bound.beatType;
    const boundaries = [...new Set([bound.start, bound.end, ...overlapping.flatMap((event) =>
      [Math.max(bound.start, event.start), Math.min(bound.end, event.end)])])].sort((a, b) => a - b);
    for (let at = 0; at + 1 < boundaries.length; at++) {
      const start = boundaries[at]!, end = boundaries[at + 1]!;
      const active = overlapping.filter((event) => event.start <= start + 1e-8 && event.end >= end - 1e-8)
        .sort((a, b) => b.pitches[0]! - a.pitches[0]! || a.start - b.start);
      const chords = addSegment(measure, start - bound.start, end - start,
        active.map((event) => event.pitches[0]!), fifths, null, preserveSourceRhythmSpelling, beatDuration);
      // addSegment's legacy pitch-only ties are appropriate for unique
      // pitches, but cannot identify overlapping equal-pitch occurrences.
      for (const chord of chords) for (const note of chord.notes) {
        note.tiePrev = note.tieNext = null;
        note.tieStart = note.tieEnd = false;
      }
      for (const chord of chords) active.forEach((event, member) => {
        const note = chord.notes[member]!;
        const previous = lastByOccurrence.get(event);
        if (previous) {
          previous.tieNext = note;
          previous.tieStart = true;
          note.tiePrev = previous;
          note.tieEnd = true;
        }
        lastByOccurrence.set(event, note);
      });
    }
    measure.init({ keepChords: true, primaryVoice: true });
    part.measures.push(measure);
  }
  return part;
}

function makePart(
  bounds: MeasureBound[],
  hand: "right" | "left" | null,
  events: QuantizedChord[],
  fifths: number,
  metadata?: { instrumentName: string; voiceIndex: number; sourceTrack: number },
  preserveSourceRhythmSpelling = false,
): Part {
  const part = new Part();
  part.hand = hand;
  if (metadata) {
    part.instrumentName = metadata.instrumentName;
    part.voiceIndex = metadata.voiceIndex;
    part.sourceTrack = metadata.sourceTrack;
  }
  const tuplets = new Map<number, Chord[]>();
  // The same QuantizedChord object is visited once for every measure it
  // overlaps. Remember its last notated fragment so a release beyond a
  // barline becomes one adjacent tie chain instead of a new attack.
  const eventLastChord = new Map<QuantizedChord, Chord>();
  for (const { index: mi, bound, overlapping } of eventsInMeasures(bounds, events)) {
    const beatDuration = bound.beatType === 8
      && bound.beats >= 6
      && bound.beats % 3 === 0
      ? 1.5
      : 4 / bound.beatType;
    const measure = new Measure(mi);
    measure.position = new Fraction(Math.round(bound.start * 48), 48);
    measure.time = new Time(bound.beats, bound.beatType);
    measure.timeChange = mi > 0 && bound.timeChange;
    measure.key = new Key();
    measure.key.fifths = fifths;
    if (mi === bounds.length - 1) measure.barline = BarStyle.LIGHT_HEAVY;
    let cursor = bound.start;
    for (const event of overlapping) {
      const start = Math.max(bound.start, event.start);
      const end = Math.min(bound.end, event.end);
      if (start > cursor + 1e-8) {
        addSegment(
          measure,
          cursor - bound.start,
          start - cursor,
          [],
          fifths,
          null,
          preserveSourceRhythmSpelling,
          beatDuration,
        );
      }
      // A source release may outlast the last member of a local tuplet.
      // Only that member belongs inside the 3:2 bracket; its remaining sound
      // uses normal metrical values and the same tie chain across barlines.
      const memberEnd = event.triplet ? event.start + event.triplet.cell : start;
      const tripletEnd = Math.min(end, memberEnd);
      const tripletChords = event.triplet && tripletEnd > start + 1e-8
        ? addSegment(
          measure,
          start - bound.start,
          tripletEnd - start,
          event.pitches,
          fifths,
          event.triplet,
          preserveSourceRhythmSpelling,
          beatDuration,
        ) : [];
      const ordinaryStart = event.triplet ? Math.max(start, memberEnd) : start;
      const ordinaryChords = end > ordinaryStart + 1e-8
        ? addSegment(
          measure,
          ordinaryStart - bound.start,
          end - ordinaryStart,
          event.pitches,
          fifths,
          null,
          preserveSourceRhythmSpelling,
          beatDuration,
        ) : [];
      if (tripletChords.length > 0 && ordinaryChords.length > 0) {
        linkTiedChords(tripletChords[tripletChords.length - 1], ordinaryChords[0]);
      }
      const eventChords = [...tripletChords, ...ordinaryChords];
      const previous = eventLastChord.get(event);
      if (previous && eventChords[0]) linkTiedChords(previous, eventChords[0]);
      if (eventChords.length > 0) eventLastChord.set(event, eventChords[eventChords.length - 1]);
      if (event.triplet) {
        const list = tuplets.get(event.triplet.id) ?? [];
        list.push(...tripletChords);
        tuplets.set(event.triplet.id, list);
      }
      cursor = Math.max(cursor, end);
    }
    if (cursor < bound.end - 1e-8) {
      addSegment(
        measure,
        cursor - bound.start,
        bound.end - cursor,
        [],
        fifths,
        null,
        preserveSourceRhythmSpelling,
        beatDuration,
      );
    }
    measure.init({ keepChords: true, primaryVoice: true });
    part.measures.push(measure);
  }
  for (const chords of tuplets.values()) {
    if (chords.length !== 3) continue;
    const first = chords[0].notes[0], last = chords[2].notes[0];
    first.tupletBegin = true;
    last.tupletEnd = true;
    const tuplet = new Tuplet(first, last);
    // Every member belongs to the group. Attaching only the endpoints made
    // subsequent Score→TXT conversions emit the middle note twice/outside it.
    for (const chord of chords) for (const note of chord.notes) note.tuplet = tuplet;
  }
  return part;
}

function normalizedTrackAssignments(parsed: ParsedMidi, options: MidiImportOptions): MidiTrackAssignment[] {
  const soundingTracks = parsed.tracks.filter((track) => track.noteCount > 0);
  // Explicit ensemble assignments may deliberately include an empty row.
  // Slash-score vc:N uses this to keep enabled voices visible as full rests.
  const available = new Set(
    (options.trackAssignments?.length ? parsed.tracks : soundingTracks)
      .map((track) => track.index),
  );
  const requested = options.trackAssignments?.length
    ? options.trackAssignments
    : soundingTracks.map((track, index) => ({
      track: track.index,
      instrumentName: track.name.trim() || `乐器 ${index + 1}`,
      voice: 1,
    }));
  const used = new Set<number>();
  const clean: MidiTrackAssignment[] = [];
  for (const item of requested) {
    if (!available.has(item.track) || used.has(item.track)) continue;
    used.add(item.track);
    clean.push({
      track: item.track,
      instrumentName: item.instrumentName.trim() || `乐器 ${clean.length + 1}`,
      voice: Math.max(1, Math.round(item.voice) || 1),
    });
  }
  const groupOrder = new Map<string, number>();
  for (const item of clean) if (!groupOrder.has(item.instrumentName)) groupOrder.set(item.instrumentName, groupOrder.size);
  const medians = new Map(trackMedians(parsed).map((item) => [item.track, item.pitch]));
  clean.sort((a, b) =>
    groupOrder.get(a.instrumentName)! - groupOrder.get(b.instrumentName)! ||
    a.voice - b.voice ||
    (medians.get(b.track) ?? 0) - (medians.get(a.track) ?? 0) ||
    a.track - b.track,
  );
  const nextVoice = new Map<string, number>();
  for (const item of clean) {
    const voice = (nextVoice.get(item.instrumentName) ?? 0) + 1;
    nextVoice.set(item.instrumentName, voice);
    item.voice = voice;
  }
  return clean;
}

export function midiToScore(parsed: ParsedMidi, options: MidiImportOptions): MidiImportResult {
  const notes = workNotes(parsed);
  // Keyboard/number TXT already carries grace, arpeggio, and triplet
  // semantics in its delimiters.  Running the heuristic MIDI gesture
  // detector over that synthetic MIDI can reinterpret the return notes of an
  // explicit mordent triplet as grace notes on the following attack.  In the
  // source-rhythm-preserving path those decorations are restored directly by
  // the TXT importer, so keep the heuristic detector out of the round trip.
  const detectedGestures: MidiSlashGestureAnalysis = options.preserveSourceRhythmSpelling || options.preserveIndependentNoteEnds
    ? { grace: [], arpeggio: [], triplet: [] }
    : detectMidiSlashGestures(parsed, options.quantize);
  const gestures: MidiSlashGestureAnalysis = {
    ...detectedGestures,
    triplet: options.detectTriplets ? detectedGestures.triplet : [],
  };
  const ensembleMode = options.scoreMode === "ensemble";
  const resolvedMode = options.handMode === "auto" ? inferHands(parsed).mode : options.handMode;
  const sourceNotes = snapDetectedArpeggios(
    notes.filter((note) => !isDetectedGraceNote(note, gestures)),
    gestures,
  );
  const assignments = ensembleMode ? normalizedTrackAssignments(parsed, options) : [];
  if (ensembleMode && assignments.length === 0) throw new Error("总谱导入至少需要选择一条含音符的 MIDI 轨道");
  const streams = ensembleMode
    ? assignments.map((assignment) => sourceNotes.filter((note) => note.source.track === assignment.track))
    : splitHands(parsed, sourceNotes, resolvedMode, options.splitPitch);
  let quantized = streams.map((notes) => quantizeHand(
    notes, options.quantize, options.detectTriplets, [],
    options.preserveSourceRhythmSpelling,
    options.preserveIndependentNoteEnds,
  ));
  // Local quantization is authoritative: an interleaved global candidate can
  // accidentally reuse a humanized member of a different local tuplet. Never
  // remember two different attack positions for the same source note.
  const localSourceStarts = new Map<ParsedMidiNote, number>();
  for (const local of quantized.flatMap((part) => part.tripletGestures)) {
    for (const event of local.events) {
      for (const source of event.sourceNotes ?? []) localSourceStarts.set(source, event.start);
    }
  }
  gestures.triplet = gestures.triplet.filter((gesture) => gesture.events.every((event) =>
    (event.sourceNotes ?? []).every((source) => {
      const localStart = localSourceStarts.get(source);
      return localStart === undefined || Math.abs(localStart - event.start) < 1e-8;
    })));
  // The TXT serializer can restore a shared, cross-hand tuplet bracket. JPW
  // needs a complete tuplet in each voice, so keep its existing local,
  // representable quantization when the output is JPW (also the default).
  const sourceTriplets = options.outputFormat === "keyboard" || options.outputFormat === "number"
    ? gestures.triplet : [];
  if (sourceTriplets.length > 0) {
    quantized = streams.map((notes) => quantizeHand(
      notes, options.quantize, options.detectTriplets, sourceTriplets,
      options.preserveSourceRhythmSpelling,
      options.preserveIndependentNoteEnds,
    ));
  }
  // The cache records adopted decisions, including an explicit empty list.
  // JPW/default import did not apply global candidates; a later TXT export
  // must not infer that those candidates supplied the score's attack clock.
  gestures.triplet = sourceTriplets;
  // Merge only groups actually adopted by hand/track quantization. Do not
  // rerun a detector here: disabled triplet recognition must stay disabled.
  for (const local of quantized.flatMap((part) => part.tripletGestures)) {
    const existing = gestures.triplet.find((gesture) =>
      gesture.division === local.division && Math.abs(gesture.anchor - local.anchor) < 1e-8);
    if (!existing) {
      gestures.triplet.push(local);
      continue;
    }
    existing.events.forEach((event, index) => {
      const member = local.events[index];
      if (!member) return;
      event.pitches = [...new Set([...event.pitches, ...member.pitches])];
      event.sourceNotes = [...new Set([...(event.sourceNotes ?? []), ...(member.sourceNotes ?? [])])];
    });
  }
  gestures.triplet.sort((left, right) => left.anchor - right.anchor);
  const openingSignature = options.preserveSourceRhythmSpelling
    ? [...parsed.timeSignatures]
      .filter((signature) => signature.tick === 0
        && signature.beats > 0
        && [2, 4, 8, 16].includes(signature.beatType))
      .pop()
    : undefined;
  const openingMeasureLength = openingSignature
    ? openingSignature.beats * 4 / openingSignature.beatType
    : options.beats * 4 / options.beatType;
  let end = Math.max(openingMeasureLength, options.preserveIndependentNoteEnds ? parsed.endTick / parsed.ppq : 0);
  for (const part of quantized) for (const event of part.events) end = Math.max(end, event.end);
  const warnings: string[] = [];
  if (parsed.keySignatures.length > 1) warnings.push(`忽略了 ${parsed.keySignatures.length - 1} 次中途调号变化`);
  if (ensembleMode) {
    const assigned = new Set(assignments.map((item) => item.track));
    const omitted = parsed.tracks.filter((track) => track.noteCount > 0 && !assigned.has(track.index));
    if (omitted.length > 0) warnings.push(`未导入 ${omitted.length} 条未分配的含音符轨道`);
  }
  const bounds = buildMeasureBounds(parsed, options, end, warnings);
  const score = new Score();
  score.title = options.title?.trim() || parsed.title || "MIDI 导入";
  score.subtitle = options.subtitle?.trim() ?? "";
  score.composer = options.composer?.trim() ?? "";
  score.arranger = options.arranger?.trim() ?? "";
  score.lyricist = options.lyricist?.trim() ?? "";
  score.instrumentName = options.instrumentName?.trim() ?? "";
  score.tempoBpm = Math.max(
    0.1,
    Math.round((options.tempoBpm ?? Math.round(parsed.tempos[0]?.bpm ?? 90)) * 10) / 10,
  );
  score.tempoBeatUnit = options.tempoBeatUnit ?? "quarter";
  const writePart = options.preserveIndependentNoteEnds ? makeIndependentPart : makePart;
  if (ensembleMode) {
    score.ensemble = true;
    score.instrumentName = "";
    for (let i = 0; i < assignments.length; i++) {
      const assignment = assignments[i];
      score.parts.push(writePart(bounds, null, quantized[i].events, options.fifths, {
        instrumentName: assignment.instrumentName,
        voiceIndex: assignment.voice,
        sourceTrack: assignment.track,
      }, options.preserveSourceRhythmSpelling));
    }
  } else if (resolvedMode === "double") {
    score.piano = true;
    if (!score.instrumentName) score.instrumentName = "钢琴";
    score.parts.push(writePart(
      bounds,
      "right",
      quantized[0].events,
      options.fifths,
      undefined,
      options.preserveSourceRhythmSpelling,
    ));
    score.parts.push(writePart(
      bounds,
      "left",
      quantized[1].events,
      options.fifths,
      undefined,
      options.preserveSourceRhythmSpelling,
    ));
  } else {
    score.parts.push(writePart(
      bounds,
      null,
      quantized[0].events,
      options.fifths,
      undefined,
      options.preserveSourceRhythmSpelling,
    ));
  }
  normalizeOpeningPickup(score);
  applyMidiOrnaments(score, gestures);
  const tempoMarkCount = applyMidiTempoMarks(score, parsed, bounds);
  if (parsed.tempos.length > 1) {
    warnings.push(tempoMarkCount > 0
      ? `已保留 ${tempoMarkCount} 个渐快、渐慢或稳定速度标记`
      : `检测到 ${parsed.tempos.length - 1} 次速度变化，但没有形成可读的速度标记`);
  }
  score.parseRepeatInf();
  rememberMidiSlashGestures(score, parsed, gestures);
  const layoutMode = ensembleMode ? "ensemble" : resolvedMode === "double" ? "piano" : "single";
  const instrumentCount = ensembleMode
    ? new Set(score.parts.map((part) => part.instrumentName)).size
    : 1;
  return {
    score,
    summary: {
      handCount: !ensembleMode && resolvedMode === "double" ? 2 : 1,
      layoutMode,
      partCount: score.parts.length,
      instrumentCount,
      quantize: options.quantize,
      tripletGroups: quantized.reduce((s, x) => s + x.tripletGroups, 0),
      graceGroups: gestures.grace.length,
      arpeggioGroups: gestures.arpeggio.length,
      suspectedGraceCount: durationStatistics(notes).suspectedGraceCount,
      simplifiedOverlaps: quantized.reduce((s, x) => s + x.simplifiedOverlaps, 0),
      ignoredEvents: parsed.ignoredEvents,
      warnings,
      ...(options.preserveIndependentNoteEnds ? {
        preserveIndependentNoteEnds: true,
        sourceEndQuarter: parsed.endTick / parsed.ppq,
        notationEndQuarter: bounds[bounds.length - 1]!.end,
        trailingPaddingQuarter: bounds[bounds.length - 1]!.end - parsed.endTick / parsed.ppq,
      } : {}),
    },
  };
}
