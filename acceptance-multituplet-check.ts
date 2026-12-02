/** Independent delivery acceptance: expected attacks are calculated from n
 * equal divisions of an explicit one-quarter span, never from a serializer. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { Chord, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import {
  analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore,
  parseSlashScore, scoreToSlashScore,
} from "./src/slashscore";

type ExpectedNote = [number, string, number, number, number];
const scale = [0, 2, 4, 5, 7, 9, 11];
const groups = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const native = (text: string): Score => fromJpw(JpwFile.fromString(text)!);
const rounded = (value: number) => Math.round(value * 1e8);
const key = (note: ExpectedNote) => [note[0], note[1], note[2], rounded(note[3]), rounded(note[4])].join(":");
const results: Array<{ label: string; passed: boolean; notes?: number; duration?: number; error?: string }> = [];
let assertions = 0;

function compare(score: Score, expected: ExpectedNote[], duration: number, label: string) {
  const actual = buildTimeline(score, { writtenOrder: true });
  assert.equal(rounded(actual.duration), rounded(duration), `${label}: total clock`);
  assert.deepEqual(actual.notes.map(note => key([
    note.part, score.parts[note.part]!.hand, note.pitch, note.t0, note.t1,
  ])).sort(), expected.map(key).sort(), `${label}: part/hand/pitch/onset/release/multiplicity`);
  assertions += 2;
}

function compareGroup(score: Score, count: number, scope: "voice" | "all", start: number, label: string, textProjection = false) {
  const groups = new Set(score.parts[0]!.measures.flatMap(measure => measure.entries.flatMap(entry =>
    entry instanceof Chord ? entry.notes.flatMap(note => note.tuplet ? [note.tuplet] : []) : [])));
  assert.equal(groups.size, 1, `${label}: one tuplet identity`);
  const group = [...groups][0]!;
  assert.equal(group.ratioNumerator, count, `${label}: ratio numerator survives`);
  assert.equal(group.ratioDenominator, count === 3 ? 2 : count === 9 ? 8 : 4, `${label}: ratio denominator survives`);
  // TXT deliberately narrows a legacy all-voice bracket when a parallel
  // ordinary rhythm needs its own clock (independentlyTimedTuplets). Native
  // round trips preserve ownership, and a voice-owned bracket must never grow.
  if (!textProjection || scope === "voice") assert.equal(group.scope, scope, `${label}: voice ownership survives`);
  else assert.ok(group.scope === "all" || group.scope === "voice", `${label}: safe text projection scope`);
  assert.equal(rounded(group.actualStart!.toFloat()), rounded(start), `${label}: bracket start`);
  assert.equal(rounded(group.actualEnd!.toFloat()), rounded(start + 1), `${label}: bracket ends independently of sustain`);
}

function connect(left: Chord, right: Chord) {
  const a = left.notes[0]!;
  const b = right.notes.find(note => note.pitch === a.pitch)!;
  assert.ok(b, "tie fixture must have matching pitch");
  assert.ok(a.absoluteTick.plus(left.duration!).equals(b.absoluteTick), "tie fixture must be contiguous");
  a.tieStart = true; a.tieNext = b;
  b.tieEnd = true; b.tiePrev = a;
  right.transparentContinuation = right.notes.every(note => note.tiePrev !== null);
}

function exercise(count: number, tieIn: boolean, tieOut: boolean, crossBar: boolean, scope: "voice" | "all") {
  const label = `${count}-tuplet/${scope}/${crossBar ? "cross-bar" : "same-bar"}/${tieIn ? "in" : "no-in"}/${tieOut ? "out" : "no-out"}`;
  const before = crossBar ? 3 : 1;
  const total = crossBar ? 8 : 4;
  const suffix = count === 3 ? "_" : count === 9 ? "___" : "__";
  const pitches = Array.from({ length: count }, (_, index) => 60 + scale[index % 7]!);
  const lastDegree = String((count - 1) % 7 + 1);
  const body = Array.from({ length: count }, (_, index) => `${index % 7 + 1}${suffix}`).join(" ");
  const right = crossBar
    ? `1-- {( ${count} }${body}) | ${lastDegree}--- |]`
    : `1 {( ${count} }${body}) ${lastDegree}- |]`;
  const cleanRight = right.replace(/\{\( (\d) \}/g, "{($1}");
  const left = crossBar ? "1, 2, 3, 4, | 5, 6, 7, 1, |]" : "1,_ 2,_ 3,_ 4,_ 5,_ 6,_ 7,_ 1,_ |]";
  const source = native(`.Title\nTitle={Independent ${count} acceptance}\nInstrument={钢琴}\nKeyAndMeters={1=C,4/4}\n.Voice.RH\n${cleanRight}\n.Voice.LH\n${left}\n`);
  const chords = source.parts[0]!.measures.flatMap(measure => measure.entries.filter((entry): entry is Chord => entry instanceof Chord && !entry.rest));
  assert.equal(chords.length, count + 2, `${label}: original visible member count`);
  const tuple = chords[1]!.notes[0]!.tuplet!;
  assert.ok(tuple, `${label}: actual Tuplet exists`);
  assert.equal(tuple.ratioNumerator, count, `${label}: displayed numerator`);
  assert.equal(tuple.ratioDenominator, count === 3 ? 2 : count === 9 ? 8 : 4, `${label}: actual ratio denominator`);
  tuple.scope = scope; tuple.partIndex = 0; tuple.voiceIndex = 1;
  if (tieIn) connect(chords[0]!, chords[1]!);
  if (tieOut) connect(chords[count]!, chords[count + 1]!);
  const expected: ExpectedNote[] = [[0, "right", 60, 0, tieIn ? before + 1 / count : before]];
  for (let index = 0; index < count; index++) {
    if (index === 0 && tieIn) continue;
    expected.push([0, "right", pitches[index]!, before + index / count,
      index === count - 1 && tieOut ? total : before + (index + 1) / count]);
  }
  if (!tieOut) expected.push([0, "right", pitches[count - 1]!, before + 1, total]);
  for (let index = 0; index < 8; index++) expected.push([
    1, "left", 48 + scale[index % 7]!, index * (crossBar ? 1 : .5), (index + 1) * (crossBar ? 1 : .5),
  ]);
  const verify = (score: Score, suffix: string, textProjection = false) => {
    compare(score, expected, total, `${label}/${suffix}`);
    compareGroup(score, count, scope, before, `${label}/${suffix}`, textProjection);
  };
  verify(source, "source");
  let jpw = source;
  for (let pass = 1; pass <= 2; pass++) {
    jpw = native(scoreToJpwabc(jpw));
    verify(jpw, `JPW-${pass}`);
  }
  for (const kind of ["keyboard", "number"] as const) {
    let current = source;
    for (let pass = 1; pass <= 2; pass++) {
      const body = scoreToSlashScore(current, kind, 32, ".", groups, 2);
      const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...groups,
        voiceCount: 2, symbolDurations: { ".": 32 } };
      const text = embedSlashScoreOptionsFromScore(body, current, options);
      current = parseSlashScore(text, defaultSlashScoreOptions(kind, analyzeSlashScore(text))).score;
      verify(current, `${kind}-${pass}`, true);
      verify(native(scoreToJpwabc(current)), `${kind}-JPW-${pass}`, true);
    }
  }
  results.push({ label, passed: true, notes: expected.length, duration: total });
}

for (const count of [3, 5, 6, 7, 9]) for (const scope of ["voice", "all"] as const)
  for (const crossBar of [false, true]) for (const tieIn of [false, true]) for (const tieOut of [false, true]) {
    const label = `${count}-tuplet/${scope}/${crossBar ? "cross-bar" : "same-bar"}/${tieIn ? "in" : "no-in"}/${tieOut ? "out" : "no-out"}`;
    try { exercise(count, tieIn, tieOut, crossBar, scope); }
    catch (error) { results.push({ label, passed: false, error: error instanceof Error ? error.stack : String(error) }); }
  }
const output = process.env.TUPLET_ACCEPTANCE_OUTPUT ?? "artifacts/acceptance-multituplet";
mkdirSync(output, { recursive: true });
writeFileSync(`${output}/results.json`, JSON.stringify({
  passed: results.every(result => result.passed), assertions,
  caseCount: results.length, failedCases: results.filter(result => !result.passed).length, results,
}, null, 2));
console.log(`Independent multituplet acceptance: ${results.filter(result => result.passed).length}/${results.length} cases; ${assertions} event/clock assertions.`);
for (const result of results.filter(result => !result.passed).slice(0, 8)) console.error(`${result.label}: ${result.error?.split("\n")[0]}`);
assert.ok(results.every(result => result.passed), `See ${output}/results.json for failures`);
