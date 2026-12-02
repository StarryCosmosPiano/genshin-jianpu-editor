import assert from "node:assert/strict";
import { DOMParser as XmlDomParser } from "@xmldom/xmldom";
import { Fraction } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { parseMidi } from "./src/midi/parser";
import { createInputTuplet, removeInputTriplet, inputTripletCursorDelta, moveInputTieChainByNotationDomain } from "./src/score/input-edit";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { scoreToMidi, timelineToMidi } from "./src/score/midi";
import { loadMusicXml } from "./src/score/musicxml";
import { scoreToMusicXml } from "./src/score/musicxml-export";
import { editSameOnsetNoteTimings, resizeNoteAcrossTuplets } from "./src/score/note-timing";
import { Chord, INPUT_TUPLET_COUNTS, standardTupletDenominator, type Score } from "./src/score/score";
import { buildTimeline, buildSelectionTimeline } from "./src/score/timeline";

(globalThis as { DOMParser?: unknown }).DOMParser = XmlDomParser;
const xmlPrototype = Object.getPrototypeOf(new XmlDomParser().parseFromString("<r/>", "application/xml").documentElement);
if (!("children" in xmlPrototype)) Object.defineProperty(xmlPrototype, "children", {
  get(this: { childNodes: ArrayLike<{ nodeType: number }> }) {
    return Array.from(this.childNodes).filter(node => node.nodeType === 1);
  },
});

const F = (n: number, d = 1) => new Fraction(n, d);
const native = (text: string) => fromJpw(JpwFile.fromString(text)!);
const piano = (right: string, left: string, time = "4/4") =>
  native(`.Title\nInstrument = {钢琴}\nKeyAndMeters = {1=C,${time}}\n.Voice.RH\n${right}\n.Voice.LH\n${left}\n.Words\n`);
const group = (count: number, members: string[]) =>
  `{(${count}}${members.map(pitch => pitch + "_".repeat(Math.log2(standardTupletDenominator(count)))).join(" ")})`;
const chords = (score: Score, part = 0) =>
  score.parts[part].measures.flatMap(m => m.entries.filter((e): e is Chord => e instanceof Chord));
const close = (actual: number, expected: number, label: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-8, `${label}: ${actual} vs ${expected}`);
type Event = [number, number, number, number];
const sort = (events: Event[]) => events.sort((a,b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2] || a[3]-b[3]);
const played = (score: Score): Event[] => sort(buildTimeline(score, {writtenOrder: true}).notes.map(n => [n.part,n.pitch,n.t0,n.t1]));
let checks = 0;
function sameEvents(actual: Event[], expected: Event[], label: string) {
  assert.equal(actual.length, expected.length, label + " note count");
  for (const [index, n] of expected.entries()) for (let k=0;k<4;k++) close(actual[index][k],n[k],label+` event ${index}/${k}`);
  checks++;
}
function assertSaved(score: Score, expected: Event[], total: number, label: string) {
  const saved = native(scoreToJpwabc(score));
  for (const [s, name] of [[score,"live"],[saved,"JPW"],[native(scoreToJpwabc(saved)),"JPW twice"]] as const) {
    sameEvents(played(s),expected,label+" "+name); close(buildTimeline(s).duration,total,label+" "+name+" end");
  }
  const midi = parseMidi(scoreToMidi(score));
  sameEvents(sort(midi.notes.map(n => [n.track-1,n.pitch,n.startTick/midi.ppq,n.endTick/midi.ppq])), expected, label+" MIDI");
  close(midi.endTick/midi.ppq,total,label+" MIDI end");
  const musicXml = scoreToMusicXml(score);
  const restoredXml = loadMusicXml(musicXml);
  sameEvents(played(restoredXml),expected,label+" MusicXML");
  close(buildTimeline(restoredXml).duration,total,label+" MusicXML end");
  return {restoredXml,midi,musicXml};
}
for (const count of INPUT_TUPLET_COUNTS) {
  const source = piano("1 0 0 0 |]","1,--- |]");
  const cursor = {partIndex:0,measureIndex:0,offset:F(0)};
  const built = createInputTuplet(source,cursor,F(1),count);
  assert.equal(built.chords.length,count);
  const tuple = built.chords[0].notes[0].tuplet!;
  const normal = count === 3 ? 2 : count === 9 ? 8 : 4;
  assert.equal(tuple.ratioNumerator,count); assert.equal(tuple.ratioDenominator,normal);
  assert(tuple.actualStart!.equals(0) && tuple.actualEnd!.equals(1) && tuple.writtenUnit!.equals(F(1, normal)));
  for (const [i,ch] of built.chords.entries()) {
    assert(ch.position.equals(F(i,count)) && ch.duration!.equals(F(1,count)) && ch.notes[0].tuplet === tuple);
    assert.equal(ch.notes[0].tupletBegin,i===0); assert.equal(ch.notes[0].tupletEnd,i===count-1);
    assert(inputTripletCursorDelta(source,{...cursor,offset:ch.position},1)!.equals(F(1,count)));
  }
  let nativeGroup = source;
  for (let save=0;save<2;save++) {
    nativeGroup=native(scoreToJpwabc(nativeGroup));
    const g=chords(nativeGroup)[0].notes[0].tuplet!;
    assert.equal(g.scope,"voice"); assert.equal(g.partIndex,0); assert.equal(g.voiceIndex,tuple.voiceIndex);
    assert.equal(g.ratioNumerator,count); assert.equal(g.ratioDenominator,normal);
    assert(g.actualStart!.equals(0) && g.actualEnd!.equals(1) && g.writtenUnit!.equals(F(1,normal))
      && g.binaryRestoreUnit!.equals(F(1)));
  }
  const original: Event[] = [[0,60,0,1/count],[1,48,0,4]];
  const {restoredXml,musicXml} = assertSaved(source,original,4,`creation ${count}`);
  assert(musicXml.includes(`<actual-notes>${count}</actual-notes><normal-notes>${normal}</normal-notes>`));
  const xmlTuple = chords(restoredXml)[0].notes[0].tuplet!;
  assert.equal(xmlTuple.memberChords().length,count); assert.equal(xmlTuple.ratioNumerator,count);
  assert.equal(xmlTuple.ratioDenominator,normal);
  assert.equal(moveInputTieChainByNotationDomain(source,0,tuple.first,F(1,normal),1).changed,true);
  assertSaved(source,[[0,60,1/count,2/count],[1,48,0,4]],4,`move ${count}`);

  // Two equal-pitch occurrences in one chord. Extend only the second C across
  // the barline into a bracket with repeated D attacks. G and the first C end
  // at the barline. Reversal preserves each re-attack and both group edges.
  const nBody = group(count,Array(count).fill("2"));
  const across = piano(`0 0 0 [115] | ${nBody} 0 0 0 |]`,"6,--- | 4,--- |]");
  const selected = chords(across).find(ch => ch.position.equals(3))!.notes.filter(n => n.pitch===60)[1];
  const expected = played(across);
  for (let i=1;i<=2;i++) {
    const result = resizeNoteAcrossTuplets(across,0,selected,F(1,4));
    assert.equal(result?.changed,1,`extend into ${count}`);
    const after: Event[] = expected.map(n => [...n]);
    after.findLast(n => n[0]===0 && n[1]===60)![3] = 4+i/count;
    assertSaved(across,sort(after),8,`partial duplicate enters ${count} (${i} cells)`);
    assert.equal(chords(across)[4].notes.find(n=>n.pitch===60)!.tiePrev,selected);
  }
  for (let i=2;i>0;i--) assert.equal(resizeNoteAcrossTuplets(across,0,selected,F(-1,4))?.changed,1);
  assertSaved(across,expected,8,`shrink back from ${count}`);

  const next = count===7 ? 9 : 7;
  const notes = Array(count).fill("2"); notes[count-1]="[135]";
  const adjacent = piano(`${group(count,notes)} ${group(next,Array(next).fill("6"))} 4 0 |]`,"2,--- |]");
  const member = chords(adjacent)[count-1].notes.find(n => n.pitch===64)!;
  const before = played(adjacent); const extended: Event[] = before.map(n=>[...n]);
  extended.find(n=>n[0]===0 && n[1]===64)![3]=1+1/next;
  assert.equal(editSameOnsetNoteTimings(adjacent,[{partIndex:0,note:member,grace:false}],"resize",F(1,4)).changed,1);
  const {restoredXml: x} = assertSaved(adjacent,sort(extended),4,`${count} into adjacent ${next}`);
  const xs = [...new Set(chords(x).flatMap(ch=>ch.notes[0].tuplet?[ch.notes[0].tuplet]:[]))];
  assert.deepEqual(xs.map(g=>[g.ratioNumerator,g.actualStart?.toString(),g.actualEnd?.toString()]),[[count,"0","1"],[next,"1","2"]]);
}

// A same-pitch re-attack at the bracket edge is a distinct event. The
// attempted resize leaves both attacks and the other chord tones untouched.
{
  const score=piano("0 0 0 [135] | "+group(7,Array(7).fill("3"))+" 0 0 0 |]","2,--- | 4,--- |]");
  const selected=chords(score)[3].notes.find(n=>n.pitch===64)!;
  const events=played(score); const before=scoreToJpwabc(score);
  assert.equal(resizeNoteAcrossTuplets(score,0,selected,F(1,4))?.changed,0);
  assert.equal(scoreToJpwabc(score),before); assertSaved(score,events,8,"protect matching re-attacks at barline");
}
// Successive five-through-nine-cell sustains keep the exact written pieces.
for (const count of [5,6,7,9]) {
  const score=piano(group(count,["1",...Array(count-1).fill("0")])+" 0 0 0 |]","1,--- |]");
  const note=chords(score)[0].notes[0];
  for (let cell=1;cell<count;cell++) {
    assert.equal(resizeNoteAcrossTuplets(score,0,note,F(1,16))?.changed,1);
    assertSaved(score,[[0,60,0,(cell+1)/count],[1,48,0,4]],4,`held ${cell+1} of ${count} members`);
  }
}
// Removing a group must leave an adjacent all-rest group and its window
// intact. The following pitched attack starts at its original fraction.
{
  const score=piano(group(5,Array(5).fill("2"))+" "+group(7,Array(7).fill("0"))+" 6 0 |]","1,--- |]");
  const [five,seven]=[...new Set(chords(score).flatMap(ch=>ch.notes[0].tuplet?[ch.notes[0].tuplet]:[]))];
  assert(removeInputTriplet(score,five).changed);
  assert.equal(seven.memberChords().length,7); assert(seven.actualStart!.equals(1) && seven.actualEnd!.equals(2));
  assert(played(score).some(n=>n[0]===0 && n[1]===69 && n[2]===2));
}
// Include the performed grace offset 11/350 of a quarter in the MIDI grid.
// The matching ninth requires a legal precision independent of the old 960.
{
  const right=group(7,["1","2","{2'}3","4","5","6","7"])+" "+group(9,Array(9).fill("1"))+" 0 0 |]";
  const score=piano(right,"1,--- |]");
  const notes=played(score);
  const grace=notes.find(n=>n[1]===74)!; close(grace[2],2/7-11/350,"grace attack"); close(grace[3],2/7,"grace release");
  const {midi}=assertSaved(score,notes,4,"seventh grace and ninth");
  assert.equal(midi.ppq,3150);
}

// Native selection playback has its own end, even though its tempo map
// retains the full score's absolute positions.
{
  const score=piano("1 2 3 4 |]","1,--- |]");
  const selection=buildSelectionTimeline(score,new Set([chords(score)[0].notes[0]]));
  const midi=parseMidi(timelineToMidi(score,selection));
  assert.equal(midi.endTick,midi.ppq);
}

// A single group itself spans two bars. The low C sustains from 3.5 to
// 4+1/6, matching the historical bars 95–96. The bracket still has two members.
{
  const right="6__ 6__ 3'__ 3__ 2'__ 3__ 3'__ 3__ 6'__ 6__ 3'__ 3__ 2'__ 3__ 3'__ 3__ |"
    + "{(3}[61']_ [61']_ [61']_) {(3}[61']_ [61']_ [61']_) {(3}[72']_ [72']_ [72']_) {(3}[72']_ [72']_ [72']_) |]";
  const left="6,_ 1,_ [3,5,]_ 1,_ 1,__ 4,__ 1_ [5,1]_ ({(3}1,._ |1,__)) "
    + "{(3}[6,13]_ [6,13]_ [6,13]_) {(3}[6,13]_ [6,13]_ [6,13]_) {(3}[5,13]_ [5,13]_ [5,13]_) {(3}[5,13]_ [5,13]_ [5,13]__) |]";
  const score=piano(right,left);
  const events=played(score); assert.equal(events.length,87);
  close(events.find(n=>n[0]===1 && n[1]===48 && n[2]===3.5)![3],25/6,"historical left low C");
  const g=chords(score,1).find(ch=>ch.notes[0].tuplet)!.notes[0].tuplet!;
  assert.deepEqual(g.memberChords().map(ch=>ch.measure.index),[0,1]);
  assert(g.actualStart!.equals(F(7,2)) && g.actualEnd!.equals(F(25,6)));
  assertSaved(score,events,8,"historical bars 95–96");
}
{
  const score=piano("3'- 6'__ (7'__ {(3}7'__)) {(3}6'__ 7'__) |]","5__ 3__ 2__ 3__ 6__ 7__ (2'_ 2') |]","3/4");
  const events=played(score); assert.equal(events.length,12);
  const b=events.filter(n=>n[0]===0 && n[1]===83); assert.equal(b.length,2);
  close(b[0][2],9/4,"bar 70 B5 attack"); close(b[0][3],8/3,"bar 70 held B5");
  close(b[1][2],17/6,"bar 70 B5 re-attack");
  assertSaved(score,events,3,"historical bar 70");
}
{
  // Finest toolbar unit split nine ways is shorter than the old minimum
  // sounding duration. Its score, default MIDI and actual releases agree.
  const score=piano("1____ 0____ 0_ 0_. 0_ 0 0 |]","1,--- |]");
  const built=createInputTuplet(score,{partIndex:0,measureIndex:0,offset:F(0)},F(1,16),9);
  assert(built.chords[0].duration!.equals(F(1,144)));
  const events=played(score); close(events[0][3],1/144,"tiny nonuplet release");
  assertSaved(score,events,4,"smallest toolbar note divided nine ways");
}
{
  // Exact final rest from imported TXT whose stored glyph still says 'half'.
  const score=piano("4,_ 1,__ 0__ 6,__ 0._ |]","0- |]"); const end=chords(score).at(-1)!;
  end.beats=2; end.beams=0; end.dot=0;
  const saved=native(scoreToJpwabc(score));
  assert(saved.parts[0].measures[0].duration.equals(2));
  sameEvents(played(saved),played(score),"short final rest without added silence");
}
console.log(`tuplet-core-check: OK, ${checks} full event comparisons plus exact model, cursor, XML ratios, MIDI and bar clocks`);
