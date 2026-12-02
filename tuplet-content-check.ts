/** Written intervals and note contents are calculated from the chosen score
 * and an independent rational grid. Every edit is applied to the last
 * reopened model; paired serialization/parse errors cannot redefine it. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Fraction as F } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { Chord, Note, type Score, type Tuplet } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";
import { completeInputMeasure, createInputTuplet, inputNoteAtCursor, inputRestAtCursor, resizeInputTupletMember } from "./src/score/input-edit";
import { inputTargetFromNote, applyInputTargetsDegree } from "./src/editor/multi-input";
import { analyzeSlashScore, defaultSlashScoreOptions, embedSlashScoreOptionsFromScore, parseSlashScore, scoreToSlashScore, stripSlashScoreOptions } from "./src/slashscore";

type Format = "jpw" | "keyboard" | "number";
type Count = 3 | 5 | 6 | 7 | 9;
const f = (n:number, d=1) => new F(n,d);
const native = (source:string) => fromJpw(JpwFile.fromString(source)!)!;
const source = (upper:string, lower:string, meter="4/4") => native(
  `.Title\nTitle={内容与拍长}\nInstrument={钢琴}\nKeyAndMeters={1=C,${meter}}\n.Voice.RH\n${upper}\n.Voice.LH\n${lower}\n.Words\n`);
const modes = { braceMode:"arpeggio",bracketMode:"triplet",angleMode:"grace",parenMode:"chord" } as const;
const output = process.env.TUPLET_CONTENT_OUTPUT ?? "artifacts/tuplet-content";
mkdirSync(output,{recursive:true});
const results:Array<{case:string; format:Format; passed:boolean; stages:string[]; failure?:string}> = [];
const fraction = (x:F | undefined | null) => x?.toString() ?? null;
const cols = (score:Score, part:number, bar:number) =>
  score.parts[part].measures[bar].entries.filter((e):e is Chord => e instanceof Chord);
const groups = (score:Score, part:number, bar:number) => [...new Set(cols(score,part,bar).flatMap(c=>c.notes.flatMap(n=>n.tuplet ? [n.tuplet] : [])))];
const timings = (score:Score, part:number) => buildTimeline(score,{writtenOrder:true}).notes.filter(n=>n.part===part)
  .map(n=>[n.pitch,Math.round(n.t0*1e8),Math.round(n.t1*1e8)]).sort((a,b)=>a[1]-b[1]||a[0]-b[0]||a[2]-b[2]);
const clocks = (score:Score) => score.parts.map(part=>part.measures.map(m=>[fraction(m.position),fraction(m.duration)]));
const spell = (chords:Chord[]) => chords.map(c=>({
  at:fraction(c.position),d:fraction(c.duration),rest:c.rest,beams:c.beams,beats:c.beats,dot:c.dot,
  notes:c.notes.map(n=>[n.rest,n.number,n.pitch,n.jpOctave,n.jpAlter,fraction(n.tiePrev?.absoluteTick),fraction(n.tieNext?.absoluteTick),
    n.tuplet?.ratioNumerator ?? null,n.tuplet?.ratioDenominator ?? null]),
  grace:c.graceNotes.map(n=>[n.number,n.jpOctave,n.pitch]),
}));
const hand = (s:Score,part:number) => s.parts[part].measures.map(m=>spell(cols(s,part,m.index)));
const cursor = (bar:number,at:F,part=1) => ({partIndex:part,measureIndex:bar,offset:at,division:4 as const,lane:"rest" as const,verticalIndex:0});
const degreePitch = (degree:number, octave:number) => 60+[0,2,4,5,7,9,11][degree-1]+12*octave;
const spec = (degree:number,octave=-1) => ({ pitch:degreePitch(degree,octave),number:String(degree),jpOctave:octave,
  step:["C","D","E","F","G","A","B"][degree-1],alter:0,octave:4+octave,jpAlter:" " });
function reopen(s:Score, fmt:Format):Score {
  if (fmt==="jpw") return native(scoreToJpwabc(s));
  const body=scoreToSlashScore(s,fmt,16,".",modes,2);
  const options={...defaultSlashScoreOptions(fmt,analyzeSlashScore(body)),...modes,voiceCount:2,symbolDurations:{".":16}};
  const saved=embedSlashScoreOptionsFromScore(body,s,options);
  function parse(t:string) {
    const result=parseSlashScore(t,defaultSlashScoreOptions(fmt,analyzeSlashScore(t)));
    assert.deepEqual(result.summary.diagnostics.filter(d=>d.severity==="error").map(d=>d.message),[],"legal bar budget");
    return result.score;
  }
  const readable=parse(stripSlashScoreOptions(saved));
  assert.deepEqual(clocks(readable)[0],clocks(s)[0],"bare text measure boundaries and clock");
  return parse(saved);
}
function requireGroup(s:Score, bar:number, start:F, count:Count, part=1):Tuplet {
  const found=groups(s,part,bar).filter(g=>g.ratioNumerator===count && g.actualStart?.equals(start));
  assert.equal(found.length,1,"one real group at the selected onset");
  return found[0];
}
function checkCells(group:Tuplet, start:F, unit:F, count:Count, values:number[], lengths=values.map(()=>1)) {
  const list=group.memberChords();
  assert.equal(list.length,values.length,"all and only editable cells");
  assert.equal(group.ratioDenominator, count===3?2:count===9?8:4);
  assert.equal(group.actualEnd?.toString(),start.plus(unit.timesInt(count)).toString());
  let pos = start;
  for (const [index,chord] of list.entries()) {
    assert.equal(chord.position.toString(),pos.toString(),`member ${index+1} start`);
    const duration=unit.timesInt(lengths[index]);
    assert.equal(chord.duration?.toString(),duration.toString(),`member ${index+1} duration`);
    assert.deepEqual(chord.notes.filter(n=>!n.rest).map(n=>Number(n.number)),values[index] ? [values[index]] : [],`member ${index+1} tones`);
    assert.equal(chord.rest,!values[index],`member ${index+1} rest`);
    assert.ok(chord.notes.every(n=>n.tuplet===group));
    pos=pos.plus(duration);
  }
  assert.equal(pos.toString(),group.actualEnd.toString(),"exact group endpoint");
}
function run(name:string,format:Format,body:(stages:string[])=>void) {
  const row = {case:name,format,passed:false,stages:[] as string[],failure:undefined as string|undefined};
  try { body(row.stages);row.passed=true; }
  catch (error) { row.failure=String(error instanceof Error ? error.stack : error); }
  results.push(row);
}

function content(format:Format,count:Count,stages:string[]) {
  let s=source("0. [13]_ [35]_ [35]_ 6'_ 0_ | 2 3 4 (1 | 1) 2 3 4 |]",
    "1,_ 6,- 4,_. 2,__ 5,_ | 2,--- | 1, 2, 3, 4, |]");
  const [left,right]=cols(s,0,0).filter(c=>c.notes.length===2 && c.notes.some(n=>n.number==="5"));
  const sustained=left.notes.find(n=>n.number==="3")!, continuation=right.notes.find(n=>n.number==="3")!;
  sustained.tieNext=continuation;sustained.tieStart=true;continuation.tiePrev=sustained;continuation.tieEnd=true;
  const repeat=left.notes.find(n=>n.number==="5")!, repeated=right.notes.find(n=>n.number==="5")!;
  repeat.tieNext=null;repeat.tieStart=false;repeated.tiePrev=null;repeated.tieEnd=false;
  const graceChord=cols(s,0,0).find(c=>c.notes.length===2)!;
  const grace=Object.assign(new Note(graceChord),spec(7));graceChord.graceNotes.push(grace);
  const upper=hand(s,0), upperEvents=timings(s,0), clock=clocks(s);
  const start=f(1,2), span=f(2), end=start.plus(span), unit=span.divInt(count);
  const outside=(model:Score)=>spell(cols(model,1,0).filter(c=>c.position.compareTo(start)<0 || c.position.compareTo(end)>=0));
  const beforeOutside=outside(s);
  const values=Array.from({length:count},(_,i)=>i===0?6:0);
  function check(label:string,lengths?:number[]) {
    stages.push(label);
    function verify(model:Score) {
      assert.deepEqual(hand(model,0),upper,"unselected hand notation, partial ties, octave and grace");
      assert.deepEqual(timings(model,0),upperEvents,"unselected hand attacks and releases");
      assert.deepEqual(outside(model),beforeOutside,"target hand notes before and after selected span");
      assert.deepEqual(clocks(model),clock,"all bar onsets and ends");
      const group=requireGroup(model,0,start,count);
      checkCells(group,start,unit,count,values,lengths);
      const attacks=timings(model,1).filter(([,t])=>t>=start.toFloat()*1e8 && t<end.toFloat()*1e8);
      let at=start;
      const expected=values.flatMap((degree,i)=>{
        const until=at.plus(unit.timesInt(lengths?.[i] ?? 1));
        const note=[degreePitch(degree,-1),Math.round(at.toFloat()*1e8),Math.round(until.toFloat()*1e8)];
        at=until;return degree?[note]:[];
      });
      assert.deepEqual(attacks,expected,"independent individual onsets/releases");
    }
    verify(s);s=reopen(s,format);verify(s);
  }
  function fill(i:number,degree:number) {
    const at=start.plus(unit.timesInt(i));
    const result=inputNoteAtCursor(s,cursor(0,at),spec(degree),f(4));
    assert.ok(result.changed && result.fixedTupletCell,"typed digit reuses this exact compressed cell");
    values[i]=degree;completeInputMeasure(s,cursor(0,at),true);
  }
  assert.ok(createInputTuplet(s,cursor(0,start),span,count).changed);check("create, first sounding; middle and end rest");
  const mid=Math.floor(count/2);
  fill(mid,3);check("middle first; last still silent");
  fill(count-1,4);check("last filled after middle");
  const midNote=requireGroup(s,0,start,count).memberChords()[mid].notes[0];
  const target=inputTargetFromNote(s,1,midNote,4);
  assert.equal(applyInputTargetsDegree(s,[target],5,()=>f(4)).changed,1);
  values[mid]=5;check("change pitch");
  const selected=requireGroup(s,0,start,count).memberChords()[mid].notes[0];
  assert.ok(inputRestAtCursor(s,cursor(0,selected.chord.position),f(4),selected).changed);
  values[mid]=0;check("delete returns exact middle rest");
  fill(mid,2);check("refill after delete");
  const first=requireGroup(s,0,start,count).first;
  assert.ok(resizeInputTupletMember(s,first,unit).changed);
  values.splice(1,1);check("extend first only into neighboring rest",[2,...values.slice(1).map(()=>1)]);
  assert.ok(resizeInputTupletMember(s,requireGroup(s,0,start,count).first,unit.timesInt(-1)).changed);
  values.splice(1,0,0);check("restore duration and vacant second cell");
  for (let i=0;i<values.length;i++) if (!values[i]) fill(i,i%7+1);
  check("fully filled");check("second consecutive reopen, fully filled");
}

function meter(format:Format, meter:string, upper:string, lower:string, bar:number, at:F, span:F,
  lengths:number[], count:Count, stages:string[]) {
  let s=source(upper,lower,meter);
  const upperBefore=hand(s,0), events=timings(s,0), before=clocks(s), wasPickup=s.parts[0].measures[0].pickup;
  assert.deepEqual(before[0].map(v=>Number(v[1])),lengths);
  assert.ok(createInputTuplet(s,cursor(bar,at),span,count).changed);
  const expected=[6,...Array(count-1).fill(0)];
  if (count===9 && at.equals(3)) {
    for (const [index,degree] of [[2,3],[3,4]]) {
      const offset=at.plus(span.timesInt(index).divInt(count));
      const fill=inputNoteAtCursor(s,cursor(bar,offset),spec(degree),f(4));
      assert.ok(fill.changed && fill.fixedTupletCell);
      expected[index]=degree;
    }
    assert.equal(requireGroup(s,bar,at,count).memberChords()[2].position.toString(),"29/9");
    assert.equal(requireGroup(s,bar,at,count).memberChords()[3].position.toString(),"10/3");
    stages.push("fourth beat only: third and fourth members at 29/9 and 10/3");
  }
  for (let round=0;round<=2;round++) {
    stages.push(round ? `reopen ${round}` : "model creation and explicit rests");
    const unit=span.divInt(count), group=requireGroup(s,bar,at,count);
    checkCells(group,at,unit,count,expected);
    completeInputMeasure(s,cursor(bar,at),true);
    assert.deepEqual(clocks(s),before,"preserve pickup, full bars and short final bar");
    assert.equal(s.parts[0].measures[0].pickup,wasPickup);
    assert.deepEqual(hand(s,0),upperBefore);
    assert.deepEqual(timings(s,0),events);
    if (round<2) s=reopen(s,format);
  }
}

function overlapping(format:Format,stages:string[]) {
  let s=source("3 4 1 2 | {(3}1_ 2_ 3_) 4 5 6 |]","6, 5, 4, 3, | 1,--- |]");
  const baselineUpper=hand(s,0)[1];
  assert.ok(createInputTuplet(s,cursor(0,f(0),0),f(1),7).changed);
  const first=groups(s,0,0)[0].memberChords()[3];
  assert.ok(inputNoteAtCursor(s,cursor(0,first.position,0),spec(2,0),f(1)).changed);
  const upper=hand(s,0),event=timings(s,0);
  assert.ok(createInputTuplet(s,cursor(0,f(0)),f(1),9).changed);
  assert.ok(createInputTuplet(s,cursor(0,f(1)),f(1),5).changed);
  for (let round=0;round<=2;round++) {
    stages.push(`7 against 9; adjacent 5; existing 3, round ${round}`);
    assert.deepEqual(hand(s,0),upper);assert.deepEqual(timings(s,0),event);
    assert.deepEqual(hand(s,0)[1],baselineUpper);assert.equal(groups(s,0,1)[0].ratioNumerator,3);
    checkCells(requireGroup(s,0,f(0),7,0),f(0),f(1,7),7,[3,0,0,2,0,0,0]);
    checkCells(requireGroup(s,0,f(0),9),f(0),f(1,9),9,[6,0,0,0,0,0,0,0,0]);
    checkCells(requireGroup(s,0,f(1),5),f(1),f(1,5),5,[5,0,0,0,0]);
    if (round<2) s=reopen(s,format);
  }
}

for (const format of ["jpw","keyboard","number"] as const) {
  for (const count of [5,6,7,9] as const) run(`${count} members, partial chord, grace, dotted neighbors, fill/edit/delete/resize`,
    format,stages=>content(format,count,stages));
  for (const n of [3,5,6,7,9] as const)
    run(`dotted quarter D=3/2, ${n} members`,format,stages=>meter(format,"4/4","1 2 3 4 | 1--- |]",
      "1,_ 6,. 2, 3, | 1,--- |]",0,f(1,2),f(3,2),[4,4],n,stages));
  run("3/4 end at barline",format,stages=>meter(format,"3/4","1 2 3 | 4 5 6 |]","1, 2, 6, | 1, 2, 3, |]",0,f(2),f(1),[3,3],7,stages));
  run("4/4 beat 4 only, next attack on barline",format,stages=>meter(format,"4/4","1 2 3 4 | 4--- |]","1, 2, 3, 6, | 1,--- |]",0,f(3),f(1),[4,4],9,stages));
  run("6/8 crossing compound beat",format,stages=>meter(format,"6/8","1. 2. | 3. 4. |]","1,_. 2,__ 6, 4, | 1,. 2,. |]",0,f(1),f(1),[3,3],5,stages));
  for (const [caseName,bar,at] of [["pickup",0,0],["short final",2,1]] as const)
    run(`4/4 ${caseName}; closed short measure`,format,stages=>meter(format,"4/4","1 | 2 3 4 5 | 4 5 |]",
      "6, | 1, 2, 3, 4, | 2, 6, |]",bar,f(at),f(1),[1,4,2],9,stages));
  run("simultaneous 7 against 9, consecutive 9 then 5, existing triplet",format,stages=>overlapping(format,stages));
}
for (const format of ["keyboard","number"] as const) {
  run("handwritten 4/4 fourth beat 1.25 quarters",format,stages=>{
    const names=format==="keyboard"?["A","S","D","F"]:["1","2","3","4"];
    const text=(format==="keyboard"?"键盘谱":"数字谱")+"\n4/4拍：\n. = 16分音符\n"
      +names.map((n,i)=>n+".".repeat(i===3?5:4)).join("/")+"/\n";
    const options=defaultSlashScoreOptions(format,analyzeSlashScore(text));
    const errors=parseSlashScore(text,options).summary.diagnostics.filter(d=>d.severity==="error");
    assert.equal(errors.length,1);
    assert.match(errors[0].message,/第 4 拍写了 1\.25 个四分音符/);
    assert.ok(errors[0].beatLocations.some(b=>b.measureIndex===0 && b.beatIndex===3));
    stages.push(errors[0].message);
  });
}
const failed=results.filter(r=>!r.passed);
writeFileSync(join(output,"report.json"),JSON.stringify({passed:results.length-failed.length,failed:failed.length,skipped:0,cases:results},null,2));
for (const row of failed) console.error(row.format,row.case,row.stages.at(-1),row.failure?.split("\n").slice(0,2).join(" "));
console.log(`Tuplet content, meters and persistence: ${results.length-failed.length}/${results.length}, ${failed.length} failed, 0 skipped`);
if (failed.length) process.exitCode=1;
