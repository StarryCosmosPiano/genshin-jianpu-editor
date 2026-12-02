// Ported from mp/score/midi.kt (ToMidi). Builds a Standard MIDI File (format 1)
// in pure TS: a tempo meta track + one track per part, note on/off per chord.
// Note timing comes from buildTimeline (shared with the in-editor player), so the
// exported MIDI honors the expanded play order (repeats / voltas / D.C. / D.S.).

import { approximateFraction, Fraction } from "../common/fraction";
import { Score, scoreTickDivision } from "./score";
import { scorePartTrackName } from "./part-label";
import {
  buildTimeline,
  partGain,
  PlayOptions,
  TempoTimeline,
  TimedNote,
  Timeline,
} from "./timeline";

const PPQ = 960;
// General MIDI channel 10 (zero-based 9) is reserved for percussion.
const MELODIC_CHANNELS = Array.from({ length: 16 }, (_, index) => index).filter(channel => channel !== 9);

/** Find a legal SMF division for all performed releases/attacks, including
 * grace notes and rolled chords whose offsets are finer than the notation. */
export function exactMidiTickDivision(times: readonly number[]): number | null {
  if (times.some(time => !Number.isFinite(time) || time < 0)) return null;
  const represents = (ppq: number): boolean => times.every(time => {
    const restored = Math.round(time * ppq) / ppq;
    return Math.abs(restored - time) < 1e-8 && Math.round(restored * 1e8) === Math.round(time * 1e8);
  });
  if (represents(PPQ)) return PPQ;
  let needed = 1;
  for (const time of new Set(times)) {
    const denominator = approximateFraction(time).denominator;
    needed *= new Fraction(denominator, needed).numerator;
    if (needed > 0x7fff) break;
  }
  const preferred = needed * new Fraction(PPQ, needed).numerator;
  if (preferred <= 0x7fff && represents(preferred)) return preferred;
  const exact = Math.ceil(PPQ / needed) * needed;
  if (exact <= 0x7fff && represents(exact)) return exact;
  for (let ppq = 2 * PPQ; ppq <= 0x7fff; ppq += PPQ) if (represents(ppq)) return ppq;
  return null;
}

/** Export precision is independent of the score's playback/notation clock. */
export interface MidiExportOptions extends PlayOptions {
  ppq?: number;
}

interface Ev {
  tick: number;
  data: number[];
  order: number; // tie-break: note-off (0) before note-on (1) at same tick
}

function varLen(n: number): number[] {
  const bytes = [n & 0x7f];
  n >>= 7;
  while (n > 0) {
    bytes.unshift((n & 0x7f) | 0x80);
    n >>= 7;
  }
  return bytes;
}

function trackChunk(events: Ev[], endTick: number): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let prev = 0;
  for (const e of events) {
    body.push(...varLen(e.tick - prev));
    body.push(...e.data);
    prev = e.tick;
  }
  body.push(...varLen(Math.max(0, endTick - prev)), 0xff, 0x2f, 0x00); // include written trailing silence
  const len = body.length;
  return [0x4d, 0x54, 0x72, 0x6b, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff, ...body];
}

function tempoData(bpm: number): number[] {
  const safe = Number.isFinite(bpm) && bpm > 0 ? bpm : 90;
  const mpqn = Math.max(1, Math.min(0xffffff, Math.round(60000000 / safe)));
  return [0xff, 0x51, 0x03, (mpqn >> 16) & 0xff, (mpqn >> 8) & 0xff, mpqn & 0xff];
}

function tempoTrack(tempo: TempoTimeline, ppq: number, duration: number): number[] {
  // SMF has point tempo events rather than a ramp primitive. Sample each
  // linear segment at a 1/64-note grid; this is fine enough for native
  // playback while keeping even long scores compact.
  const bpmByTick = new Map<number, number>();
  const add = (quarter: number, bpm: number): void => {
    if (quarter > duration) return;
    bpmByTick.set(Math.max(0, Math.round(quarter * ppq)), bpm);
  };
  add(0, tempo.initialBpm);
  for (const segment of tempo.segments) {
    add(segment.startQuarter, segment.startBpm);
    if (Math.abs(segment.endBpm - segment.startBpm) < 1e-9) continue;
    const length = segment.endQuarter - segment.startQuarter;
    const idealSteps = Math.max(1, Math.ceil(length * 16));
    const steps = Math.min(16384, idealSteps);
    for (let index = 1; index <= steps; index++) {
      const ratio = index / steps;
      add(
        segment.startQuarter + length * ratio,
        segment.startBpm + (segment.endBpm - segment.startBpm) * ratio,
      );
    }
  }
  const events = [...bpmByTick]
    .sort(([left], [right]) => left - right)
    .map(([tick, bpm]): Ev => ({
      tick,
      order: 0,
      data: tempoData(bpm),
    }));
  return trackChunk(events, Math.round(duration * ppq));
}

function partTrack(notes: TimedNote[], partIdx: number, channel: number, trackName: string, ppq: number,
  takeAdditionalChannel: () => number, endTick: number, opts?: PlayOptions): number[] {
  const channels = [channel];
  const soundingUntil = new Map<string, number>();
  const events: Ev[] = [];
  const nameBytes = [...new TextEncoder().encode(trackName)];
  if (nameBytes.length > 0) {
    events.push({ tick: 0, order: -1, data: [0xff, 0x03, ...varLen(nameBytes.length), ...nameBytes] });
  }
  // Channel Volume (CC7) at tick 0 sets this part's level in the GM synth.
  const vol = Math.round(partGain(opts, partIdx) * 127);
  events.push({ tick: 0, order: 0, data: [0xb0 | channel, 0x07, vol & 0x7f] });
  for (const n of notes.filter((note) => note.part === partIdx).sort((a, b) => a.t0 - b.t0)) {
    const start = Math.round(n.t0 * ppq);
    const end = Math.round(n.t1 * ppq);
    // MIDI note-offs identify channel + pitch, not a particular occurrence.
    // Overlapping equal pitches therefore need separate channels to retain
    // nested/unequal releases. Channels stay dedicated to this part, keeping
    // its track/hand and volume while avoiding another part's active notes.
    let noteChannel = channels.find((candidate) => (soundingUntil.get(`${candidate}:${n.pitch}`) ?? -1) <= start);
    if (noteChannel === undefined) {
      noteChannel = takeAdditionalChannel();
      channels.push(noteChannel);
      events.push({ tick: 0, order: 0, data: [0xb0 | noteChannel, 0x07, vol & 0x7f] });
    }
    soundingUntil.set(`${noteChannel}:${n.pitch}`, end);
    events.push({ tick: start, order: 1, data: [0x90 | noteChannel, n.pitch & 0x7f, 100] });
    events.push({ tick: end, order: 0, data: [0x80 | noteChannel, n.pitch & 0x7f, 0] });
  }
  return trackChunk(events, endTick);
}

export function scoreToMidi(score: Score, opts?: MidiExportOptions): Uint8Array {
  return timelineToMidi(score, buildTimeline(score), opts);
}

/** Native playback consumes the same filtered events as browser playback. */
export function timelineToMidi(score: Score, timeline: Timeline, opts?: MidiExportOptions): Uint8Array {
  const ppq = opts?.ppq ?? exactMidiTickDivision([
    timeline.duration, ...timeline.notes.flatMap(note => [note.t0, note.t1]),
  ]) ?? scoreTickDivision(score, PPQ, 0x7fff);
  if (!Number.isInteger(ppq) || ppq < 1 || ppq > 0x7fff) throw new Error("SCORE_MIDI_PPQ_INVALID");
  const { notes, tempo } = timeline;
  const ntracks = 1 + score.parts.length;
  const header = [
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, // MThd, len 6
    0, 1, // format 1
    (ntracks >> 8) & 0xff, ntracks & 0xff,
    (ppq >> 8) & 0xff, ppq & 0xff, // division (ticks per quarter)
  ];
  const out: number[] = [...header, ...tempoTrack(tempo, ppq, timeline.duration)];
  if (score.parts.length > MELODIC_CHANNELS.length) throw new Error("SCORE_MIDI_POLYPHONY_CHANNEL_LIMIT");
  const spareChannels = MELODIC_CHANNELS.slice(score.parts.length);
  const takeAdditionalChannel = (): number => {
    const channel = spareChannels.shift();
    if (channel === undefined) throw new Error("SCORE_MIDI_POLYPHONY_CHANNEL_LIMIT");
    return channel;
  };
  for (let i = 0; i < score.parts.length; i++) {
    const part = score.parts[i];
    const trackName = scorePartTrackName(score, part, i);
    out.push(...partTrack(notes, i, MELODIC_CHANNELS[i], trackName, ppq, takeAdditionalChannel, Math.round(timeline.duration * ppq), opts));
  }
  return new Uint8Array(out);
}
