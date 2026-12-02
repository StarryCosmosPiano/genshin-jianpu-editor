import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseMidi, midiToScore, type ParsedMidi, type MidiImportOptions } from "./src/midi";
import { JpwFile } from "./src/jpword/jpwfile";
import { fromJpw } from "./src/score/jpwimport";
import { scoreToJpwabc } from "./src/score/jpscore";
import { scoreToMidi, timelineToMidi } from "./src/score/midi";
import { buildTimeline } from "./src/score/timeline";
import type { Score } from "./src/score/score";

interface SourceNote { pitch: number; start: number; end: number; channel?: number }
interface Event { part: number; pitch: number; start: number; end: number }
const api = { parseMidi, midiToScore, JpwFile, fromJpw, scoreToJpwabc, scoreToMidi, timelineToMidi, buildTimeline };
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "midi-faithful-check-"));
let fileIndex = 0;

function vlq(value: number): number[] {
  const result = [value & 127];
  while ((value = Math.floor(value / 128)) > 0) result.unshift((value & 127) | 128);
  return result;
}
function chunk(type: string, bytes: number[]): number[] {
  const size = bytes.length;
  return [...Buffer.from(type), (size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...bytes];
}
// Source MIDI fixtures are authored independently of the score exporter.
function sourceMidi(parts: SourceNote[][], endQuarter = Math.max(...parts.flat().map(note => note.end)), ppq = 480) {
  const tracks = parts.map((notes, part) => {
    const name = Buffer.from(part === 0 ? 'RH' : 'LH');
    const events = [{ tick: 0, order: -1, bytes: [255, 3, name.length, ...name] }];
    for (const note of notes) {
      const channel = note.channel ?? part;
      events.push({ tick: Math.round(note.start * ppq), order: 1, bytes: [144 | channel, note.pitch, 100] },
        { tick: Math.round(note.end * ppq), order: 0, bytes: [128 | channel, note.pitch, 0] });
    }
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const bytes = []; let tick = 0;
    for (const event of events) { bytes.push(...vlq(event.tick - tick), ...event.bytes); tick = event.tick; }
    bytes.push(...vlq(Math.round(endQuarter * ppq) - tick), 255, 47, 0);
    return chunk('MTrk', bytes);
  });
  const meta = chunk('MTrk', [0, 255, 81, 3, 7, 161, 32, 0, 255, 88, 4, 4, 2, 24, 8,
    ...vlq(Math.round(endQuarter * ppq)), 255, 47, 0]);
  return new Uint8Array([...chunk('MThd', [0, 1, 0, parts.length + 1, ppq >> 8, ppq & 255]), ...meta, ...tracks.flat()]);
}
const n = (pitch: number, start: number, end: number, channel?: number): SourceNote => ({ pitch, start, end, ...(channel === undefined ? {} : { channel }) });
const round = (number: number) => Math.round(number * 1e8);
const signature = (values: readonly Event[]) => values.map(value => [value.part, value.pitch, round(value.start), round(value.end)].join(':')).sort();
const scoreEvents = (score: Score): Event[] => api.buildTimeline(score).notes.map(note => ({ part: note.part, pitch: note.pitch, start: note.t0, end: note.t1 }));
const midiEvents = (parsed: ParsedMidi): Event[] => parsed.notes.map(note => ({ part: note.track - 1, pitch: note.pitch,
  start: note.startTick / parsed.ppq, end: note.endTick / parsed.ppq }));
const options: MidiImportOptions = { quantize: 16, detectTriplets: false, handMode: 'single', splitPitch: 60,
  fifths: 0, beats: 4, beatType: 4, tempoBpm: 120, preserveIndependentNoteEnds: true };

async function verify(parts: SourceNote[][], end: number, extra: Partial<MidiImportOptions> = {}) {
  const bytes = sourceMidi(parts, end);
  const parsed = api.parseMidi(bytes), expected = signature(midiEvents(parsed));
  const imported = api.midiToScore(parsed, { ...options, handMode: parts.length > 1 ? 'double' : 'single', ...extra });
  assert.deepEqual(signature(scoreEvents(imported.score)), expected, 'first imported timeline must equal source MIDI');
  assert.equal(imported.summary.simplifiedOverlaps, 0);
  assert.equal(imported.summary.preserveIndependentNoteEnds, true);
  assert.equal(imported.summary.sourceEndQuarter, parsed.endTick / parsed.ppq);
  const jpwPath = path.join(directory, `${++fileIndex}.jpwabc`);
  await fs.writeFile(jpwPath, Buffer.concat([Buffer.from([255, 254]), Buffer.from(api.scoreToJpwabc(imported.score), 'utf16le')]));
  const saved = await fs.readFile(jpwPath);
  const reopened = api.fromJpw(api.JpwFile.fromString(saved.subarray(2).toString('utf16le')));
  assert.deepEqual(signature(scoreEvents(reopened)), expected, 'JPW reopened per-note ties must preserve the source multiset');
  assert.equal(api.buildTimeline(reopened).duration, imported.summary.notationEndQuarter);
  const midiPath = path.join(directory, `${++fileIndex}.mid`);
  await fs.writeFile(midiPath, api.scoreToMidi(reopened));
  const restoredMidi = api.parseMidi(new Uint8Array(await fs.readFile(midiPath)));
  assert.deepEqual(signature(midiEvents(restoredMidi)), expected, 'actual exported MIDI must retain every source note release');
  return imported;
}

for (const [label, parts, end] of [
  ['two simultaneous unequal releases', [[n(60, 0, 1), n(64, 0, .5)]], 1],
  ['three simultaneous unequal releases', [[n(60, 0, 1), n(64, 0, .75), n(67, 0, .25)]], 1],
  ['next attack within a long note across bars', [[n(60, 3, 6.75), n(64, 3, 4), n(67, 4.5, 5)]], 6.75],
  ['identical simultaneous occurrences', [[n(60, 0, 1), n(60, 0, 1), n(64, 0, .5)]], 1],
  ['overlapping equal pitch FIFO', [[n(60, 0, 2), n(60, .5, 3)]], 3],
  ['nested equal pitch releases', [[n(60, 0, 3, 0), n(60, .5, 1, 1), n(60, 1, 2, 1)]], 3],
  ['independent hands', [[n(75, 2.75, 12.75), n(83, 2.75, 4)], [n(35, 0, .25), n(42, 0, .5), n(48, 1, 2)]], 12.75],
] as Array<[string, SourceNote[][], number]>) test(label, async () => { await verify(parts, end); });

test('source EOT and intentional last-measure padding stay distinct through JPW', async () => {
  const imported = await verify([[n(60, 0, 1)]], 6.75);
  assert.equal(imported.summary.sourceEndQuarter, 6.75);
  assert.equal(imported.summary.notationEndQuarter, 8);
  assert.equal(imported.summary.trailingPaddingQuarter, 1.25);
  assert.equal(imported.score.parts[0].measures.length, 2);
  assert.equal(api.buildTimeline(imported.score).notes[0].t1, 1);
});

test('legacy default still averages simultaneous chord releases', () => {
  const parsed = api.parseMidi(sourceMidi([[n(60, 0, 1), n(64, 0, .5)]], 1));
  const imported = api.midiToScore(parsed, { ...options, preserveIndependentNoteEnds: false });
  assert.deepEqual(scoreEvents(imported.score).map(note => note.end), [.75, .75]);
});

test('faithful import never silently rounds an unsupported source clock', () => {
  const parsed = api.parseMidi(sourceMidi([[n(60, 0, 1 / 96)]], 1, 480));
  assert.throws(() => api.midiToScore(parsed, options), { message: 'SCORE_MIDI_FAITHFUL_TIMING_UNSUPPORTED' });
});

test('MIDI PPQ is explicit, checked and leaves default bytes compatible', () => {
  const parsed = api.parseMidi(sourceMidi([[n(60, 0, 1)]], 1));
  const score = api.midiToScore(parsed, options).score;
  assert.deepEqual(api.scoreToMidi(score), api.scoreToMidi(score, { ppq: 960 }));
  const timeline = api.buildTimeline(score);
  timeline.notes[0].t0 = .01; timeline.notes[0].t1 = .03;
  timeline.tempo.segments = [{ startQuarter: .01, endQuarter: 1, startBpm: 100, endBpm: 100,
    startSeconds: 0, endSeconds: .6 }];
  const exported = api.parseMidi(api.timelineToMidi(score, timeline, { ppq: 4800 }));
  assert.equal(exported.ppq, 4800);
  assert.equal(exported.notes[0].startTick / exported.ppq, .01);
  assert.equal(exported.notes[0].endTick / exported.ppq, .03);
  assert.ok(exported.tempos.some(tempo => tempo.tick === 48 && tempo.bpm === 100));
  for (const ppq of [0, -1, 1.5, 32768, NaN]) assert.throws(() => api.scoreToMidi(score, { ppq }), { message: 'SCORE_MIDI_PPQ_INVALID' });
});

test('same-pitch overlap channels retain hand tracks and per-part volume without borrowing the other hand channel', () => {
  const source = api.parseMidi(sourceMidi([
    [n(60, 0, 3, 0), n(60, .5, 1, 2)],
    [n(60, 0, 2, 1), n(60, .5, 1.5, 3)],
  ], 3));
  const score = api.midiToScore(source, { ...options, handMode: 'double' }).score;
  const bytes = api.scoreToMidi(score, { partVolumes: [.5, .25] });
  const restored = api.parseMidi(bytes);
  assert.deepEqual(signature(midiEvents(restored)), signature(midiEvents(source)));
  const right = new Set(restored.notes.filter(note => note.track === 1).map(note => note.channel));
  const left = new Set(restored.notes.filter(note => note.track === 2).map(note => note.channel));
  assert.equal(right.size, 2); assert.equal(left.size, 2);
  assert.ok([...right].every(channel => !left.has(channel)));
  const buffer = Buffer.from(bytes);
  for (const [channels, volume] of [[right, 64], [left, 32]] as const) for (const channel of channels) {
    assert.notEqual(buffer.indexOf(Buffer.from([176 | channel, 7, volume])), -1, 'every allocated channel gets this part volume');
  }
});

test('insufficient MIDI channels fail explicitly instead of merging independent repeated notes', () => {
  const source = api.parseMidi(sourceMidi([Array.from({ length: 16 }, () => n(60, 0, 1))], 1));
  const score = api.midiToScore(source, options).score;
  assert.equal(scoreEvents(score).length, 16);
  assert.throws(() => api.scoreToMidi(score), { message: 'SCORE_MIDI_POLYPHONY_CHANNEL_LIMIT' });
});
