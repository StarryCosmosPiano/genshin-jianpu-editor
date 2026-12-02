import assert from "node:assert/strict";
import test from "node:test";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { BarlineEntry, BarStyle, Chord, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import { buildJpwSourceNotes } from "./src/editor/note-selection";

const doc = (body: string, meter = "4/4") => `.Title\nTitle = {首小节空}\nKeyAndMeters = {1=C,${meter}}\n.Voice\n${body}`;
function parse(source: string): Score {
  const file = JpwFile.fromString(source);
  assert.ok(file);
  const score = fromJpw(file);
  assert.ok(score);
  return score;
}
function roundTrip(source: string, check: (score: Score) => void) {
  let text = source;
  for (let pass = 0; pass <= 2; pass++) {
    const score = parse(text);
    check(score);
    text = scoreToJpwabc(score);
  }
}
const events = (score: Score) => buildTimeline(score, { writtenOrder: true }).notes.map(n => [n.part,n.t0,n.t1,n.pitch]);
const bars = (score: Score) => score.parts[0].measures.map(m => [String(m.position),String(m.duration)]);

test("deleting the first full note keeps a metered silent bar, the remaining source mapping and the next note", () => {
  const source = doc("| 1--- |]$(true,0,0,true)");
  const initial = parse(source);
  const sound = initial.parts[0].measures[1].entries.find((e): e is Chord => e instanceof Chord)!.notes[0];
  assert.ok(buildJpwSourceNotes(source,initial).some(target => target.note === sound && source.substring(target.from,target.to) === '1'));
  roundTrip(source, score => {
    assert.deepEqual(bars(score), [["0","4"],["4","4"]]);
    assert.deepEqual(events(score), [[0,4,8,60]]);
    assert.ok(score.parts[0].measures[0].entries.some(e => e instanceof BarlineEntry && e.position.equals(4)));
  });
});
test("adjacent ordinary closing bars stay separate from one double-barline token", () => {
  roundTrip(doc("1--- | | | 2--- |]"), score => {
    assert.deepEqual(bars(score), [["0","4"],["4","4"],["8","4"],["12","4"]]);
    assert.deepEqual(events(score), [[0,0,4,60],[0,12,16,62]]);
  });
  roundTrip(doc("1--- || 2--- |]"), score => {
    assert.deepEqual(bars(score), [["0","4"],["4","4"]]);
    assert.deepEqual(events(score), [[0,0,4,60],[0,4,8,62]]);
  });
});
test("an empty measure takes its own meter in each piano hand; lyrics remain attached to the later note", () => {
  const source = '.Title\nKeyAndMeters = {1=C,4/4}\n.Voice.RH\n1--- | 3/4 | 2-- |]\n.Voice.LH\n1,--- | 3/4 1,-- | 2,-- |]\n.Words\nW1@3,1:字';
  roundTrip(source, score => {
    assert.deepEqual(bars(score), [["0","4"],["4","3"],["7","3"]]);
    const notes = events(score).sort((a,b) => a[0]-b[0] || a[1]-b[1]);
    assert.deepEqual(notes, [[0,0,4,60],[0,7,10,62],[1,0,4,48],[1,4,7,48],[1,7,10,50]]);
    assert.equal(score.parts[0].measures[2].lrc(1), "字");
  });
});
test("a leading forward repeat opens the first sounding measure and persists with the backward repeat", () => {
  for (const schedule of ["", "\n.Repeat\n1-1V1\n1-1V2"]) roundTrip(doc("|: 1--- :|") + schedule, score => {
    assert.deepEqual(bars(score), [["0","4"]]);
    const m = score.parts[0].measures[0];
    assert.ok(m.repeatForward && m.repeatBackward);
    assert.deepEqual(events(score), [[0,0,4,60]]);
    assert.deepEqual(buildTimeline(score).notes.map(n=>[n.t0,n.t1]), [[0,4],[4,8]]);
  });
});
test("an empty bar before a forward repeat survives another save", () => {
  roundTrip(doc("| |: 1--- :|"), score => {
    assert.deepEqual(bars(score), [["0","4"],["4","4"]]);
    assert.ok(score.parts[0].measures[1].repeatForward);
    assert.deepEqual(events(score), [[0,4,8,60]]);
  });
});

test("regular, double, invisible and final closing barlines keep their styles across empty measures", () => {
  roundTrip(doc("1--- || [|] 2--- | |]"), score => {
    assert.deepEqual(score.parts[0].measures.map(m => m.barline),
      [BarStyle.LIGHT_LIGHT, BarStyle.NONE, BarStyle.REGULAR, BarStyle.LIGHT_HEAVY]);
    assert.deepEqual(events(score), [[0,0,4,60],[0,8,12,62]]);
  });
});

test("adjacent backward and forward repeats retain both boundaries and both performed ranges", () => {
  for (const boundary of [":|:", "::", ":| |:"]) roundTrip(doc(`|: 1--- ${boundary} 2--- :|`), score => {
    assert.deepEqual(score.parts[0].measures.map(m => [m.repeatForward, m.repeatBackward]), [[true,true],[true,true]]);
    assert.deepEqual(buildTimeline(score).notes.map(n => n.pitch), [60,60,62,62]);
  });
});
test("invalid voice syntax still yields a parse failure", () => {
  assert.equal(JpwFile.fromString(doc("| ] 1--- |]")),null);
});
