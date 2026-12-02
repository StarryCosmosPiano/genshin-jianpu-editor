import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { Chord, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import {
  analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore,
  parseSlashScore, scoreToSlashScore, slashScoreDiagnostics, type SlashScoreKind,
} from "./src/slashscore";

const modes = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const kinds = ["keyboard", "number"] as const;
const native = (text: string) => fromJpw(JpwFile.fromString(text)!);
const read = (text: string, kind: SlashScoreKind) => parseSlashScore(text, defaultSlashScoreOptions(kind, analyzeSlashScore(text)));
const rounded = (value: number) => Math.round(value * 1e8);
const timeline = (score: Score) => buildTimeline(score, { writtenOrder: true });
let checks = 0;

function scoreWith(right: string, left: string, meter = "4/4", title = "连音测试") {
  return native(`.Title\nTitle = ${title}\nInstrument={钢琴}\nKeyAndMeters={1=C,${meter}}\nTempo={96}\n.Voice.RH\n${right}\n.Voice.LH\n${left}\n`);
}
function identity(score: Score) {
  const data = timeline(score);
  return { end: rounded(data.duration), notes: data.notes.map(note =>
    [score.parts[note.part]!.hand, note.part, note.pitch, rounded(note.t0), rounded(note.t1)].join(":")).sort() };
}
function same(expected: Score, actual: Score, label: string) {
  assert.deepEqual(identity(actual), identity(expected), label);
  checks++;
}
function saved(score: Score, kind: SlashScoreKind, division: 16 | 32 | 64 = 32) {
  const body = scoreToSlashScore(score, kind, division, ".", modes, score.parts.length);
  const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...modes, voiceCount: score.parts.length,
    symbolDurations: { ".": division } };
  return { body, text: embedSlashScoreOptionsFromScore(body, score, options) };
}
function strict(score: Score, label: string, division: 16 | 32 | 64 = 32) {
  for (const kind of kinds) {
    let current = score;
    for (let pass = 1; pass <= 2; pass++) {
      const parsed = read(saved(current, kind, division).text, kind);
      assert.deepEqual(parsed.summary.diagnostics.filter(item => item.severity === "error"), [], `${label} ${kind} diagnostics`);
      current = parsed.score;
      same(score, current, `${label} ${kind} ${pass}`);
      same(score, native(scoreToJpwabc(current)), `${label} ${kind} ${pass} JPW`);
    }
  }
}
function link(left: Chord, right: Chord, pitch?: number) {
  const remaining = [...right.notes];
  for (const from of left.notes.filter(note => pitch === undefined || note.pitch === pitch)) {
    const index = remaining.findIndex(note => note.pitch === from.pitch);
    assert.notEqual(index, -1);
    const to = remaining.splice(index, 1)[0]!;
    assert.ok(from.absoluteTick.plus(left.duration!).equals(to.absoluteTick));
    from.tieStart = true; from.tieNext = to;
    to.tieEnd = true; to.tiePrev = from;
  }
  right.transparentContinuation = right.notes.every(note => note.tiePrev !== null);
}
function group(count: number, low = false) {
  const suffix = count === 3 ? "_" : count === 9 ? "___" : "__";
  return `{(${count}}` + Array.from({ length: count }, (_, index) =>
    `${index % 7 + 1}${low ? "," : ""}${suffix}`).join(" ") + ")";
}
const chords = (score: Score, measure: number) => score.parts[0]!.measures[measure]!.entries
  .filter((entry): entry is Chord => entry instanceof Chord && !entry.rest);

for (const n of [5, 6, 7, 9]) {
  for (const m of [0, 3, 7, 9]) {
    const base = scoreWith(`${group(n)} 1 2 3 |]`, `${m ? group(m, true) : "1,__ 2,__ 3,__ 4,__"} 2, 3, 4, |]`);
    const expectedCount = n + (m || 4) + 6;
    assert.equal(timeline(base).notes.length, expectedCount);
    for (const division of [16, 32, 64] as const) {
      strict(base, `${n} against ${m || "binary"}/${division}`, division);
      for (const kind of kinds) {
        const { body } = saved(base, kind, division);
        const actual = read(body, kind);
        assert.deepEqual(actual.summary.diagnostics.filter(item => item.severity === "error"), []);
        const onsets = timeline(actual.score);
        assert.equal(onsets.duration, 4);
        assert.equal(onsets.notes.length, expectedCount);
        for (const [part, lane] of base.parts.entries()) {
          assert.equal(actual.score.parts[part]!.hand, lane.hand);
          const expected = timeline(base).notes.filter(note => note.part === part).sort((a, b) => a.t0 - b.t0);
          const got = onsets.notes.filter(note => note.part === part).sort((a, b) => a.t0 - b.t0);
          assert.deepEqual(got.map(note => note.pitch), expected.map(note => note.pitch));
          for (let index = 0; index < expected.length; index++) {
            assert.ok(Math.abs(got[index]!.t0 - expected[index]!.t0) <= 2 / division + 1e-8,
              `${n} against ${m}, ${kind}, onset ${index}`);
          }
        }
      }
    }
  }
}
// Fifteen distinct time columns must fit before the next ordinary attack
// when nine and seven notes are compressed into a quarter of a beat.
const quarterBeat = (count: number, low = false) => group(count, low).replace(/_+/g, value => value + "__");
const dense = scoreWith(quarterBeat(9) + " 4._ 1 2 3 |]", quarterBeat(7, true) + " 5,._ 3, 4, 5, |]");
strict(dense, "short-nine-against-seven");
for (const kind of kinds) {
  const body = saved(dense, kind).body;
  assert.doesNotMatch(body, /\[@\d+:\d+|^: *=|^.+ = (?:128|256)分音符/m,
    "fifteen onset columns share the existing dots and bracket; no auxiliary symbol");
  assert.match(body, /共享拍格/);
  const plain = read(body, kind);
  assert.deepEqual(plain.summary.warnings, []);
  const data = timeline(plain.score);
  assert.equal(data.duration, 4);
  assert.equal(data.notes.length, timeline(dense).notes.length);
  for (const part of [0, 1]) {
    const expected = timeline(dense).notes.filter(note => note.part === part).sort((a, b) => a.t0 - b.t0);
    const actual = data.notes.filter(note => note.part === part).sort((a, b) => a.t0 - b.t0);
    assert.deepEqual(actual.map(note => note.pitch), expected.map(note => note.pitch));
    for (const [index, note] of expected.entries()) {
      if (note.t0 < 0.25) assert.ok(Math.abs(actual[index]!.t0 - note.t0) <= 1 / 32);
      else assert.equal(rounded(actual[index]!.t0), rounded(note.t0), "ordinary attack after the group");
    }
  }
}
// Repeated same-pitch attacks straddle an independent, partly tied chord.
// Each original occurrence and the part of the chord that reattacks survive.
const partial = scoreWith("1 [13] {(5}[13]__ 2__ 3__ 4__ [15]__) [15] | 2--- |]",
  "5, 5, 5, 5, | 6,--- |]");
const v = chords(partial, 0);
link(v[1]!, v[2]!, 60); link(v[6]!, v[7]!, 67);
strict(partial, "partial-chord-both-boundaries");
// Independent member groups touch at a non-binary beat fraction. Only the
// upper staff changes rhythm; the lower staff holds its original voice clock.
const adjacent = scoreWith("1_ {(3}1__) {(3}2__ 3__) 4 {(7}1__ 2__ 3__ 4__ 5__ 6__ 7__) 5 |]",
  "5,--- |]");
link(chords(adjacent, 0)[0]!, chords(adjacent, 0)[1]!);
strict(adjacent, "adjacent-fractional-start");
const grace = scoreWith("{(5}{2'}3'__ 3'__ 2'__ 1'__ 2'__) 1 2 3 |]", "1,__ 2,__ 3,__ 4,__ 2, 3, 4, |]");
assert.equal(chords(grace, 0)[0]!.graceNotes[0]!.pitch, 74);
strict(grace, "grace-before-member");
const across = scoreWith("1 2 3 0_ {(3}1._ |1__ 2__ 3__) 0_ 2 3 4 |]",
  "5,--- | 4,--- |]");
link(chords(across, 0).at(-1)!, chords(across, 1)[0]!);
strict(across, "barline-member-continuation");

// Files already containing an explicit ratio or a user-defined fine
// duration glyph retain their original meaning with no shared-grid header.
for (const [count, normal, glyphs] of [[5,4,2], [6,4,2], [7,4,2], [9,8,1]] as const) {
  const symbols = Array.from({ length: count }, (_, i) => String(i%7+1) + ":".repeat(glyphs)).join("");
  const source = `数字谱\n4/4拍：\n. = 32分音符\n: = 32分音符\n方括号 = 三连音\n[@${count}:${normal} ${symbols}]/2......../3......../4......../\n`;
  const data = read(source,"number");
  assert.deepEqual(data.summary.diagnostics.filter(item => item.severity === "error"), []);
  const hits = timeline(data.score).notes.filter(n => n.t0 < 1-1e-8);
  assert.equal(hits.length,count);
  hits.forEach((note,i) => assert.equal(rounded(note.t0),rounded(i/count)));
}
for (const ratio of ["10:8", "5:3", "7:0", "1:1", "5:x"]) {
  const source = `数字谱\n4/4拍：\n. = 16分音符\n方括号 = 三连音\n[@${ratio} 1.2.3.4.5.]/2..../3..../4..../\n`;
  const options = defaultSlashScoreOptions("number", analyzeSlashScore(source));
  assert.ok(slashScoreDiagnostics(source, options).some(item => item.message.includes("连音比例")));
  assert.throws(() => parseSlashScore(source, options), /连音比例/);
}
const example = scoreWith(
  "1 {(5}1__ 2__ 3__ 4__ 5__) 5- | 6- 1 {(6}2__ 3__ 4__ 5__ 6__ 7__) | 7 {(7}7__ 6__ 5__ 4__ 3__ 2__ 1__) 2- | {(9}2___ 3___ 4___ 5___ 6___ 7___ 1'___ 2'___ 3'___) 3'-- |]",
  "1, 5,__ 6,__ 7,__ 1__ 4, 5, | 6, 7, 1 5, | 5, 4, 3, 2, | 1,_ 5,_ 4, 5, 1, |]",
  "4/4", "多连音与双向延音");
const [first, second, third, fourth] = [0, 1, 2, 3].map(index => chords(example, index));
link(first![0]!, first![1]!); link(first![5]!, first![6]!);
link(second![7]!, third![0]!); link(third![0]!, third![1]!);
link(fourth![8]!, fourth![9]!);
strict(example, "example");
const root = "examples/多连音与双向延音";
if (process.argv.includes("--write-examples")) {
  writeFileSync(`${root}.jpwabc`, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(scoreToJpwabc(example), "utf16le")]));
  for (const kind of kinds) writeFileSync(`${root}_${kind === "keyboard" ? "键盘谱" : "数字谱"}（含元数据）.txt`, saved(example, kind).text);
}
same(example, native(readFileSync(`${root}.jpwabc`).subarray(2).toString("utf16le")), "saved example JPW");
for (const kind of kinds) {
  const text = readFileSync(`${root}_${kind === "keyboard" ? "键盘谱" : "数字谱"}（含元数据）.txt`, "utf8");
  same(example, read(text, kind).score, `saved example ${kind}`);
}
console.log(`Multituplet slash: ${checks} strict event/clock comparisons plus independent plain-text, ratio and file checks passed.`);
