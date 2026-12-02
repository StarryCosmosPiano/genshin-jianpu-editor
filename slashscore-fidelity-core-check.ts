import assert from "node:assert/strict";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { buildTimeline } from "./src/score/timeline";
import { Chord, type Score } from "./src/score/score";
import {
  analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore,
  parseSlashScore, scoreToSlashScore,
} from "./src/slashscore";

const groups = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const native = (text: string): Score => fromJpw(JpwFile.fromString(text)!);
const fixture = (right: string, left: string, meter = "4/4"): Score => native(
  `.Title\nTitle = TXT并行节奏与短尾回归\nInstrument={钢琴}\nKeyAndMeters={1=C,${meter}}\n.Voice.RH\n${right}\n.Voice.LH\n${left}\n`);
const timeline = (score: Score) => buildTimeline(score, { writtenOrder: true });
const rounded = (value: number) => Math.round(value * 1e8);
// Sorting retains duplicate entries: matching attacks alone cannot prove duration or hand fidelity.
const events = (score: Score) => timeline(score).notes.map(note =>
  [note.part, note.pitch, rounded(note.t0), rounded(note.t1)].join(":" )).sort();
type Expected = { events: string[]; duration: number };
let checks = 0;
function same(expected: Expected, actual: Score, label: string): void {
  assert.deepEqual(events(actual), expected.events, `${label}: part/pitch/start/end/multiplicity`);
  assert.equal(rounded(timeline(actual).duration), expected.duration, `${label}: written clock`);
  checks++;
}
function roundTrip(score: Score, label: string): void {
  const expected = { events: events(score), duration: rounded(timeline(score).duration) };
  const reopened = native(scoreToJpwabc(score));
  same(expected, reopened, `${label}: native`);
  for (const kind of ["keyboard", "number"] as const) for (const division of [16, 32, 64] as const)
    for (const wholeMeasureGroups of label === "three-beat-final" || label === "half-beat-final" ? [false, true] : [false]) {
    let current = reopened;
    for (let pass = 1; pass <= 2; pass++) {
      const notation = { ...defaultSlashScoreOptions(kind, analyzeSlashScore("")),
        symbolDurations: { ".": division }, wholeMeasureGroups };
      const body = scoreToSlashScore(current, kind, division, ".",
        { ...groups, ...(wholeMeasureGroups ? { durationNotation: notation } : {}) }, current.parts.length);
      const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...groups,
        symbolDurations: { ".": division }, voiceCount: current.parts.length, wholeMeasureGroups };
      if (!wholeMeasureGroups && pass === 1 && (label === "three-beat-final" || label === "half-beat-final")) {
        const plain = parseSlashScore(body, defaultSlashScoreOptions(kind, analyzeSlashScore(body)));
        assert.deepEqual(plain.summary.diagnostics.filter(d => d.severity === "error"), []);
        same(expected, plain.score, `${label}: ${kind}/${division}/no-footer`);
      }
      const text = embedSlashScoreOptionsFromScore(body, current, options);
      current = parseSlashScore(text, defaultSlashScoreOptions(kind, analyzeSlashScore(text))).score;
      same(expected, current, `${label}: ${kind}/${division}/${wholeMeasureGroups ? "measure" : "beat"}/${pass}\n${text}`);
    }
  }
}

const rightTuplets = "{(3}1_ 2_ 3_) {(3}4_ 5_ 6_) 1 2";
const leftBinary = "1___ 2___ 3___ 4___ 5___ 6___ 7___ 1'___ 1'___ 7___ 6___ 5___ 4___ 3___ 2___ 1___ 1 2";
const cases: Array<[string, Score, number, number]> = [
  ["three-beat-final", fixture("1--- | 2-- |]", "5,--- | 6,-- |]"), 4, 7],
  ["rest-and-three-beat-final", fixture("0_ 1_ 2 3 4 | 1-- |]", "0--- | 0-- |]"), 5, 7],
  ["half-beat-final", fixture("1--- | 2_ |]", "5,--- | 6,_ |]"), 4, 4.5],
  ["complete-middle-short-final", fixture("1--- | 2--- | 3-- |]", "5,--- | 6,--- | 7,-- |]"), 6, 11],
  ["local-all-tuplet-with-binary", fixture(`${rightTuplets} |]`, `${leftBinary} |]`), 26, 4],
  ["outside-tail-with-binary", fixture("{(3}4_ 2_ (3_) 3-) 4_ 4_ |]",
    "1,___ 2,___ 3,___ 4,___ 5,___ 6,___ 7,___ 1___ 1, 2, 3, |]"), 16, 4],
  ["reversed-hands", fixture(`${leftBinary} |]`, `${rightTuplets} |]`), 26, 4],
  ["long-context-with-short-tail", fixture(
    `${"1--- | ".repeat(58)}${rightTuplets} | ${"2--- | ".repeat(8)}${rightTuplets} | 3-- |]`,
    `${"5,--- | ".repeat(58)}${leftBinary} | ${"6,--- | ".repeat(8)}${leftBinary} | 7,-- |]`), 186, 275],
];
for (const [label, score, count, duration] of cases) {
  assert.equal(timeline(score).notes.length, count, `${label}: source count`);
  assert.equal(rounded(timeline(score).duration), rounded(duration), `${label}: source clock`);
  roundTrip(score, label);
}

function keyboardRow(body: string) {
  const text = "键盘谱\n4/4拍：\n. = 16分音符\n" + body;
  return parseSlashScore(text, defaultSlashScoreOptions("keyboard", analyzeSlashScore(text)));
}
const rowErrors = (body: string) => keyboardRow(body).summary.diagnostics
  .filter(d => d.severity === "error").map(d => d.message).join("\n");
const fullRow = "A..../S..../D..../F..../\n";
const halfTail = "末小节时长 = 0.5四分音符\n";
const opening = "// 开头留白 0.5 拍，随后从首音开始。\n音符自身时值 = 16分音符\n";
const entered = "A./S.../D.../F.../\n";
assert.equal(rowErrors(opening + entered), "");
assert.equal(timeline(keyboardRow(opening + entered).score).notes[0]?.t0, 0.5);
assert.match(rowErrors(opening.replace("0.5", "0.25") + entered), /只有/);
assert.match(rowErrors(opening + entered.replace("S...", "S..")), /第 2 拍只有/);
assert.match(rowErrors(fullRow + halfTail + "G.../"), /超过/);
assert.match(rowErrors(fullRow + halfTail + "G./"), /只有/);
assert.match(rowErrors(fullRow + halfTail + "G../H..../"), /超出/);
assert.match(rowErrors(fullRow + "末小节时长 = 2四分音符\nG..../"), /小节只有/);
for (const body of [halfTail + "A../", "音符自身时值 = 16分音符\n" + halfTail + "A./"]) {
  assert.equal(rowErrors(body), "");
  const single = timeline(keyboardRow(body).score);
  assert.deepEqual(single.notes.map(n => [n.pitch, n.t0, n.t1]), [[60, 0, 0.5]]);
  assert.equal(single.duration, 0.5);
}
// Adjacent groups touching at a fractional beat must share one slicing window;
// their explicit tied members also continue across the next barline.
const adjacent = fixture(
  "1--- | 1'__ {(3}1'_ 7_ 5___ 5.__) {(3}2_ 1_ 7,___ 7,.__) {(3}6_ 5_ 5___ 5.__) {(3}[35]_ 3_ 3___) | {(3}3.__) 3._ 1__ 3._ 3._ 2__ 2__ 1._ |]",
  '1, 1, 1, [7,2]__ {(3}[7,2]_ 3,_ [3,1]___) |{(3}[3,1].__) {(3}[6,3]_ [3,1]_ [3,1]___ [3,1].__) {(3}5,_ [3,5,]_ 3,___ 3,.__) [4,6,]__ 1,__ [3,5,]__ 6,_ 2,_ |2,__ [3,5,]__ 2,__ 5,__ [1,6,]__ [3,1]__ 7,__ 3,__ 3,__ 1,_ [2,5,]__ [2,5,]__ [1,2,5,]._ |]');
for (const part of adjacent.parts) {
  const chords = part.measures.flatMap(measure => measure.entries.filter((entry): entry is Chord => entry instanceof Chord));
  for (let i = 1; i < chords.length; i++) {
    const chord = chords[i]!, previous = chords[i - 1]!;
    const tuplet = chord.notes[0]?.tuplet, prior = previous.notes[0]?.tuplet;
    if (!tuplet || !prior || tuplet !== prior && previous.measure === chord.measure) continue;
    const matched = chord.notes.filter(note => !note.rest && previous.notes.some(other => other.pitch === note.pitch));
    if (matched.length !== chord.notes.length || matched.length !== previous.notes.length) continue;
    for (const note of matched) {
      const from = previous.notes.find(other => other.pitch === note.pitch)!;
      from.tieNext = note; from.tieStart = true; note.tiePrev = from; note.tieEnd = true;
    }
    chord.transparentContinuation = true;
  }
}
assert.equal(timeline(adjacent).duration, 12);
roundTrip(adjacent, "adjacent-fractional-groups-with-ties");
// Scope=all is valid JPW-local notation. Saving must preserve it while isolating ordinary parallel rhythm.
const local = fixture(`${rightTuplets} |]`, `${leftBinary} |]`);
assert.ok(local.parts[0]!.measures[0]!.entries.filter(entry => entry instanceof Chord)
  .flatMap(entry => (entry as Chord).notes).some(note => note.tuplet?.scope === "all"));
console.log(`TXT parallel rhythm and short tail: ${checks} native/TXT checks passed (portable, no private fixtures).`);
