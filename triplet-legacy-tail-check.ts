import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { Chord, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import {
  analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore,
  normalizeNotationAnnotations, notationAnnotationsFromScore, parseSlashScore, scoreToSlashScore,
} from "./src/slashscore";

const groups = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const native = (text: string): Score => fromJpw(JpwFile.fromString(text)!);
const rounded = (value: number) => Math.round(value * 1e8);
const timeline = (score: Score) => buildTimeline(score, { writtenOrder: true });
function identity(score: Score) {
  const data = timeline(score);
  return {
    // Sorting preserves duplicate occurrences, unlike a set of onsets.
    events: data.notes.map(note => [note.part, score.parts[note.part]?.hand ?? "", note.pitch,
      rounded(note.t0), rounded(note.t1)].join(":" )).sort(),
    duration: rounded(data.duration),
  };
}
let checks = 0;
function same(expected: ReturnType<typeof identity>, score: Score, label: string) {
  assert.deepEqual(identity(score), expected, `${label}: hand/pitch/onset/release/multiplicity/clock`);
  checks++;
}
function roundTrip(score: Score, label: string, divisions: readonly (16 | 32 | 64)[] = [16, 32, 64]) {
  const expected = identity(score);
  same(expected, native(scoreToJpwabc(score)), `${label}: native`);
  for (const kind of ["keyboard", "number"] as const) for (const division of divisions) {
    let current = score;
    for (let pass = 1; pass <= 2; pass++) {
      const body = scoreToSlashScore(current, kind, division, ".", groups, current.parts.length);
      const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...groups,
        voiceCount: current.parts.length, symbolDurations: { ".": division } };
      const originalText = embedSlashScoreOptionsFromScore(body, current, options);
      const text = originalText.replace(/(\/\/ @jpeditor )(.+)/, (_match, prefix, payload) => {
        const metadata = JSON.parse(payload);
        for (const annotation of metadata.an ?? []) {
          if (annotation.type !== "triplet" || annotation.sustainEnd === undefined) continue;
          const absoluteEnd = current.parts[annotation.part]!.measures[annotation.measure]!.position.toFloat() + annotation.sustainEnd;
          const tailMeasure = [...current.parts[annotation.part]!.measures].reverse().find(m => m.position.toFloat() < absoluteEnd - 1e-8)!;
          annotation.tailEnd = {measure:tailMeasure.index, offset:absoluteEnd - tailMeasure.position.toFloat()};
          delete annotation.sustainEnd;
        }
        return prefix + JSON.stringify(metadata);
      });
      const parsed = parseSlashScore(text, defaultSlashScoreOptions(kind, analyzeSlashScore(text)));
      current = parsed.score;
      same(expected, current, `${label}: ${kind}/${division}/save-${pass}`);
      same(expected, native(scoreToJpwabc(current)), `${label}: ${kind}/${division}/native-${pass}`);
    }
  }
}
function fixture(right: string, bars: number): Score {
  return native(`.Title\nTitle = 跨小节三连音延音回归\nInstrument={钢琴}\nKeyAndMeters={1=C,4/4}\n.Voice.RH\n${right}\n.Voice.LH\n${"1, 2, 3, 4, | ".repeat(bars)}]\n`);
}
function pitchedChords(score: Score) {
  return score.parts[0]!.measures.flatMap(measure => measure.entries.filter(
    (entry): entry is Chord => entry instanceof Chord && !entry.rest));
}
function tie(left: Chord, right: Chord, pitches?: readonly number[]) {
  const available = [...right.notes];
  for (const note of left.notes) {
    if (pitches && !pitches.includes(note.pitch)) continue;
    const index = available.findIndex(other => other.pitch === note.pitch);
    assert.ok(index >= 0, "fixture tie must have a matching destination");
    const next = available.splice(index, 1)[0]!;
    assert.ok(note.absoluteTick.plus(left.duration!).equals(next.absoluteTick), "fixture tie must be contiguous");
    note.tieStart = true; note.tieNext = next; next.tieEnd = true; next.tiePrev = note;
  }
  right.transparentContinuation = right.notes.every(note => note.tiePrev !== null);
}
const configurations = [
  { name: "single-note-cross-bar", right: "1- {(3}2 3 4) | 4_ 5_ 6 7 1' |]", bars: 2,
    tails: 1, pitches: undefined, expectedRelease: 4.5, expectedSustain: 4.5 },
  { name: "complete-chord-and-reattack", right: "1- {(3}2 3 [46]) | [46]_ [46]_ 5 6 7 |]", bars: 2,
    tails: 1, pitches: undefined, expectedRelease: 4.5, expectedSustain: 4.5 },
  { name: "partial-chord", right: "1- {(3}2 3 [46]) | 4_ 4_ 5 6 7 |]", bars: 2,
    tails: 1, pitches: [65], expectedRelease: 4.5, expectedSustain: undefined },
  { name: "single-note-multiple-bars", right: "1- {(3}2 3 4) | 4--- | 4_ 4_ 6 7 1' |]", bars: 3,
    tails: 2, pitches: undefined, expectedRelease: 8.5, expectedSustain: 8.5 },
  { name: "complete-chord-multiple-bars-and-reattack", right: "1- {(3}2 3 [46]) | [46]--- | [46]_ [46]_ 5 6 7 |]", bars: 3,
    tails: 2, pitches: undefined, expectedRelease: 8.5, expectedSustain: 8.5 },
  { name: "complete-then-partial-chord", right: "1- {(3}2 3 [46]) | [46]_ 4_ 5 6 7 |]", bars: 2,
    tails: 1, pitches: undefined, expectedRelease: 5, expectedSustain: 4.5, partialAfter: true },
] as const;
for (const configuration of configurations) for (const scope of ["all", "voice"] as const) {
  const score = fixture(configuration.right, configuration.bars);
  const chords = pitchedChords(score);
  const last = chords.findIndex(chord => chord.notes.some(note => note.tupletEnd));
  assert.ok(last >= 0, `${configuration.name}: fixture Tuplet`);
  const tuplet = chords[last]!.notes[0]!.tuplet!;
  tuplet.scope = scope; tuplet.partIndex = 0; tuplet.voiceIndex = 1;
  for (let i = 0; i < configuration.tails; i++) tie(chords[last + i]!, chords[last + i + 1]!, configuration.pitches);
  if ("partialAfter" in configuration) tie(chords[last + 1]!, chords[last + 2]!, [65]);
  const tail = timeline(score).notes.find(note => note.part === 0 && note.pitch === 65
    && rounded(note.t0) === rounded(10 / 3));
  assert.ok(tail, `${configuration.name}: source return note`);
  assert.equal(tail.t1, configuration.expectedRelease, `${configuration.name}: source release`);
  const annotation = notationAnnotationsFromScore(score).find(item => item.type === "triplet");
  assert.ok(annotation?.type === "triplet");
  assert.equal(annotation.sustainEnd, configuration.expectedSustain, `${configuration.name}: whole-chord metadata`);
  if (configuration.name === "partial-chord") {
    const untied = timeline(score).notes.find(note => note.part === 0 && note.pitch === 69
      && rounded(note.t0) === rounded(10 / 3));
    assert.equal(untied?.t1, 4, "partial tie must not extend the other chord member");
  }
  roundTrip(score, `${configuration.name}/${scope}`);
}
const base = { type: "triplet", part: 0, voice: 1, measure: 0, offset: 2, end: 4, scope: "voice" };
for (const sustainEnd of [-1, 3, 4, Infinity, NaN]) {
  const [annotation] = normalizeNotationAnnotations([{ ...base, sustainEnd }]);
  assert.ok(annotation?.type === "triplet");
  assert.equal(annotation.sustainEnd, undefined, "malformed/non-tail release is ignored");
  checks++;
}
// Optional private regression input: the portable fixtures above do not depend on it.
if (process.argv[2]) {
  const master = JSON.parse(readFileSync(process.argv[2], "utf8")) as { scoreText: string };
  const score = native(master.scoreText);
  const data = timeline(score);
  assert.equal(data.notes.length, 2160);
  assert.equal(data.duration, 285.25);
  assert.equal(data.notes.find(note => note.part === 0 && note.pitch === 81
    && rounded(note.t0) === rounded(34 / 3))?.t1, 12.5);
  roundTrip(score, "111-master-2160-notes", [64]);
}
console.log(`Legacy tailEnd Tuplet tails: ${checks} strict native/TXT checks passed.`);
