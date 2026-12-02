// Self-contained original-editor regression; no QQ paths, tools or fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import { Chord, MusicCommon, type Key, type Note, type Score } from "./src/score/score";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { buildTimeline } from "./src/score/timeline";
import { scoreToMusicXml, spellPitch } from "./src/score/musicxml-export";
import { midiToScore, parseMidi, type ParsedMidi } from "./src/midi/index";
import { scoreToMidi } from "./src/score/midi";

const api = { MusicCommon, JpwFile, fromJpw, scoreToJpwabc, buildTimeline, scoreToMusicXml, spellPitch, midiToScore, parseMidi, scoreToMidi };

// Written tonic/octave and the conventional circle of fifths are independent
// expectations; enharmonic keys deliberately share MIDI pitches, not letters.
const keys = [
  [-7, 'Cb', 'C', 59], [-6, 'Gb', 'G', 66], [-5, 'Db', 'D', 61], [-4, 'Ab', 'A', 56], [-3, 'Eb', 'E', 63],
  [-2, 'Bb', 'B', 58], [-1, 'F', 'F', 65], [0, 'C', 'C', 60], [1, 'G', 'G', 67], [2, 'D', 'D', 62],
  [3, 'A', 'A', 57], [4, 'E', 'E', 64], [5, 'B', 'B', 59], [6, 'F#', 'F', 66], [7, 'C#', 'C', 61],
] as const;
const letters = 'CDEFGAB';
const naturalPitches: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const major = [0, 2, 4, 5, 7, 9, 11];
const keyAlter = (step: string, fifths: number) => (fifths < 0 ? 'BEADGCF' : 'FCGDAEB').slice(0, Math.abs(fifths)).includes(step) ? Math.sign(fifths) : 0;
const text = (key: string, notes = "1 2 3 4 | 5 6 7 1' | 1,--- |]", extra = '') => `.Title\nTitle = 调号保真回归\nKeyAndMeters = {1=${key},4/4}\nTempo = {122}\n${extra}.Voice\n${notes}\n`;
const native = (source: string): Score => { const parsed = JpwFile.fromString(source); assert.ok(parsed); const result = fromJpw(parsed); assert.ok(result); return result; };
const notes = (score: Score): Note[] => score.parts.flatMap(part => part.measures.flatMap(measure => measure.entries.flatMap(entry => entry instanceof Chord ? entry.notes.filter(note => !note.rest) : [])));
const fingerprint = (score: Score) => api.buildTimeline(score).notes.map(note => [note.part, note.pitch, Math.round(note.t0 * 1e8), Math.round(note.t1 * 1e8)].join(':')).sort();
const spelling = (note: Note) => ({ pitch: note.pitch, step: note.step, alter: note.alter, octave: note.octave });

for (const [fifths, key, tonic, base] of keys) test(`${key}: all degrees retain pitch and written step/alter/octave through native save and reopen`, () => {
  const score = native(text(key)), found = notes(score);
  assert.equal(score.parts[0].measures[0].key.fifths, fifths);
  const expectedPitches = [...major.map(interval => base + interval), base + 12, base - 12];
  const degrees = [0, 1, 2, 3, 4, 5, 6, 0, 0];
  assert.deepEqual(found.map(n => n.pitch), expectedPitches);
  found.forEach((note, index) => {
    const step = letters[(letters.indexOf(tonic) + degrees[index]) % 7], alter = keyAlter(step, fifths);
    const octave = (expectedPitches[index] - naturalPitches[step] - alter) / 12 - 1;
    assert.deepEqual(spelling(note), { pitch: expectedPitches[index], step, alter, octave });
    assert.deepEqual(api.spellPitch(note, fifths), { step, alter, octave });
  });
  const saved = api.scoreToJpwabc(score), restored = native(saved);
  assert.deepEqual(fingerprint(restored), fingerprint(score));
  assert.deepEqual(notes(restored).map(spelling), found.map(spelling));
  const xml = api.scoreToMusicXml(restored);
  assert.match(xml, new RegExp(`<fifths>${fifths}</fifths>`));
  assert.match(xml, new RegExp(`<step>${tonic}</step>${keyAlter(tonic, fifths) ? `<alter>${keyAlter(tonic, fifths)}</alter>` : ''}<octave>${found[0].octave}</octave>`));
});

test('enharmonic keys have equal sounding tonic but preserve different diatonic spellings', () => {
  for (const [left, right, leftLetter, rightLetter] of [['Gb', 'F#', 'G', 'F'], ['Db', 'C#', 'D', 'C'], ['Cb', 'B', 'C', 'B']]) {
    const a = notes(native(text(left)))[0], b = notes(native(text(right)))[0];
    assert.equal(a.pitch, b.pitch);
    assert.equal(a.step, leftLetter); assert.equal(b.step, rightLetter);
    assert.notEqual(a.alter, b.alter);
  }
});

test('#5 / #b5 are relative alterations that persist in a measure and reset at the next bar in every key', () => {
  for (const [fifths, key, tonic, base] of keys) {
    const score = native(text(key, '#5 5 #b5 5 | b5 5 #b5 5 | 5--- |]'));
    const found = notes(score), fifthStep = letters[(letters.indexOf(tonic) + 4) % 7];
    assert.deepEqual(found.map(n => n.pitch), [8,8,7,7,6,6,7,7,7].map(interval => base + interval), key);
    assert.ok(found.every(n => n.step === fifthStep), key);
    assert.deepEqual(found.map(n => n.alter), [1,1,0,0,-1,-1,0,0,0].map(change => keyAlter(fifthStep, fifths) + change), key);
    const saved = api.scoreToJpwabc(score);
    assert.match(saved, /#b5/);
    assert.deepEqual(fingerprint(native(saved)), fingerprint(score), key);
  }
});

test('extreme signatures retain double alterations and key-relative naturals without changing octave', () => {
  const sharp = notes(native(text('C#', '#7 #b7 b7 #b7 |]')));
  assert.deepEqual(sharp.map(spelling), [
    { pitch: 73, step: 'B', alter: 2, octave: 4 }, { pitch: 72, step: 'B', alter: 1, octave: 4 },
    { pitch: 71, step: 'B', alter: 0, octave: 4 }, { pitch: 72, step: 'B', alter: 1, octave: 4 },
  ]);
  const flat = notes(native(text('Gb', 'b4 #b4 #4 #b4 |]')));
  assert.deepEqual(flat.map(spelling), [
    { pitch: 70, step: 'C', alter: -2, octave: 5 }, { pitch: 71, step: 'C', alter: -1, octave: 5 },
    { pitch: 72, step: 'C', alter: 0, octave: 5 }, { pitch: 71, step: 'C', alter: -1, octave: 5 },
  ]);
});

test('key changes use each measure signature and preserve explicit cancellation on native reopen', () => {
  const score = native(text('Gb', '1 #5 #b5 0 | 1 #5 #b5 0 | 1 #5 #b5 0 | 1 #5 #b5 0 |]', 'KeyChanges = {2=F#;3=Db;4=C#}\n'));
  assert.deepEqual(score.parts[0].measures.map(m => m.key.fifths), [-6, 6, -5, 7]);
  assert.deepEqual(notes(score).map(n => n.step), ['G','D','D', 'F','C','C', 'D','A','A', 'C','G','G']);
  assert.deepEqual(fingerprint(native(api.scoreToJpwabc(score))), fingerprint(score));
});

test('MIDI import into every supported key preserves native round-trip pitch and staff letter', () => {
  for (const [fifths, key, tonic, base] of keys) {
    const parsed: ParsedMidi = { format: 1, ppq: 480, trackCount: 2, title: key, tracks: [{index:0,name:'meta',noteCount:0},{index:1,name:'RH',noteCount:4}],
      notes: major.slice(0, 4).map((interval, i) => ({ pitch: base + interval, startTick: i * 480, endTick: (i + 1) * 480, velocity:100,channel:0,track:1 })),
      tempos: [{tick:0,bpm:122}], timeSignatures: [{tick:0,beats:4,beatType:4}], keySignatures: [{tick:0,fifths,minor:false}], ignoredEvents:0,endTick:1920 };
    const score = api.midiToScore(parsed, { quantize:16,detectTriplets:false,handMode:'single',fifths,beats:4,beatType:4,tempoBpm:122 }).score;
    assert.equal(notes(score)[0].step, tonic, key);
    const restored = native(api.scoreToJpwabc(score));
    assert.deepEqual(fingerprint(restored), fingerprint(score), key);
    assert.deepEqual(notes(restored).map(spelling), notes(score).map(spelling), key);
    assert.deepEqual(api.parseMidi(api.scoreToMidi(restored)).notes.map(n => n.pitch), parsed.notes.map(n => n.pitch), key);
  }
});

test('Gb same-degree chord across octaves writes the first accidental on the first serialized note and keeps independent ties', () => {
  const parsed: ParsedMidi = { format:1,ppq:480,trackCount:2,title:'跨八度临时升号',tracks:[{index:0,name:'meta',noteCount:0},{index:1,name:'LH',noteCount:2}],
    notes:[{pitch:26,startTick:0,endTick:240,velocity:100,channel:0,track:1},{pitch:38,startTick:0,endTick:120,velocity:100,channel:0,track:1}],
    tempos:[{tick:0,bpm:122}],timeSignatures:[{tick:0,beats:4,beatType:4}],keySignatures:[{tick:0,fifths:-6,minor:true}],ignoredEvents:0,endTick:1920 };
  const score=api.midiToScore(parsed,{quantize:16,detectTriplets:false,handMode:'single',fifths:-6,beats:4,beatType:4,tempoBpm:122,preserveIndependentNoteEnds:true}).score;
  const first=score.parts[0].measures[0].entries.find((entry): entry is Chord => entry instanceof Chord && entry.notes.length===2);
  assert.ok(first);
  assert.deepEqual(first.notes.map(n=>n.pitch),[38,26],'layout and lyrics keep the upper member first');
  const saved=api.scoreToJpwabc(score);
  assert.match(saved,/\[#5,,,,5,,,\]/);
  assert.deepEqual(first.notes.map(n=>n.pitch),[38,26],'serialization must not mutate model order');
  const restored=native(saved);
  assert.deepEqual(fingerprint(restored),fingerprint(score));
  assert.deepEqual(api.buildTimeline(restored).notes.map(n=>[n.pitch,n.t0,n.t1]).sort(),[[26,0,.5],[38,0,.25]]);
});

test('invalid pitch/key inputs produce stable meaningful messages, never an empty Error', () => {
  assert.throws(() => api.MusicCommon.jpToStep('0', 60, 0), { message:'SCORE_JIANPU_DEGREE_INVALID' });
  assert.throws(() => api.MusicCommon.jpToStep('1', 60, 8), { message:'SCORE_KEY_SIGNATURE_INVALID' });
  assert.throws(() => api.MusicCommon.jpToStep('1', 60, -6), { message:'SCORE_KEY_TONIC_MISMATCH' });
  assert.throws(() => api.MusicCommon.getBasePitchOfKey({fifths:-8} as Key), { message:'SCORE_KEY_SIGNATURE_INVALID' });
  assert.throws(() => api.MusicCommon.getBasePitch('H'), { message:'SCORE_KEY_NAME_INVALID' });
  assert.throws(() => api.MusicCommon.stepToPitch('constructor'), { message:'SCORE_PITCH_STEP_INVALID' });
  assert.throws(() => native(text('D#')), { message:'SCORE_KEY_SIGNATURE_INVALID' });
});

test('native chord reordering keeps inherited accidentals, later cancellations, grace notes and bar resets in every key', () => {
  const cases: [string, number[]][] = [
    ["[#5'5]--- |]", [20, 8]],
    ["[b5'5]--- |]", [18, 6]],
    ["[#5'#b5] 5 5 5 | 5--- |]", [20, 7, 7, 7, 7, 7]],
    ["[b5'#b5] 5 5 5 | 5--- |]", [18, 7, 7, 7, 7, 7]],
    ["[#5'#b5] {5'}[55'] 5 5 | 5--- |]", [20, 7, 19, 7, 7, 7, 7]],
  ];
  for (const [, key, , base] of keys) for (const [body, intervals] of cases) {
    const score = native(text(key, body)), initial = fingerprint(score);
    assert.deepEqual(notes(score).map(note => note.pitch), intervals.map(interval => base + interval), `${key}: ${body}`);
    let saved = api.scoreToJpwabc(score);
    for (let pass = 0; pass < 3; pass++) {
      const restored = native(saved);
      assert.deepEqual(fingerprint(restored), initial, `${key}: ${body}, reopen ${pass}`);
      assert.deepEqual(notes(restored).map(spelling), notes(score).map(spelling));
      const next = api.scoreToJpwabc(restored);
      assert.equal(next, saved, 'canonical output must be stable after the first save');
      saved = next;
    }
  }
  const cancellation = api.scoreToJpwabc(native(text('C', "[#5'#b5] 5 5 5 | 5--- |]")));
  assert.match(cancellation, /\[#b5#5'\] #b5 5 5/);
  const grace = api.scoreToJpwabc(native(text('C', "[#5'#b5] {5'}[55'] 5 5 | 5--- |]")));
  assert.match(grace, /\{#b5'\}\[55'\]/);
});
