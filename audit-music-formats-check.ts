import assert from "node:assert/strict";
import test from "node:test";
import { DOMParser as XmlDomParser } from "@xmldom/xmldom";
import { Fraction } from "./src/common/fraction";
import { JpwFile } from "./src/jpword/jpwfile";
import { parseMidi } from "./src/midi/parser";
import { midiToScore } from "./src/midi/importer";
import { scoreToJpwabc } from "./src/score/jpscore";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToMidi } from "./src/score/midi";
import { applyKeyChangeKeepingDegrees } from "./src/score/key-edit";
import { loadMusicXml } from "./src/score/musicxml";
import { scoreToMusicXml } from "./src/score/musicxml-export";
import { BarlineEntry, Chord, KeyMark, Note, type Score } from "./src/score/score";
import { buildTimeline } from "./src/score/timeline";

(globalThis as { DOMParser?: unknown }).DOMParser = XmlDomParser;
const xmlPrototype = Object.getPrototypeOf(new XmlDomParser().parseFromString("<r/>", "application/xml").documentElement);
if (!("children" in xmlPrototype)) Object.defineProperty(xmlPrototype, "children", {
  get(this: { childNodes: ArrayLike<{ nodeType: number }> }) {
    return Array.from(this.childNodes).filter(node => node.nodeType === 1);
  },
});

function partwise(parts: string[]): string {
  return '<score-partwise version="4.0"><part-list>'
    + parts.map((_, i) => `<score-part id="P${i + 1}"><part-name>Instrument ${i + 1}</part-name></score-part>`).join("")
    + '</part-list>' + parts.map((measures, i) => `<part id="P${i + 1}">${measures}</part>`).join("") + '</score-partwise>';
}
const measure = (number: number, contents: string) => `<measure number="${number}">${contents}</measure>`;
const attr = (contents: string) => `<attributes>${contents}</attributes>`;
const key = (fifths: number) => `<key><fifths>${fifths}</fifths></key>`;
const opening = (divisions: number, staves = 1) => attr(`<divisions>${divisions}</divisions>` + key(0)
  + '<time><beats>4</beats><beat-type>4</beat-type></time>' + `<staves>${staves}</staves>`);
const move = (kind: "forward" | "backup", duration: number) => `<${kind}><duration>${duration}</duration></${kind}>`;

function note(step: string, octave: number, duration: number, type: string, staff = 1, sound = "", notation = ""): string {
  return `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration>`
    + sound + `<voice>1</voice><type>${type}</type><staff>${staff}</staff>` + notation + '</note>';
}

const played = (score: Score) => buildTimeline(score, { writtenOrder: true }).notes
  .map(n => [n.part, n.t0, n.t1, n.pitch]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[3] - b[3]);
function jpw(text: string): Score {
  const file = JpwFile.fromString(text);
  assert.ok(file);
  const score = fromJpw(file);
  assert.ok(score);
  return score;
}
const jpwRoundTrip = (score: Score) => jpw(scoreToJpwabc(score));
const xmlRoundTrip = (score: Score) => loadMusicXml(scoreToMusicXml(score));
const marks = (score: Score) => score.keyMarks.map(mark => [mark.measure, String(mark.offset), mark.fifths]);

test("MusicXML changes divisions at their written position and carries the last value into the next bar", () => {
  const first = measure(1, opening(2) + note('C', 4, 2, 'quarter') + attr('<divisions>4</divisions>')
    + note('D', 4, 2, 'eighth') + '<direction><direction-type><words>Tempo</words></direction-type><offset>2</offset><sound tempo="108"/></direction>'
    + move('forward', 2) + attr(key(1)) + note('E', 4, 8, 'half')
    + '<barline location="right"><bar-style>light-light</bar-style></barline>');
  const second = measure(2, note('F', 4, 16, 'whole'));
  const score = loadMusicXml(partwise([first + second]));
  assert.deepEqual(played(score), [[0, 0, 1, 60], [0, 1, 1.5, 62], [0, 2, 4, 64], [0, 4, 8, 65]]);
  assert.deepEqual(marks(score), [[0, '2', 1]]);
  assert.deepEqual(score.tempoMarks.map(mark => [String(mark.offset), mark.bpm]), [['2', 108]]);
  const barline = score.parts[0].measures[0].entries.find(entry => entry instanceof BarlineEntry);
  assert.equal(String(barline?.position), '4');
  assert.deepEqual(played(xmlRoundTrip(score)), played(score));
  assert.deepEqual(played(jpwRoundTrip(score)), played(score));
});

test("MusicXML decimal divisions, durations, forward and signed direction offsets retain exact fractions", () => {
  const xml = partwise([measure(1, opening(2.5) + note('C', 4, 2.5, 'quarter')
    + '<direction><direction-type><words>Slow</words></direction-type><offset>-1.25</offset><sound tempo="88"/></direction>'
    + move('forward', 0.625) + note('D', 4, 1.25, 'eighth'))]);
  const score = loadMusicXml(xml);
  assert.deepEqual(played(score), [[0, 0, 1, 60], [0, 1.25, 1.75, 62]]);
  assert.equal(String(score.parts[0].measures[0].duration), '7/4');
  assert.deepEqual(score.tempoMarks.map(mark => [String(mark.offset), mark.bpm]), [['1/2', 88]]);
  assert.deepEqual(played(xmlRoundTrip(score)), played(score));
  assert.deepEqual(played(jpwRoundTrip(score)), played(score));
});

test("explicit trailing silence advances the following measure after XML and JPW saves", () => {
  const first = measure(1, opening(2) + note('C', 4, 2, 'quarter') + attr('<divisions>4</divisions>') + move('forward', 12));
  const score = loadMusicXml(partwise([first + measure(2, note('G', 4, 16, 'whole'))]));
  const expected = [[0,0,1,60],[0,4,8,67]];
  for (const saved of [score, xmlRoundTrip(score), jpwRoundTrip(score)]) assert.deepEqual(played(saved), expected);
});

test("malformed or nonpositive clock values fail before a partial score is opened", () => {
  for (const cell of [attr('<divisions>0</divisions>'), attr('<divisions>-2</divisions>'),
    move('forward', -1), '<backup><duration>?</duration></backup>', attr('<time><beats>x</beats><beat-type>4</beat-type></time>')]) {
    assert.throws(() => loadMusicXml(partwise([measure(1, opening(1) + cell + note('C',4,4,'whole'))])), /MusicXML/);
  }
});

test("an implicit triplet-sized silent interval survives two native saves", () => {
  const first = measure(1, opening(3) + note('C',4,3,'quarter') + move('forward',1) + note('D',4,3,'quarter'));
  let score = loadMusicXml(partwise([first]));
  const expected = played(score);
  assert.equal(String(score.parts[0].measures[0].duration), '7/3');
  assert.equal(expected[1][1], 4/3);
  for (let i = 0; i < 2; i++) {
    score = jpwRoundTrip(score);
    assert.deepEqual(played(score), expected);
  }
});

test("a bar-opening key change appears once in each exported part", () => {
  const measures = measure(1, opening(1) + note('C', 4, 4, 'whole'))
    + measure(2, attr(key(1)) + note('G', 4, 4, 'whole'));
  const output = scoreToMusicXml(loadMusicXml(partwise([measures, measures])));
  const dom = new XmlDomParser().parseFromString(output, 'application/xml');
  for (const part of Array.from(dom.getElementsByTagName('part'))) {
    const second = part.getElementsByTagName('measure')[1];
    assert.equal(second.getElementsByTagName('key').length, 1);
    assert.equal(second.getElementsByTagName('fifths')[0].textContent, '1');
  }
});

test("after a key change a low-to-high chord sets the accidental inherited by the following note", () => {
  const sharp = note('C', 5, 1, 'quarter').replace('<note>', '<note><chord/>').replace('</step>', '</step><alter>1</alter>');
  const melody = measure(1, opening(1) + note('D', 4, 1, 'quarter') + attr(key(1)) + note('C', 4, 1, 'quarter')
    + sharp + note('C', 4, 2, 'half'));
  let score = loadMusicXml(partwise([melody, measure(1, opening(1) + note('D', 3, 4, 'whole'))]));
  const expected = played(score);
  assert.ok(expected.some(([part,at,,pitch]) => part === 0 && at === 2 && pitch === 60));
  for (let i = 0; i < 2; i++) {
    score = jpwRoundTrip(score);
    assert.deepEqual(played(score), expected);
  }
});

test("current JPW key changes win over legacy annotations at the same rational position", () => {
  const text = '.Title\nKeyAndMeters = {1=C,4/4}\nKeyChanges = {1@1=G}\n'
    + 'Annotations = {{"keyMarks":[{"measure":0,"offset":"2/2","fifths":-1},{"measure":0,"offset":"2","fifths":2}]}}\n'
    + '.Voice\n1 1 1 1 |]';
  let score = jpw(text);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(marks(score), [[0,'1',1],[0,'2',2]]);
    assert.deepEqual(played(score).map(n => n[3]), [60,67,62,62]);
    score = jpwRoundTrip(score);
  }
});

test("MusicXML backup, forward and both staves use the active division", () => {
  const xml = partwise([measure(1, opening(2, 2) + note('C', 4, 2, 'quarter') + move('backup', 2)
    + note('C', 3, 2, 'quarter', 2) + attr('<divisions>4</divisions>')
    + note('G', 4, 12, 'half').replace('</type>', '</type><dot/>') + move('backup', 12) + move('forward', 4) + note('E', 3, 8, 'half', 2))]);
  const expected = [[0, 0, 1, 60], [0, 1, 4, 67], [1, 0, 1, 48], [1, 2, 4, 52]];
  let score = loadMusicXml(xml);
  for (let cycle = 0; cycle < 3; cycle++) {
    assert.deepEqual(played(score), expected);
    score = xmlRoundTrip(score);
  }
});

test("MusicXML exports keys at fractional offsets inside sounding notes, including a change after the last attack", () => {
  const twoHalfNotes = measure(1, opening(1) + note('C', 4, 2, 'half') + note('D', 4, 2, 'half'));
  const wholeNote = measure(1, opening(1) + note('C', 3, 4, 'whole'));
  let score = loadMusicXml(partwise([twoHalfNotes, wholeNote]));
  score.keyMarks = [new KeyMark(0, new Fraction(1, 2), 1), new KeyMark(0, new Fraction(7, 2), -1)];
  const expectedEvents = played(score);
  for (let cycle = 1; cycle <= 2; cycle++) {
    const xml = scoreToMusicXml(score);
    const dom = new XmlDomParser().parseFromString(xml, 'application/xml');
    for (const part of Array.from(dom.getElementsByTagName('part'))) {
      // Read this part alone so a correct right-hand mark cannot mask a missing left-hand mark.
      const partScore = loadMusicXml(partwise([part.firstChild!.toString()]));
      assert.deepEqual(marks(partScore), [[0, '1/2', 1], [0, '7/2', -1]], `part ${part.getAttribute('id')}, pass ${cycle}`);
    }
    score = loadMusicXml(xml);
    assert.deepEqual(played(score), expectedEvents);
  }
});

test("the next bar on both piano staves inherits a shared mid-measure key through two JPW saves", () => {
  const first = measure(1, opening(1, 2) + note('C', 4, 2, 'half') + attr(key(1)) + note('G', 4, 2, 'half')
    + move('backup', 4) + note('C', 3, 2, 'half', 2) + note('G', 3, 2, 'half', 2));
  const second = measure(2, note('G', 4, 4, 'whole') + move('backup', 4) + note('G', 3, 4, 'whole', 2));
  let score = loadMusicXml(partwise([first + second]));
  const expected = [[0, 0, 2, 60], [0, 2, 4, 67], [0, 4, 8, 67], [1, 0, 2, 48], [1, 2, 4, 55], [1, 4, 8, 55]];
  for (let cycle = 0; cycle < 3; cycle++) {
    const saved = jpwRoundTrip(score);
    assert.deepEqual({ source: played(score), nextKeys: score.parts.map(part => part.measures[1].key.fifths), reopened: played(saved) },
      { source: expected, nextKeys: [1, 1], reopened: expected }, `JPW pass ${cycle}`);
    score = saved;
  }
});

for (const representation of ['sound', 'engraving', 'both', 'detached'] as const) {
  test(`MusicXML ${representation} ties preserve attacks, paired endpoints and an independent repeated note`, () => {
    const stages = [['start'], ['stop', 'start'], ['stop'], []];
    const body = stages.map(tags => {
      const sound = representation === 'sound' || representation === 'both' ? tags.map(t => `<tie type="${t}"/>`).join('') : '';
      const engraved = representation === 'engraving' || representation === 'both' ? tags.map(t => `<tied type="${t}"/>`).join('') : '';
      return note('C', 4, 1, 'quarter', 1, sound, engraved ? `<notations>${engraved}</notations>` : '');
    }).join('');
    let score = loadMusicXml(partwise([measure(1, opening(1) + body)]));
    const expected = representation === 'detached' ? [[0, 0, 1, 60], [0, 1, 2, 60], [0, 2, 3, 60], [0, 3, 4, 60]]
      : [[0, 0, 3, 60], [0, 3, 4, 60]];
    for (let cycle = 0; cycle < 3; cycle++) {
      assert.deepEqual(played(score), expected);
      const notes = score.parts[0].measures[0].entries.filter((e): e is Chord => e instanceof Chord).map(ch => ch.notes[0]);
      for (let i = 0; i < notes.length - 1; i++) {
        const connected = representation !== 'detached' && i < 2;
        assert.equal(notes[i].tieNext, connected ? notes[i + 1] : null);
        assert.equal(notes[i + 1].tiePrev, connected ? notes[i] : null);
      }
      score = xmlRoundTrip(score);
    }
    if (representation === "sound") {
      const restricted = partwise([measure(1, opening(1)
        + note('C',4,1,'quarter',1,'<tie type="start" time-only="1"/>')
        + note('C',4,1,'quarter',1,'<tie type="stop" time-only="1"/>'))]);
      assert.deepEqual(played(loadMusicXml(restricted)), [[0,0,1,60],[0,1,2,60]]);
    }
  });
}

test("partial-chord sound ties and unisons in other voices do not change independent attacks", () => {
  const sound = (type: string) => `<tie type="${type}"/>`;
  const right = note('C', 4, 1, 'quarter', 1, sound('start')) + note('E', 4, 1, 'quarter').replace('<note>', '<note><chord/>')
    + note('C', 4, 1, 'quarter', 1, sound('stop')) + note('E', 4, 1, 'quarter').replace('<note>', '<note><chord/>')
    + note('C', 4, 1, 'quarter') + note('C', 4, 1, 'quarter');
  const secondVoice = (staff: number) => ['', 'start', 'stop', ''].map(type =>
    note('C', 4, 1, 'quarter', staff, type ? sound(type) : '').replace('<voice>1', '<voice>2')).join('');
  const xml = partwise([measure(1, opening(1, 2) + right + move('backup', 4) + secondVoice(1)
    + move('backup', 4) + secondVoice(2))]);
  let score = loadMusicXml(xml);
  const expected = [[0, 0, 2, 60], [0, 0, 1, 64], [0, 1, 2, 64], [0, 2, 3, 60], [0, 3, 4, 60],
    [1, 0, 1, 60], [1, 1, 3, 60], [1, 3, 4, 60]];
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(played(score), expected);
    assert.deepEqual(played(jpwRoundTrip(score)), expected);
    score = xmlRoundTrip(score);
  }
});

for (const legacy of [false, true]) {
  test(`JPW ${legacy ? "legacy annotation" : "KeyChanges"} applies each key at the real tuplet slot and resets accidentals`, () => {
    const changes = legacy ? 'Annotations = {{"keyMarks":[{"measure":0,"offset":"1/3","fifths":1},'
      + '{"measure":0,"offset":"2","fifths":-1},{"measure":2,"offset":"0","fifths":0}]}}' : 'KeyChanges = {3=C;1@2=F;1@1/3=G}';
    let score = jpw(`.Title\nKeyAndMeters = {1=C,4/4}\n${changes}\n.Voice.RH\n{(3}#1_ 1_ 1_) 1 1 1 | 1--- | 1--- |]\n.Voice.LH\n1,--- | 1,--- | 1,--- |]\n`);
    const expected = [[0, 0, 1 / 3, 61], [0, 1 / 3, 2 / 3, 67], [0, 2 / 3, 1, 67], [0, 1, 2, 67],
      [0, 2, 3, 65], [0, 3, 4, 65], [0, 4, 8, 65], [0, 8, 12, 60],
      [1, 0, 4, 48], [1, 4, 8, 53], [1, 8, 12, 48]];
    for (let round = 0; round < 3; round++) {
      assert.deepEqual(played(score), expected);
      assert.deepEqual(marks(score), [[0, '1/3', 1], [0, '2', -1], [2, '0', 0]]);
      score = jpwRoundTrip(score);
    }
  });
}

test("editing a key inside a tie keeps its original pitch and all later attacks through two JPW saves", () => {
  let score = jpw('.Title\nKeyAndMeters = {1=C,4/4}\n.Voice.RH\n(1 1) 1 1 | 1--- |]\n.Voice.LH\n1,--- | 1,--- |]\n');
  assert.ok(applyKeyChangeKeepingDegrees(score, 0, 0, new Fraction(1), 1));
  const expected = [[0, 0, 2, 60], [0, 2, 3, 67], [0, 3, 4, 67], [0, 4, 8, 67], [1, 0, 4, 48], [1, 4, 8, 55]];
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(played(score), expected, `pass ${round}`);
    score = jpwRoundTrip(score);
  }
});

test("a mid-bar key edit preserves the held member while transposing the newly struck member of the same chord", () => {
  const partial = (type: "start" | "stop") => note('C', 4, 2, 'half', 1, `<tie type="${type}"/>`, `<notations><tied type="${type}"/></notations>`)
    + note('E', 4, 2, 'half').replace('<note>', '<note><chord/>');
  const right = measure(1, opening(1) + partial('start') + partial('stop'));
  const left = measure(1, opening(1) + note('C', 3, 4, 'whole'));
  let score = loadMusicXml(partwise([right, left]));
  assert.ok(applyKeyChangeKeepingDegrees(score, 0, 0, new Fraction(2), 1));
  const expected = [[0, 0, 4, 60], [0, 0, 2, 64], [0, 2, 4, 71], [1, 0, 4, 48]];
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(played(score), expected, `pass ${round}`);
    score = jpwRoundTrip(score);
  }
});

test("a key edit carries an attack through the next explicit key without retuning its neighbour", () => {
  const partial = (type: "start" | "stop") => note('C', 4, 2, 'half', 1, `<tie type="${type}"/>`, `<notations><tied type="${type}"/></notations>`)
    + note('E', 4, 2, 'half').replace('<note>', '<note><chord/>');
  const right = measure(1, opening(1) + note('C', 4, 2, 'half') + partial('start'))
    + measure(2, attr(key(2)) + partial('stop') + note('D', 4, 2, 'half'));
  const left = measure(1, opening(1) + note('C', 3, 4, 'whole')) + measure(2, attr(key(2)) + note('C', 3, 4, 'whole'));
  let score = loadMusicXml(partwise([right, left]));
  assert.ok(applyKeyChangeKeepingDegrees(score, 0, 0, new Fraction(2), 1));
  const expected = [[0, 0, 2, 60], [0, 2, 6, 67], [0, 2, 4, 71], [0, 4, 6, 64], [0, 6, 8, 62], [1, 0, 4, 48], [1, 4, 8, 48]];
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(played(score), expected, `pass ${round}`);
    score = jpwRoundTrip(score);
  }
});

test("a held accidental is reprinted at a mid-bar key change before its later cancellation", () => {
  let score = jpw('.Title\nKeyAndMeters = {1=C,4/4}\n.Voice\n#1 1 #b1 1 |]\n');
  assert.ok(applyKeyChangeKeepingDegrees(score, 0, 0, new Fraction(1), 1));
  const expected = [[0, 0, 1, 61], [0, 1, 2, 68], [0, 2, 3, 67], [0, 3, 4, 67]];
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(played(score), expected);
    score = jpwRoundTrip(score);
  }
});

test("a moved attack keeps its sounding pitch and performed degree when a local key is changed and saved twice", () => {
  let score = jpw('.Title\nKeyAndMeters = {1=C,4/4}\nNoteTimingEdits = {1:1@3/2,0}\n.Voice\n1 2 3 4 |]');
  assert.ok(applyKeyChangeKeepingDegrees(score, 0, 0, new Fraction(1), 1));
  const expected = played(score);
  assert.deepEqual(expected.find(n => n[1] === 1.5), [0,1.5,2.5,67]);
  for (let pass = 0; pass < 3; pass++) {
    const moved = score.parts[0].measures[0].entries.find((e): e is Chord => e instanceof Chord && e.position.equals(new Fraction(3,2)));
    assert.equal(moved?.notes[0].number, "1");
    assert.deepEqual(played(score), expected);
    score = jpwRoundTrip(score);
  }
});

function ensemble(count: number): Score {
  // All tracks intentionally use one pitch. A channel conflict would also couple their sound and CC7 at playback.
  return loadMusicXml(partwise(Array.from({ length: count }, () => measure(1, opening(1) + note('C', 4, 4, 'whole')))));
}
for (const count of [9, 10, 15]) {
  test(`all ${count} melodic MIDI parts reopen on independent non-percussion channels`, () => {
    const result = parseMidi(scoreToMidi(ensemble(count)));
    const parts = [...result.notes].sort((a, b) => a.track - b.track);
    assert.deepEqual(parts.map(n => n.track), Array.from({ length: count }, (_, i) => i + 1));
    assert.equal(new Set(parts.map(n => n.channel)).size, count);
    assert.ok(parts.every(n => n.channel !== 9 && n.pitch === 60 && n.startTick === 0 && n.endTick === 4 * result.ppq));
    const reopened = midiToScore(result, { quantize: 16, detectTriplets: false, handMode: 'auto',
      scoreMode: 'ensemble', splitPitch: 60, fifths: 0, beats: 4, beatType: 4 }).score;
    assert.deepEqual(played(jpwRoundTrip(reopened)), Array.from({ length: count }, (_, i) => [i,0,4,60]));
  });
}
test("the fifteenth melodic channel can carry an independent overlap and is never borrowed from an occupied hand", () => {
  for (const count of [14, 15]) {
    const score = ensemble(count);
    const first = score.parts[0].measures[0].entries.find((e): e is Chord => e instanceof Chord)!;
    first.add(Object.assign(new Note(first), { pitch: 60 }));
    if (count === 15) {
      assert.throws(() => scoreToMidi(score), { message: 'SCORE_MIDI_POLYPHONY_CHANNEL_LIMIT' });
      continue;
    }
    const parsed = parseMidi(scoreToMidi(score));
    assert.equal(parsed.notes.length, 15);
    assert.equal(new Set(parsed.notes.map(n => n.channel)).size, 15);
    assert.equal(parsed.notes.filter(n => n.track === 1).length, 2);
    assert.ok(parsed.notes.every(n => n.channel !== 9));
  }
});

test('MIDI reports insufficient independent melodic channels before delivering a damaged 16-part file', () => {
  assert.throws(() => scoreToMidi(ensemble(16)), { message: 'SCORE_MIDI_POLYPHONY_CHANNEL_LIMIT' });
});
