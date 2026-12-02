import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Fraction } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { buildTimeline } from "./src/score/timeline";
import { createInputTuplet } from "./src/score/input-edit";
import { Chord, type Score, type InputTupletCount } from "./src/score/score";
import { analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore, parseSlashScore, scoreToSlashScore } from "./src/slashscore/index";

// Root-agent acceptance: explicit musical oracle, original written snapshot,
// raw model -> normal serializer -> normal parser, twice, plus JPW and plain TXT.
// Observation mode records failures; ordinary mode fails the process.
const observe = process.argv.includes("--observe");
const outputArg = process.argv.find(arg => arg.startsWith("--output="));
const output = resolve(outputArg?.slice(9) ?? process.env.TUPLET_MATRIX_OUTPUT ?? "artifacts/round2-matrix");
mkdirSync(output, { recursive: true });
const counts = [3, 5, 6, 7, 9] as const;
const denominators = [1, 2, 4, 8, 16, 32, 64] as const;
const spellings = ["---", "-", "", "_", "__", "___", "____"];
const dense = "[35]__ 1__ 6__ ([35]__ [35]__) 1__ 6__ 1__ [35]__ 1__ 6__ ([35]__ [35]__) 1__ 6__ 0__";
const mode = { braceMode: "arpeggio", bracketMode: "triplet", angleMode: "grace", parenMode: "chord" } as const;
const tick = (n: number) => Math.round(n * 1e8);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
type Event = [number, number, number, number];
const sortEvents = (events: Event[]) => events.map(e => [e[0], e[1], tick(e[2]), tick(e[3])]).sort();
const sound = (score: Score) => {
  const t = buildTimeline(score, { writtenOrder: true });
  return { events: sortEvents(t.notes.map(n => [n.part, n.pitch, n.t0, n.t1])), duration: tick(t.duration) };
};
const partSound = (value: ReturnType<typeof sound>, part: number) => value.events.filter(e => e[0] === part);
const attacks = (value: ReturnType<typeof sound>) => [...new Set(value.events.map(e => `${e[1]}/${e[2]}`))].sort();
const native = (text: string) => {
  const score = fromJpw(JpwFile.fromString(text));
  if (!score) throw Error("native parse returned null");
  return score;
};
function source(denominator: number, hand: number) {
  let gap = 4 - 4 / denominator;
  const prefix: string[] = [];
  denominators.forEach((n, index) => { if (4 / n <= gap) { prefix.push("0" + spellings[index]); gap -= 4 / n; } });
  const target = [...prefix, (hand === 1 ? "6," : "6") + spellings[denominators.indexOf(denominator as typeof denominators[number])]].join(" ");
  return `.Title\nTitle = {二次修复独立140矩阵}\nInstrument = {钢琴}\nKeyAndMeters = {1=C,4/4}\nTempo = {96}\n.Voice.RH\n${hand === 1 ? dense : target} | 1--- |]\n.Voice.LH\n${hand === 1 ? target : dense} | 1,--- |]\n.Words\n`;
}
// This event table comes from the written sixteen-note grid above, not from
// reparsing either the repaired serializer or its output.
function expected(hand: number, denominator: number, count?: number) {
  const other = 1 - hand;
  const events: Event[] = [];
  for (const base of [0, 2]) {
    for (const pitch of [64, 67]) events.push([other, pitch, base, base + 0.25], [other, pitch, base + 0.75, base + 1.25]);
    events.push([other, 60, base + 0.25, base + 0.5], [other, 69, base + 0.5, base + 0.75],
      [other, 60, base + 1.25, base + 1.5], [other, 69, base + 1.5, base + 1.75]);
    if (base === 0) events.push([other, 60, base + 1.75, base + 2]);
  }
  const span = 4 / denominator;
  events.push([hand, hand === 0 ? 69 : 57, 4 - span, 4 - span + span / (count ?? 1)],
    [0, 60, 4, 8], [1, 48, 4, 8]);
  return { events: sortEvents(events), duration: tick(8) };
}
function written(score: Score, partIndex: number) {
  const ids = new Map<object, unknown>();
  score.parts.forEach((part, pi) => part.measures.forEach((measure, mi) => measure.entries.forEach(entry => {
    if (!(entry instanceof Chord)) return;
    const occurrences = new Map<number, number>();
    entry.notes.forEach(note => {
      const occurrence = occurrences.get(note.pitch) ?? 0; occurrences.set(note.pitch, occurrence + 1);
      ids.set(note, [pi, mi, entry.position.toString(), note.pitch, occurrence]);
    });
  })));
  return score.parts[partIndex].measures.map(measure => ({
    position: measure.position.toString(), duration: measure.duration.toString(),
    entries: measure.entries.filter((e): e is Chord => e instanceof Chord).map(chord => ({
      at: chord.position.toString(), duration: chord.duration?.toString(), rest: chord.rest,
      beams: chord.beams, dot: chord.dot, beats: chord.beats,
      notes: chord.notes.map(note => ({
        pitch: note.pitch, number: note.number, rest: note.rest,
        tiePrev: note.tiePrev ? ids.get(note.tiePrev) : null,
        tieNext: note.tieNext ? ids.get(note.tieNext) : null,
        ratio: note.tuplet ? [note.tuplet.ratioNumerator, note.tuplet.ratioDenominator] : null,
      })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    })),
  }));
}
function wire(score: Score, kind: "keyboard" | "number", division: 16 | 32 | 64) {
  const body = scoreToSlashScore(score, kind, division, ".", mode, 2);
  const options = { ...defaultSlashScoreOptions(kind, analyzeSlashScore(body)), ...mode,
    voiceCount: 2, symbolDurations: { ".": division } };
  return { body, text: embedSlashScoreOptionsFromScore(body, score, options), options };
}
type Failure = { stage: string; check: string; actual?: unknown; expected?: unknown };
type Row = { count: number; groupDenominator: number; groupQuarters: string; partEdited: number; kind: string; division: number; passed: boolean; failures: Failure[]; checks: number; skipped: number };
const rows: Row[] = [];
for (const count of counts) for (const denominator of denominators) for (const hand of [0, 1]) for (const kind of ["keyboard", "number"] as const) {
  const row: Row = { count, groupDenominator: denominator, groupQuarters: new Fraction(4, denominator).toString(),
    partEdited: hand, kind, division: Math.max(16, denominator), passed: false, failures: [], checks: 0, skipped: 0 };
  const test = (stage: string, check: string, actual: unknown, wanted: unknown = true) => {
    row.checks++; if (!same(actual, wanted)) row.failures.push({ stage, check, actual, expected: wanted });
  };
  try {
    const start = 4 - 4 / denominator;
    const score = native(source(denominator, hand));
    const before = sound(score), otherWritten = written(score, 1 - hand);
    const expectedAfter = expected(hand, denominator, count);
    test("before", "independentOriginalEventsAndClock", before, expected(hand, denominator));
    const created = createInputTuplet(score, { partIndex: hand, measureIndex: 0, offset: new Fraction(4).minus(new Fraction(4, denominator)) }, new Fraction(4, denominator), count as InputTupletCount);
    test("create", "operationSucceeded", created.changed);
    const inspect = (value: Score, stage: string) => {
      const actual = sound(value);
      test(stage, "independentAllEventsAndClock", actual, expectedAfter);
      test(stage, "untouchedPartEvents", partSound(actual, 1 - hand), partSound(before, 1 - hand));
      test(stage, "untouchedPartWrittenStructure", written(value, 1 - hand), otherWritten);
      const groups = new Set(value.parts[hand].measures[0].entries.flatMap(entry => entry instanceof Chord ? entry.notes.filter(note => note.tuplet).map(note => note.tuplet!) : []));
      test(stage, "exactlyOneGroup", groups.size, 1);
      const group = [...groups][0];
      if (group) {
        test(stage, "ratio", [group.ratioNumerator, group.ratioDenominator], [count, count === 3 ? 2 : count === 9 ? 8 : 4]);
        const members = group.memberChords();
        test(stage, "memberCount", members.length, count);
        test(stage, "memberBoundaries", members.map(chord => [tick(chord.position.toFloat()), tick(chord.duration?.toFloat() ?? -1)]),
          Array.from({ length: count }, (_, i) => [tick(start + i * (4 / denominator) / count), tick((4 / denominator) / count)]));
        test(stage, "onlyFirstMemberSounds", members.map(chord => chord.notes.some(n => !n.rest)), Array.from({ length: count }, (_, i) => i === 0));
        test(stage, "groupEnd", tick(group.actualEnd?.toFloat() ?? -1), tick(4));
      }
    };
    inspect(score, "model-created");
    let value = score;
    for (const round of [1, 2]) {
      const encoded = wire(value, kind, row.division as 16 | 32 | 64);
      test(`body-${round}`, "noAutomaticRatioPrefix", /\[@\d+:\d+/.test(encoded.body), false);
      const symbols = encoded.body.split(/\r?\n/).flatMap(line => {
        const match = /^\s*(\S+)\s*=\s*(\d+)\s*分音符\s*$/.exec(line); return match ? [[match[1], Number(match[2])]] : [];
      });
      test(`body-${round}`, "existingDotDivisionOnly", symbols, [[".", row.division]]);
      const plain = parseSlashScore(encoded.body, encoded.options);
      test(`plain-${round}`, "legalDiagnostics", plain.summary.diagnostics.filter(d => d.severity === "error").map(d => d.message), []);
      test(`plain-${round}`, "distinctAttacksOnBinaryGrid", attacks(sound(plain.score)), attacks(expectedAfter));
      test(`plain-${round}`, "fullClock", sound(plain.score).duration, expectedAfter.duration);
      const parsed = parseSlashScore(encoded.text, defaultSlashScoreOptions(kind, analyzeSlashScore(encoded.text)));
      test(`editable-${round}`, "legalDiagnostics", parsed.summary.diagnostics.filter(d => d.severity === "error").map(d => d.message), []);
      inspect(parsed.score, `editable-${round}`);
      const jpw = native(scoreToJpwabc(parsed.score));
      inspect(jpw, `native-${round}`);
      value = parsed.score;
      if (denominator === 1 && hand === 1 && [6, 9].includes(count)) {
        writeFileSync(resolve(output, `${kind}-${count}-round-${round}.txt`), encoded.text);
      }
    }
  } catch (error) {
    row.failures.push({ stage: "exception", check: String(error) });
  }
  row.passed = row.failures.length === 0; rows.push(row);
}
const groupBy = (key: keyof Row) => Object.fromEntries([...new Set(rows.map(row => String(row[key])))].map(value => {
  const selected = rows.filter(row => String(row[key]) === value);
  return [value, { total: selected.length, passed: selected.filter(row => row.passed).length, failed: selected.filter(row => !row.passed).length, skipped: 0 }];
}));
const summary = { passed: rows.every(row => row.passed), total: rows.length, passedCases: rows.filter(row => row.passed).length,
  failedCases: rows.filter(row => !row.passed).length, skippedCases: 0, assertions: rows.reduce((sum, row) => sum + row.checks, 0),
  originalMathFailures: rows.filter(row => row.failures.some(f => f.stage === "before")).length,
  musicalOrClockFailures: rows.filter(row => row.failures.some(f => f.check === "independentAllEventsAndClock")).length,
  untouchedEventsFailures: rows.filter(row => row.failures.some(f => f.check === "untouchedPartEvents")).length,
  untouchedWrittenFailures: rows.filter(row => row.failures.some(f => f.check === "untouchedPartWrittenStructure")).length,
  breakdown: { count: groupBy("count"), denominator: groupBy("groupDenominator"), hand: groupBy("partEdited"), format: groupBy("kind") } };
writeFileSync(resolve(output, "summary.json"), JSON.stringify(summary, null, 2));
writeFileSync(resolve(output, "cases.json"), JSON.stringify(rows, null, 2));
console.log(JSON.stringify(summary));
if (!summary.passed && !observe) process.exitCode = 1;
