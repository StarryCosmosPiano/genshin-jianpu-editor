import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fraction } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { buildTimeline } from "./src/score/timeline";
import { Chord, type Score } from "./src/score/score";
import { createInputTriplet, inputNoteAtCursor } from "./src/score/input-edit";
import {
  analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore,
  parseSlashScore, scoreToSlashScore, type SlashScoreKind, type SlashDurationDivision,
} from "./src/slashscore";

const directory = mkdtempSync(join(tmpdir(), "cross-beat-triplet-core-"));
const groups = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const nativeText = (right: string, left?: string) => `.Title\nTitle = 跨拍三连音回归\nInstrument = {钢琴}\nKeyAndMeters = {1=C,4/4}\nTempo = {115}\n${left ? ".Voice.RH" : ".Voice"}\n${right}\n${left ? `.Voice.LH\n${left}\n` : ""}`;
const native = (text: string) => fromJpw(JpwFile.fromString(text)!);
const timeline = (score: Score) => buildTimeline(score, { writtenOrder: true });
const rounded = (value: number) => Math.round(value * 1e8);
const events = (score: Score) => timeline(score).notes.map(note =>
  [note.part, note.pitch, rounded(note.t0), rounded(note.t1)].join(":" )).sort();
const tuplets = (score: Score) => [...new Set(score.parts.flatMap(part => part.measures.flatMap(measure =>
  measure.entries.flatMap(entry => entry instanceof Chord
    ? entry.notes.flatMap(note => note.tuplet ? [note.tuplet] : []) : []))))];
let writes = 0;
function roundTrip(score: Score, kind: SlashScoreKind, division: SlashDurationDivision): Score {
  const body = scoreToSlashScore(score, kind, division, ".", groups, score.parts.length);
  const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...groups,
    symbolDurations: { ".": division }, voiceCount: score.parts.length };
  const text = embedSlashScoreOptionsFromScore(body, score, options);
  const file = join(directory, `${++writes}-${kind}-${division}.txt`);
  writeFileSync(file, text, "utf8");
  const saved = readFileSync(file, "utf8");
  const restored = parseSlashScore(saved, defaultSlashScoreOptions(kind, analyzeSlashScore(saved))).score;
  assert.deepEqual(events(restored), events(score), `${kind}/${division}\n${saved}`);
  assert.equal(rounded(timeline(restored).duration), rounded(timeline(score).duration));
  const nativeRestored = native(scoreToJpwabc(restored));
  assert.deepEqual(events(nativeRestored), events(restored), `${kind}/${division}: native reopen`);
  assert.equal(rounded(timeline(nativeRestored).duration), rounded(timeline(restored).duration));
  return restored;
}
function matrix(score: Score): void {
  for (const kind of ["keyboard", "number"] as const) for (const division of [16, 32, 64] as const) {
    roundTrip(score, kind, division);
  }
}

const fixtures: Array<[string, string, string?]> = [
  ["minimal-quarter", "1 2 {(3}3 4 5) |]"],
  ["repeated-members", "1 2 {(3}3 3 3) |]"],
  ["eighth-control", "1 2 {(3}3_ 4_ 5_) 6 |]"],
  ["measure-50", "[7,2] [7,4] {(3}[472'] [64'] [5,4]) |]", "[3,4,] 4, {(3}4, 2, 3,) |]"],
  ["measure-49", "7 {(3}6,_ 7,_ 3_) {(3}5_ 7,_ 3_) [6,15]_ [7,26]_ |]", "{(3}4,_ 2,_ (3,_) 3,-) 4,_ 4,_ |]"],
  ["outside-tie-reverse-hands", "{(3}4_ 2_ (3_) 3-) 4_ 4_ |]", "7, {(3}6,_ 7,_ 3_) {(3}5,_ 7,_ 3_) [6,15]_ [7,26]_ |]"],
  ["outside-tie-ordinary-hand", "{(3}4_ 2_ (3_) 3-) 4_ 4_ |]", "1, 2, 3, 4, |]"],
  ["parallel-binary", "1 2 {(3}3 4 5) |]", "1, 2, 3,_ 4,_ 5,_ 6,_ |]"],
  ["later-entering-hand", "1 2 {(3}3 4 5) |]", "0 0 0_ 4,_ 5, |]"],
  ["overlap", "1 {(3}2 3 4) 5 |]", "1, 2, {(3}3, 4, 5,) |]"],
  ["nested-short-group", "1 2 {(3}3 4 5) |]", "1, 2, {(3}3,_ 4,_ 5,_) 6, |]"],
  ["following-normal", "1 {(3}2 3 4) 5 |]"],
  ["tie-chain", "1 {(3}2 (3 3)) 4 | 4--- |]"],
  ["middle-tail-rest", "1 {(3}2 0 4) 0 |]"],
  ["last-tuplet-rest", "1 {(3}2 3 0) 0 |]"],
];
for (const [label, right, left] of fixtures) {
  const score = native(nativeText(right, left));
  matrix(score);
  if (label === "minimal-quarter") {
    assert.deepEqual(events(score), [[0, 60, 0, 1], [0, 62, 1, 2], [0, 64, 2, 8 / 3],
      [0, 65, 8 / 3, 10 / 3], [0, 67, 10 / 3, 4]].map(([part, pitch, start, end]) =>
      [part, pitch, rounded(start!), rounded(end!)].join(":" )).sort());
    const reopened = native(scoreToJpwabc(score));
    assert.deepEqual(events(reopened), events(score));
    assert.ok(tuplets(reopened).every(tuplet => tuplet.scope === "all"));
    matrix(reopened);
  }
  if (label === "measure-50") {
    assert.equal(timeline(score).notes.length, 17);
    for (const [part, pitch] of [[0, 65], [0, 55], [1, 52]]) assert.ok(timeline(score).notes.some(note =>
      note.part === part && note.pitch === pitch && rounded(note.t0) === rounded(10 / 3) && note.t1 === 4));
    assert.ok(timeline(score).notes.filter(note => rounded(note.t0) === rounded(8 / 3))
      .every(note => rounded(note.t1) === rounded(10 / 3)));
  }
}

const edited = native(nativeText("1 2 3- |]", "1,--- |]"));
assert.equal(createInputTriplet(edited,
  { partIndex: 0, measureIndex: 0, offset: new Fraction(2) }, new Fraction(1)).changed, true);
for (const [numerator, pitch, number] of [[8, 65, "4"], [10, 67, "5"]] as const) {
  assert.equal(inputNoteAtCursor(edited,
    { partIndex: 0, measureIndex: 0, offset: new Fraction(numerator, 3), division: 4, lane: "rest" },
    { pitch, number }, new Fraction(1)).changed, true);
}
assert.ok(tuplets(edited).every(tuplet => tuplet.scope === "voice" && tuplet.partIndex === 0 && tuplet.voiceIndex === 1));
matrix(edited);
const reopenedEdited = native(scoreToJpwabc(edited));
assert.deepEqual(events(reopenedEdited), events(edited));
assert.ok(tuplets(reopenedEdited).every(tuplet =>
  tuplet.scope === "voice" && tuplet.partIndex === 0 && tuplet.voiceIndex === 1),
  "native reopen must preserve the edited group's hand and voice");
matrix(reopenedEdited);

const z = "\u2063";
const direct = `键盘谱\n4/4拍：\n点=16分音符\n方括号=三连音\n(${z}AZ)....(${z}SX)....[(${z}DC)....(${z}FV)....(${z}GB)....]/`;
const directScore = parseSlashScore(direct, {
  ...defaultSlashScoreOptions("keyboard", analyzeSlashScore(direct)), ...groups,
  voiceCount: 2, wholeMeasureGroups: true,
}).score;
assert.equal(tuplets(directScore).length, 2);
assert.equal(timeline(directScore).notes.length, 10);
assert.ok(tuplets(directScore).every(tuplet => tuplet.scope === "all"));
matrix(directScore);

// Public TXT has no annotations to recover the cross-beat member. The dots
// at the start of its next bracket must retain 3:2 spelling through JPW too.
let plainNativeChecks = 0;
for (const kind of ["keyboard", "number"] as const) for (const division of [16, 32, 64] as const) {
  const marks = ".".repeat(division / 4), half = ".".repeat(division / 8);
  const pitches = kind === "keyboard" ? ["A", "S", "D", "F", "G"] : ["1", "2", "3", "4", "5"];
  const [a, b, c, d, e] = pitches;
  for (const [body, expected] of [
    [`${a}${marks}/${b}${marks}/[${c}${marks}${d}${half}]/[${half}${e}${marks}]/`,
      [[60, 0, 1], [62, 1, 2], [64, 2, 8 / 3], [65, 8 / 3, 10 / 3], [67, 10 / 3, 4]]],
    [`${a}${marks}/${b}${marks}/[${c}${marks}${c}${half}]/[${half}${c}${marks}]/`,
      [[60, 0, 1], [62, 1, 2], [64, 2, 8 / 3], [64, 8 / 3, 10 / 3], [64, 10 / 3, 4]]],
    [`${a}${marks}/[${b}${marks}${c}${half}]/[${marks}${half}]/${marks}/`,
      [[60, 0, 1], [62, 1, 5 / 3], [64, 5 / 3, 4]]],
  ] as const) {
    const text = `${kind === "keyboard" ? "键盘谱" : "数字谱"}\n1 = C\n4/4拍：\n. = ${division}分音符\n方括号 = 三连音\n圆括号 = 和弦\n${body}`;
    let restored = parseSlashScore(text, defaultSlashScoreOptions(kind, analyzeSlashScore(text))).score;
    const signature = expected.map(([pitch, start, end]) =>
      [0, pitch, rounded(start), rounded(end)].join(":" )).sort();
    assert.deepEqual(events(restored), signature, `plain ${kind}/${division}`);
    for (let pass = 0; pass < 2; pass++) {
      restored = native(scoreToJpwabc(restored));
      assert.deepEqual(events(restored), signature, `plain ${kind}/${division}: native pass ${pass + 1}`);
      assert.equal(rounded(timeline(restored).duration), rounded(4));
      plainNativeChecks++;
    }
  }
}

console.log(`cross-beat-triplet-core-check: ok (${fixtures.length} fixtures, ${writes} file round-trips, ${plainNativeChecks} plain/native checks)`);
