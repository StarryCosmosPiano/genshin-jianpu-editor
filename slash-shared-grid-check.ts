// Pure TXT must have a usable clock before any exact written timing is read.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Fraction, approximateFraction } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { Chord, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import { applyKeyChangeKeepingDegrees } from "./src/score/key-edit";
import {
  analyzeSlashScore,
  defaultSlashScoreOptions,
  embedSlashScoreOptionsFromScore,
  parseSlashScore,
  scoreToSlashScore,
  slashScoreDiagnostics,
  slashScoreSourceRows,
  SLASH_VOICE_SEPARATOR,
  stripSlashScoreOptions,
  type SlashDurationDivision,
  type SlashScoreKind,
} from "./src/slashscore";
import { sharedGridDirective, syncSlashSharedGrid } from "./src/slashscore/shared-grid";

const modes = {
  braceMode: "arpeggio",
  bracketMode: "triplet",
  parenMode: "chord",
  angleMode: "grace",
} as const;
const native = (right: string, left = "") =>
  fromJpw(
    JpwFile.fromString(
      ".Title\nTitle={共享拍格}\nKeyAndMeters={1=C,4/4}\n" +
        (left ? "Instrument={钢琴}\n.Voice.RH\n" : ".Voice\n") +
        right +
        (left ? "\n.Voice.LH\n" + left : "") +
        "\n.Words\n",
    )!,
  );
const sourceOptions = (text: string, kind: SlashScoreKind) =>
  defaultSlashScoreOptions(kind, analyzeSlashScore(text));
const read = (text: string, kind: SlashScoreKind) => parseSlashScore(text, sourceOptions(text, kind));
const round = (t: number) => Math.round(t * 1e8);
const notes = (s: Score) =>
  buildTimeline(s, { writtenOrder: true }).notes.map((n) => [n.part, n.pitch, round(n.t0), round(n.t1)]);
const length = (s: Score) => buildTimeline(s, { writtenOrder: true }).duration;
const chords = (s: Score, p: number) =>
  s.parts[p].measures[0].entries.filter((c): c is Chord => c instanceof Chord);
const errors = (txt: string, kind: SlashScoreKind) =>
  slashScoreDiagnostics(txt, sourceOptions(txt, kind)).filter((d) => d.severity === "error");
function wire(
  s: Score,
  kind: SlashScoreKind,
  division: SlashDurationDivision,
  noteDivision: SlashDurationDivision | null,
  custom = false,
) {
  const symbolDurations = custom ? { ".": division, ":": 64 as const } : { ".": division };
  const options = {
    ...defaultSlashScoreOptions(kind),
    ...modes,
    voiceCount: s.parts.length,
    beats: 4,
    beatType: 4,
    noteDivision,
    symbolDurations: symbolDurations as Record<string, SlashDurationDivision>,
    multiDurationSymbols: custom,
  };
  const body = scoreToSlashScore(
    s,
    kind,
    division,
    ".",
    { ...modes, durationNotation: options },
    s.parts.length,
  );
  return { body, text: embedSlashScoreOptionsFromScore(body, s, options), options };
}
const ratio = (n: number) => (n === 9 ? 8 : 4);
function group(n: number, low = false, extra = 0) {
  return (
    "{(" +
    n +
    "}" +
    Array.from(
      { length: n },
      (_, i) => String(1 + (i % 7)) + (low ? "," : "") + "_".repeat((n === 9 ? 3 : 2) + extra),
    ).join(" ") +
    ")"
  );
}
const fraction = (x: number) => approximateFraction(x).toString();
const records: Record<string, unknown>[] = [];
function passed(name: string, facts: Record<string, unknown> = {}) {
  records.push({ name, passed: true, ...facts });
}

for (const kind of ["keyboard", "number"] as const)
  for (const division of [16, 32, 64] as const)
    for (const intrinsic of [false, true]) {
      for (const compression of [0, 2]) {
        const after = compression ? " 3._ 1 2 3 |]" : " 1 2 3 |]";
        const base = native(group(9, false, compression) + after, group(7, true, compression) + after);
        const { body, text } = wire(base, kind, division, intrinsic ? division : null);
        assert.doesNotMatch(body, /\[@\d+:\d+|^: *=| = (?:128|256)分音符/m);
        assert.deepEqual(errors(body, kind), []);
        assert.deepEqual(errors(text, kind), []);
        const pure = read(body, kind).score;
        const editable = read(text, kind).score;
        assert.equal(length(pure), 4);
        assert.deepEqual(notes(editable), notes(base));
        const intervals: unknown[] = [];
        const span = 1 / 2 ** compression;
        const shared: Array<[number, number]> = [];
        for (const [part, n] of [
          [0, 9],
          [1, 7],
        ]) {
          const printed = chords(pure, part).filter((c) => c.position.toFloat() < span - 1e-8 && !c.rest);
          assert.equal(printed.length, n);
          const model = chords(editable, part).filter((c) => c.notes[0].tuplet);
          const exact: unknown[] = [],
            approximate: unknown[] = [];
          for (let i = 0; i < n; i++) {
            const expected = new Fraction(i, n * 2 ** compression);
            assert.equal(model[i].position.toString(), expected.toString());
            assert.equal(model[i].duration?.toString(), new Fraction(1, n * 2 ** compression).toString());
            assert.equal(model[i].notes[0].tuplet?.ratioDenominator, ratio(n));
            const displayed = printed[i].position.toFloat();
            assert.ok(Math.abs(displayed - expected.toFloat()) <= 2 / division + 1e-8);
            shared.push([expected.toFloat(), displayed]);
            exact.push([expected.toString(), expected.plus(model[i].duration!).toString()]);
            approximate.push([
              printed[i].position.toString(),
              printed[i].position.plus(printed[i].duration!).toString(),
            ]);
          }
          intervals.push({ part, n, exact, readBack: approximate });
        }
        shared.sort((a, b) => a[0] - b[0]);
        for (let i = 1; i < shared.length; i++) {
          if (shared[i][0] > shared[i - 1][0] + 1e-8) assert.ok(shared[i][1] > shared[i - 1][1] + 1e-8);
          else assert.equal(shared[i][1], shared[i - 1][1]);
        }
        const row = slashScoreSourceRows(body, kind)[0].text;
        passed("7 against 9, independent clocks and ordered shared columns", {
          kind,
          division,
          intrinsic,
          span: fraction(span),
          row,
          intervals,
        });
      }
    }
for (const kind of ["keyboard", "number"] as const) {
  const base = native(group(5) + " 1 2 3 |]");
  const { body, text } = wire(base, kind, 32, null);
  const pure = read(body, kind).score;
  const printed = chords(pure, 0).slice(0, 5);
  const cells = printed.map((c) => c.duration!.timesInt(8).toInt());
  assert.deepEqual(cells, [2, 1, 2, 1, 2]);
  assert.equal(chords(read(text, kind).score, 0)[4].duration?.toString(), "1/5");
  passed("one beat in eight dot cells", { kind, cells, body: slashScoreSourceRows(body, kind)[0].text });

  const two = native("{(5}1__ 0__ 3__ 0__ 5__) 1 2 3 |]", "1,_ 2,_ 3,_ 4,_ 5,_ 6,_ 7,_ 1,_ |]");
  const saved = wire(two, kind, 32, null);
  const row = slashScoreSourceRows(saved.text, kind)[0];
  const refTone = kind === "keyboard" ? "S" : "2";
  const upper = SLASH_VOICE_SEPARATOR;
  // Edit a visible zero with no intervening parse/save. Keep its slot at
  // exactly 1/5 even though the reading edition places it on another grid.
  const zero = row.text.indexOf(upper + "0");
  assert.ok(zero >= 0);
  const pos = row.from + zero + upper.length;
  const edited = saved.text.slice(0, pos) + refTone + saved.text.slice(pos + 1);
  const changed = read(edited, kind).score;
  const second = chords(changed, 0).find((c) => c.position.toString() === "1/5")!;
  assert.equal(second.notes[0].pitch, 62);
  assert.equal(second.notes[0].tuplet?.ratioNumerator, 5);
  assert.deepEqual(
    notes(changed).filter((a) => a[0] === 1),
    notes(two).filter((a) => a[0] === 1),
  );
  assert.deepEqual(
    notes(changed).filter((a) => a[0] === 0),
    notes(two)
      .filter((a) => a[0] === 0)
      .concat([[0, 62, round(0.2), round(0.4)]])
      .sort((a, b) => a[2] - b[2]),
  );
  const source = read(edited, kind).sources.find((s) => s.from === pos)!;
  assert.equal(source.pitch, 62);
  assert.equal(source.voiceIndex, 1);
  const changedBack = edited.slice(0, pos) + "0" + edited.slice(pos + 1);
  assert.deepEqual(notes(read(changedBack, kind).score), notes(two));
  passed("direct visible rest/pitch edit reads the new pitch and preserves its exact slot", { kind });
  // A genuinely new attack inserted inside an existing group changes its
  // topology. Its voice reads the edited rhythm. Other printed voices still
  // have independent bindings wherever their displayed boundaries agree.
  const packed = wire(native(group(5) + " 1 2 3 |]"), kind, 32, null);
  const raw = slashScoreSourceRows(packed.text, kind)[0];
  const firstDouble = raw.text.indexOf("..");
  assert.ok(firstDouble >= 0);
  const insert = raw.from + firstDouble + 1;
  const plus = packed.text.slice(0, insert) + refTone + packed.text.slice(insert);
  const after = read(plus, kind).score,
    asPlain = read(stripSlashScoreOptions(plus), kind).score;
  assert.deepEqual(notes(after), notes(asPlain));
  assert.deepEqual(errors(plus, kind), []);
  assert.ok(notes(after).some((n) => n[1] === 62 && n[2] === round(1 / 8)));
  // Even explicitly trying to bind the old Score to an edited body cannot
  // reapply its obsolete timing topology on a subsequent save.
  const stale = embedSlashScoreOptionsFromScore(plus, base, packed.options);
  assert.deepEqual(notes(read(stale, kind).score), notes(asPlain));
  passed("inserted attack and stale-score re-embed read the actual source", { kind });

  for (const shared of [true, false]) {
    const n = kind === "keyboard" ? "A" : "1";
    const invalid =
      (kind === "keyboard" ? "键盘谱" : "数字谱") +
      "\n4/4拍：\n. = 16分音符\n" +
      (shared ? sharedGridDirective + "\n" : "") +
      `${n}..../${n}..../${n}..../${n}...../\n`;
    const diagnostics = errors(invalid, kind);
    assert.ok(
      diagnostics.some(
        (d) =>
          d.message.includes("1.25") &&
          d.beatLocations.some((b) => b.measureIndex === 0 && b.beatIndex === 3),
      ),
    );
    assert.ok(read(invalid, kind).summary.diagnostics.some((d) => d.message.includes("1.25")));
    passed("handwritten fourth beat 1.25 remains an error", {
      kind,
      shared,
      diagnostics: diagnostics.map((d) => d.message),
    });
  }
  // A fractional pickup is shorter than its single closing slash. The
  // normal downbeat follows at 1/2, including in the metadata-free edition.
  const pickup = native("1_ | " + group(5) + " 1 2 3 |]", "6,_ | 1,--- |]");
  const pickupText = wire(pickup, kind, 32, null);
  for (const edition of [pickupText.body, pickupText.text]) {
    const result = read(edition, kind);
    assert.deepEqual(
      result.summary.diagnostics.filter((d) => d.severity === "error"),
      [],
    );
    assert.equal(result.score.parts[0].measures[1].position.toString(), "1/2");
    assert.equal(length(result.score), 4.5);
  }
  passed("half-quarter pickup before a full measure", { kind });
  const compact = wire(two, kind, 32, null);
  const missingModes = { ...compact.options, barMode: undefined, angleMode: undefined, parenMode: undefined };
  const onlyRow = slashScoreSourceRows(compact.body, kind)[0].text;
  const oneLine = syncSlashSharedGrid(onlyRow, compact.body);
  assert.equal(oneLine, sharedGridDirective + "\n" + onlyRow);
  const headless = embedSlashScoreOptionsFromScore(oneLine, two, missingModes);
  const recovered = read(headless, kind).score;
  assert.equal(chords(recovered, 0)[0].notes[0].tuplet?.ratioNumerator, 5);
  assert.deepEqual(notes(recovered), notes(two));
  passed("one score row, without a header, newline or optional delimiter settings", { kind });

  for (const ornament of ["upper-mordent", "lower-mordent"] as const) {
    const decorated = native("1 2 3 4 |]", group(5, true) + " 1, 2, 3, |]");
    chords(decorated, 0)[0].ornaments.push({ kind: ornament });
    const { body, text } = wire(decorated, kind, 32, null);
    const neighbour =
      kind === "keyboard"
        ? ornament === "upper-mordent"
          ? "S"
          : "M"
        : ornament === "upper-mordent"
          ? "2"
          : "-7";
    const main = kind === "keyboard" ? "A" : "1";
    assert.ok(
      slashScoreSourceRows(body, kind)[0]
        .text.replaceAll(SLASH_VOICE_SEPARATOR, "")
        .includes("[" + main + neighbour + main + "]"),
    );
    for (const edition of [body, text]) {
      const parsed = read(edition, kind);
      assert.deepEqual(
        parsed.summary.diagnostics.filter((d) => d.severity === "error"),
        [],
      );
      assert.deepEqual(
        notes(parsed.score).filter((n) => n[0] === 0),
        notes(decorated).filter((n) => n[0] === 0),
      );
      assert.equal(
        parsed.sources.filter((s) => s.voiceIndex === 1).length,
        4,
        "helper letters cannot steal the next selection",
      );
    }
    passed("parallel ordinary mordent is printed, heard and mapped to its first source", { kind, ornament });
  }
  for (const omitted of [0.5, 1.5]) {
    const pitches = kind === "keyboard" ? ["A", "S", "D", "F"] : ["1", "2", "3", "4"];
    const rest = (omitted > 1 ? pitches.slice(1, 3) : pitches.slice(1)).map((s) => s + "...").join("/");
    const source =
      "// 开头留白 " +
      omitted +
      " 拍，随后从首音开始。\n" +
      (kind === "keyboard" ? "键盘谱" : "数字谱") +
      "\n4/4拍：\n. = 16分音符\n音符自身时值 = 16分音符\n" +
      sharedGridDirective +
      "\n" +
      pitches[0] +
      "./" +
      rest +
      "/\n" +
      pitches.map((s) => s + "...").join("/") +
      "/\n";
    const parsed = read(source, kind);
    assert.deepEqual(
      parsed.summary.diagnostics.filter((d) => d.severity === "error"),
      [],
    );
    assert.equal(notes(parsed.score)[0][2], round(0.5));
    assert.equal(length(parsed.score) + Math.floor(omitted), 8);
    const mismatch = source.replace("留白 " + omitted + " 拍", "留白 " + (omitted - 0.25) + " 拍");
    assert.equal(
      notes(read(mismatch, kind).score)[0][2],
      0,
      "a conflicting declaration cannot introduce padding",
    );
    if (omitted < 1)
      assert.ok(errors(mismatch, kind).some((d) => d.beatLocations.some((b) => b.beatIndex === 0)));
    passed("QQ intrinsic opening uses only the declared fractional beat", { kind, omitted });
  }
  const modulation = native("1_ 2_ " + group(5) + " 3 4 | 1 2 3 4 |]", "1,_ 2,_ 3, 4, 5, | 6, 7, 1 2 |]");
  assert.ok(applyKeyChangeKeepingDegrees(modulation, 0, 0, new Fraction(1, 2), 2));
  const modulated = wire(modulation, kind, 32, null);
  const notation = (s: Score) =>
    s.parts.map((p) =>
      p.measures.map((m) =>
        m.entries.flatMap((e) =>
          e instanceof Chord
            ? e.notes.filter((n) => !n.rest).map((n) => [n.pitch, n.number, n.jpOctave])
            : [],
        ),
      ),
    );
  for (const edition of [modulated.body, modulated.text]) {
    const parsed = read(edition, kind);
    assert.deepEqual(
      parsed.summary.diagnostics.filter((d) => d.severity === "error"),
      [],
    );
    assert.deepEqual(
      notation(parsed.score),
      notation(modulation),
      "degrees, octaves and sounded pitches follow one key change",
    );
    assert.deepEqual(
      parsed.score.keyMarks.map((k) => [k.measure, k.offset.toString(), k.fifths]),
      [[0, "1/2", 2]],
    );
    assert.deepEqual(
      parsed.score.parts[0].measures.map((m) => m.key.fifths),
      [0, 2],
    );
    const values = notation(parsed.score)[0];
    assert.deepEqual(values[0].slice(0, 3), [
      [60, "1", 0],
      [64, "2", 0],
      [62, "1", 0],
    ]);
    assert.deepEqual(values[1][0], [62, "1", 0]);
    if (edition === modulated.text) assert.deepEqual(notes(parsed.score), notes(modulation));
  }
  passed("C to D at half a beat, active through the next bar, no second transposition", { kind });
  const custom = wire(native(group(7) + " 1 2 3 |]", group(9, true) + " 1, 2, 3, |]"), kind, 16, 16, true);
  assert.match(custom.body, /^: = 64分音符$/m);
  assert.deepEqual(errors(custom.text, kind), []);
  assert.deepEqual(errors(custom.body, kind), []);
  assert.deepEqual(
    notes(read(custom.text, kind).score),
    notes(native(group(7) + " 1 2 3 |]", group(9, true) + " 1, 2, 3, |]")),
  );
  passed("user-declared colon with intrinsic notes", { kind });
}
const output = process.env.SLASH_GRID_OUTPUT ?? "artifacts/slash-shared-grid";
mkdirSync(output, { recursive: true });
writeFileSync(
  join(output, "evidence.json"),
  JSON.stringify({ passed: records.length, failed: 0, skipped: 0, records }, null, 2),
);
console.log(`Shared readable grid: ${records.length} cases, 0 failed, 0 skipped.`);
