import { Fraction } from "../common/fraction";
import { AccidentalStat, alignJpwWrittenAccidentals, Chord, KeyMark, MusicCommon, Note, Score } from "./score";
import { chordArpeggioNoteGroups, setChordArpeggioPitchGroups } from "./arpeggio";
import { spellPitch } from "./musicxml-export";

function anchorCompare(
  left: { measure: number; offset: Fraction },
  right: { measure: number; offset: Fraction },
): number {
  return left.measure - right.measure || left.offset.compareTo(right.offset);
}

function absolutePosition(note: Note): { measure: number; offset: Fraction } {
  return {
    measure: note.chord.measure.index,
    offset: note.chord.position,
  };
}

function tieRoot(note: Note): Note {
  let current = note;
  const seen = new Set<Note>();
  while (current.tiePrev && !seen.has(current.tiePrev)) {
    seen.add(current);
    current = current.tiePrev;
  }
  return current;
}

function inRange(
  position: { measure: number; offset: Fraction },
  start: { measure: number; offset: Fraction },
  end: { measure: number; offset: Fraction } | null,
): boolean {
  if (anchorCompare(position, start) < 0) return false;
  return end === null || anchorCompare(position, end) < 0;
}

/**
 * Apply a local key change while preserving the visible numbered degree.
 *
 * An attack retains its scale degree. Every continuation retains the root's
 * sounding pitch, including when its written segment crosses either key boundary.
 */
export function applyKeyChangeKeepingDegrees(
  score: Score,
  partIndex: number,
  measureIndex: number,
  offset: Fraction,
  fifths: number,
): boolean {
  const part = score.parts[partIndex];
  if (!part || measureIndex < 0 || measureIndex >= part.measures.length) return false;
  if (fifths < -7 || fifths > 7 || !Number.isInteger(fifths)) return false;
  if (offset.compareTo(new Fraction(0)) < 0) return false;

  const start = { measure: measureIndex, offset };
  const sorted = [...score.keyMarks]
    .filter((mark) => mark.measure >= 0 && mark.offset.compareTo(new Fraction(0)) >= 0)
    .sort(anchorCompare);
  const existing = sorted.find((mark) =>
    mark.measure === measureIndex && mark.offset.equals(offset));
  const previousMarks = [...sorted]
    .filter((mark) => anchorCompare(mark, start) < 0);
  const previous = previousMarks.length > 0 ? previousMarks[previousMarks.length - 1] : undefined;
  const oldFifths = existing?.fifths ?? previous?.fifths ?? part.measures[measureIndex].key.fifths;
  const oldTonic = MusicCommon.getBasePitchOfKey({ fifths: oldFifths, name: "" } as { fifths: number; name: string });
  const newTonic = MusicCommon.getBasePitchOfKey({ fifths, name: "" } as { fifths: number; name: string });
  const delta = newTonic - oldTonic;
  const next = sorted.find((mark) => anchorCompare(mark, start) > 0) ?? null;

  if (existing) existing.fifths = fifths;
  else score.keyMarks.push(new KeyMark(measureIndex, offset, fifths));
  score.keyMarks.sort(anchorCompare);

  // An exact beat-zero key can be reflected in the legacy Measure cache. A
  // mid-measure mark must not change the measure's opening key.
  if (offset.equals(new Fraction(0))) {
    for (const scorePart of score.parts) {
      const measure = scorePart.measures[measureIndex];
      if (!measure) continue;
      measure.key.fifths = fifths;
      measure.keyChange = measureIndex > 0;
    }
  }
  if (oldFifths === fifths) return true;

  // Capture written note identities before transposing any member. Pitch-only
  // matching afterwards can attach a wave to a different, unselected unison.
  const localGroups = score.parts.flatMap(scorePart => scorePart.measures.flatMap(measure =>
    measure.entries.flatMap(entry => entry instanceof Chord && entry.arpeggio
      ? [{ chord: entry, groups: chordArpeggioNoteGroups(entry) }] : [])));
  const crossMembers = score.crossPartArpeggios.flatMap(mark => {
    const available = new Map([...new Set(mark.pitches.map(member => member.part))].map(index => [index,
      score.parts[index]?.measures[mark.measure]?.entries.flatMap(entry =>
        entry instanceof Chord && entry.position.equals(mark.offset)
          ? entry.notes.filter(note => !note.rest && !note.softDeleted) : []) ?? []]));
    return mark.pitches.flatMap(member => {
      const notes = available.get(member.part) ?? [];
      const index = notes.findIndex(note => note.pitch === member.pitch);
      return index < 0 ? [] : [{ member, note: notes.splice(index, 1)[0] }];
    });
  });

  for (const scorePart of score.parts) {
    let keyIndex = 0;
    const tieMoves = new Map<Note, boolean>();
    for (const measure of scorePart.measures) {
      if (inRange({ measure: measure.index, offset: new Fraction(0) }, start, next)) measure.key.fifths = fifths;
      let activeFifths = score.keyMarks[keyIndex - 1]?.fifths ?? measure.key.fifths;
      let written: Record<string, number> = {};
      let rewriteAccidentals = false;
      const entries = measure.entries.filter((entry): entry is Chord => entry instanceof Chord)
        .sort((a, b) => a.position.compareTo(b.position));
      for (const entry of entries) {
        const position = { measure: measure.index, offset: entry.position };
        while (keyIndex < score.keyMarks.length && anchorCompare(score.keyMarks[keyIndex], position) <= 0) {
          activeFifths = score.keyMarks[keyIndex++].fifths;
          written = {};
          rewriteAccidentals = false;
        }
        const tonic = MusicCommon.getBasePitch(MusicCommon.keyNameOfFifths(activeFifths));
        const within = inRange(position, start, next);
        for (const note of [...entry.notes, ...entry.graceNotes]) {
          if (note.rest || note.softDeleted) continue;
          // Chords are in score order. Propagate the attack's decision down a
          // held chain without walking back to its root for every segment.
          const move = note.tiePrev ? tieMoves.get(note) ?? inRange(absolutePosition(tieRoot(note)), start, next) : within;
          tieMoves.delete(note);
          if (note.tieNext) tieMoves.set(note.tieNext, move);
          if (!within && !move) continue;
          if (move) note.pitch += delta;
          rewriteAccidentals = true;
          if (move !== within) {
            const sounding = new Note(entry);
            sounding.pitch = note.pitch;
            Object.assign(note, spellPitch(sounding, activeFifths));
            note.init(activeFifths, new AccidentalStat(activeFifths));
          } else {
            // The movable degree is fixed; derive the new letter and absolute
            // alteration so staff/MusicXML spelling agrees with JPW playback.
            note.step = MusicCommon.jpToStep(note.number, tonic, activeFifths);
            const relative = note.pitch - tonic - 12 * note.jpOctave - MusicCommon.stepToPitch(note.number);
            note.alter = MusicCommon.getAlter(note.step, activeFifths) + relative;
            note.octave = (note.pitch - note.alter - MusicCommon.stepToPitch(note.step)) / 12 - 1;
          }
        }
        alignJpwWrittenAccidentals(entry, tonic, written, rewriteAccidentals);
      }
    }
  }
  for (const { chord, groups } of localGroups) {
    setChordArpeggioPitchGroups(chord, groups.map(group => group.map(note => note.pitch)));
  }
  for (const { member, note } of crossMembers) member.pitch = note.pitch;
  return true;
}
