// A slash beat is one clock shared by all voices. Only the positions printed on
// that clock are rounded. Editable note lengths never go through a MIDI grid.
import { Fraction, approximateFraction } from "../common/fraction";
import { Chord, KeyMark, Measure, MusicCommon, Note, Part, Score, Tuplet } from "../score/score";
import { chordArpeggioNoteGroups, setChordArpeggioPitchGroups } from "../score/arpeggio";
import {
  keyboardPitchValue,
  numericPitchValue,
  scoreToSlashScore,
  slashScoreSourceRows,
  slashGridPitchAt,
  slashGridNote,
  slashGridSpelling,
  slashGridMappings,
  slashGridContainerAt,
  slashGridDelimiter,
  slashGridKey,
  slashGridNeighbour,
  slashGridDelimiterSpecs,
  SLASH_VOICE_SEPARATOR,
  type SlashScoreOptions,
  type SlashKeyChange,
  type SlashScoreDiagnostic,
  type SlashPitchSource,
} from "./index";

const EPS = 1e-8;
export function slashBoundaryDurations(text: string, options: SlashScoreOptions) {
  const finalLength = Number(/^\s*末小节时长\s*=\s*(\d+(?:\.\d+)?)\s*四分音符\s*$/m.exec(text)?.[1]);
  const omittedLeading = options.noteDivision && !/^\s*\/\/\s*@jpeditor\s+\{/m.test(text)
    ? Number(/^\s*\/\/\s*开头留白 (\d+(?:\.\d+)?) 拍，随后从首音开始。\s*$/m.exec(text)?.[1])
    : 0;
  return {
    finalLength: Number.isFinite(finalLength) && finalLength > EPS ? finalLength : undefined,
    omittedLeading: Number.isFinite(omittedLeading) ? omittedLeading : 0,
  };
}

// Whole omitted beats are outside the text. Only their fractional remainder
// can account for missing time before the first printed attack.
export function declaredOpeningFill(omitted: number, beat: number, missing: number): number {
  const wholeBeats = (omitted - missing) / beat;
  return omitted > 0 && missing > EPS && wholeBeats >= -1e-6
    && Math.abs(wholeBeats - Math.round(wholeBeats)) < 1e-6 ? missing : 0;
}

export const sharedGridDirective =
  "共享拍格 = 括号内用空白分列的音按先后分用组外时值，每音一份，组内每个时值点增加一份";
const header = /^[ \t]*共享拍格[ \t]*[=＝][^\r\n]*$/m;
export function usesSlashSharedGrid(text: string): boolean {
  return header.test(text);
}
export function syncSlashSharedGrid(text: string, generated: string): string {
  const declaration = header.exec(generated)?.[0];
  // Replacing score rows retains the original header. Keep only our generated
  // description in step with the current meaning of the triplet delimiter.
  const tripletHint =
    /^(花括号|方括号|竖线括号|尖括号|圆括号) = 三连音（(?:括号内三个时值按 3:2 压缩|紧写沿用三连音，空白分列按共享拍格读)）$/gm;
  const hints = new Map([...generated.matchAll(tripletHint)].map((m) => [m[1], m[0]]));
  text = text.replace(tripletHint, (line, label: string) => hints.get(label) ?? line);
  if (header.test(text))
    return text.replace(
      /^[ \t]*共享拍格[ \t]*[=＝][^\r\n]*(?:\r?\n|$)/m,
      declaration ? declaration + (text.includes("\r\n") ? "\r\n" : "\n") : "",
    );
  if (!declaration) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const title = /^(\uFEFF?(?:键盘谱|数字谱)[ \t]*)(?:\r?\n|$)/.exec(text);
  if (title) return title[1] + eol + declaration + eol + text.slice(title[0].length);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return bom + declaration + eol + text.slice(bom.length);
}
export function needsSharedGrid(score: Score): boolean {
  return score.parts.some((part, p) =>
    part.measures.some((bar) => {
      const groups = bar.entries.flatMap((c) =>
        c instanceof Chord
          ? c.notes.flatMap((n) => (n.tuplet && !n.tuplet.ornamentProxy ? [n.tuplet] : []))
          : [],
      );
      if (
        groups.some(
          (g) =>
            g.ratioNumerator !== 3 ||
            (g.scope === "voice" &&
              g.writtenUnit &&
              (g.writtenUnit.numerator & (g.writtenUnit.numerator - 1)) !== 0),
        )
      )
        return true;
      // The attack-only triplet queue cannot represent the written boundary of
      // a held member of a parallel chord. Keep that hand on its own ruler.
      return (
        groups.some((g) => g.scope === "voice") &&
        score.parts.some(
          (other, q) =>
            q !== p &&
            chordsOf(other.measures[bar.index]).some(
              (c) => c.notes.length > 1 && c.notes.some((n) => n.tiePrev || n.tieNext),
            ),
        )
      );
    }),
  );
}

type NoteAddress = [number, number, number]; // measure, chord, member within the same part
interface GridChord {
  at: string;
  len: string;
  beams: number;
  dot: number;
  beats: number;
  voice: number;
  notes: Array<number | NoteAddress>;
  grace?: number[];
  group?: number;
  start?: boolean;
  end?: boolean;
  transparent?: boolean;
  generated?: boolean;
  persist?: boolean;
  slur?: [number, number];
  fermata?: boolean;
  ornaments?: Chord["ornaments"];
  // Per-member written spellings are only used if the visible key/degree matches.
  // A changed TXT pitch is always authoritative.
  spell?: Array<[string, number, string]>;
  roll?: number[][];
}
interface GroupShape {
  n: number;
  d: number;
  scope: "all" | "voice";
  part: number | null;
  voice: number | null;
  unit?: string;
  restore?: string;
}
interface RowBinding {
  shapes: string[];
  lanes: GridChord[][];
}
interface GridBinding {
  v: 1;
  rows: RowBinding[];
  groups: GroupShape[];
}
interface Column {
  at: number;
  notes: Array<{ voice: number; note: Note | null }>;
  grace: Array<{ voice: number; note: Note }>;
  rolled: Set<Note>[];
}
interface PlannedRow {
  columns: Column[];
  anchors: number[];
  lanes: GridChord[][];
}
type RhythmOptions = Pick<
  SlashScoreOptions,
  "kind" | "braceMode" | "bracketMode" | "barMode" | "parenMode" | "angleMode" | "voiceCount" | "ordering"
>;
const chordsOf = (bar?: Measure) =>
  (bar?.entries ?? [])
    .filter((c): c is Chord => c instanceof Chord)
    .sort((a, b) => a.position.compareTo(b.position));
const beatLength = (beats: number, type: number) =>
  type === 8 && beats >= 6 && beats % 3 === 0 ? 1.5 : 4 / type;

function planRows(score: Score, options: RhythmOptions) {
  const addresses = new Map<Note, NoteAddress>();
  const chordAddresses = new Map<Chord, [number, number]>();
  const owners = new Map<Tuplet, number>();
  const groups: GroupShape[] = [];
  for (const part of score.parts)
    for (const bar of part.measures) {
      chordsOf(bar).forEach((c, index) => {
        chordAddresses.set(c, [bar.index, index]);
        c.notes.forEach((n, i) => addresses.set(n, [bar.index, index, i]));
      });
    }
  const rows: PlannedRow[] = [];
  const barCount = Math.max(0, ...score.parts.map((p) => p.measures.length));
  for (let m = 0; m < barCount; m++) {
    const byTime = new Map<string, Column>(),
      anchors = new Set<number>();
    const lanes = score.parts.map((part, partIndex) => {
      const voice = Math.min(partIndex + 1, options.voiceCount);
      let source = 0,
        graceSource = 0;
      return chordsOf(part.measures[m]).map((chord) => {
        const at = chord.position.toString(),
          t = chord.position.toFloat();
        const col = byTime.get(at) ?? { at: t, notes: [], grace: [], rolled: [] };
        byTime.set(at, col);
        const sound = chord.notes.filter(
          (n) => !n.rest && !(n.tieEnd && n.tiePrev && addresses.has(n.tiePrev)),
        );
        const desc = options.ordering === "pitch-desc";
        const ordered = [...sound].sort((a, b) => (desc ? b.pitch - a.pitch : a.pitch - b.pitch));
        const rolls = chordArpeggioNoteGroups(chord);
        const emitted = new Set<Note>();
        const sourceOrder = ordered.flatMap((n) => {
          if (emitted.has(n)) return [];
          const roll = rolls.find((set) => set.includes(n));
          const subset = roll ? ordered.filter((member) => roll.includes(member)) : [n];
          subset.forEach((member) => emitted.add(member));
          return subset;
        });
        const indexes = new Map(sourceOrder.map((n) => [n, source++]));
        const restSource = chord.rest ? source++ : -1;
        if (chord.rest) col.notes.push({ voice, note: null });
        else for (const note of ordered) col.notes.push({ voice, note });
        const graces = chord.graceNotes.filter((n) => !n.rest);
        col.grace.push(...graces.map((note) => ({ voice, note })));
        col.rolled.push(...rolls.map((notes) => new Set(notes)));
        const owner = chord.notes.find((n) => n.tuplet && !n.tuplet.ornamentProxy)?.tuplet;
        const binding: GridChord = {
          at,
          len: (chord.duration ?? new Fraction()).toString(),
          dot: chord.dot,
          beams: chord.beams,
          beats: chord.beats,
          voice: chord.voice,
          notes: chord.notes.map((n, i) =>
            n.rest ? (i === 0 ? restSource : -1) : (indexes.get(n) ?? addresses.get(n.tiePrev!)!),
          ),
        };
        if (graces.length) binding.grace = graces.map(() => graceSource++);
        if (rolls.length) binding.roll = rolls.map((set) => set.map((n) => chord.notes.indexOf(n)));
        if (owner) {
          if (!owners.has(owner)) {
            owners.set(owner, groups.length);
            groups.push({
              n: owner.ratioNumerator,
              d: owner.ratioDenominator,
              scope: owner.scope,
              part: owner.partIndex,
              voice: owner.voiceIndex,
              unit: owner.writtenUnit?.toString(),
              restore: owner.binaryRestoreUnit?.toString(),
            });
          }
          binding.group = owners.get(owner);
          if (owner.first.chord === chord) {
            binding.start = true;
            anchors.add(t);
          }
          if (owner.last.chord === chord) {
            binding.end = true;
            anchors.add(chord.position.plus(chord.duration ?? new Fraction()).toFloat());
          }
        } else anchors.add(t);
        if (chord.transparentContinuation) binding.transparent = true;
        if (chord.generatedTimingContinuation) binding.generated = true;
        if (chord.persistGeneratedContinuation) binding.persist = true;
        if (chord.slurEndChord) binding.slur = chordAddresses.get(chord.slurEndChord);
        if (chord.fermata) binding.fermata = true;
        if (chord.ornaments.length) binding.ornaments = chord.ornaments.map((o) => ({ ...o }));
        // TXT can select a canonical enharmonic spelling. Keep the written
        // alternative only for notes whose spelling differs from that default.
        const custom = chord.notes.some((n) => {
          if (n.rest) return false;
          const fifths = slashGridKey(score, m, t, chord.measure.key.fifths);
          const computed = slashGridNote(chord, n.pitch, fifths);
          return (
            n.number !== computed.number || n.jpOctave !== computed.jpOctave || n.jpAlter !== computed.jpAlter
          );
        });
        if (custom) binding.spell = chord.notes.map((n) => [n.number, n.jpOctave, n.jpAlter]);
        return binding;
      });
    });
    rows.push({
      columns: [...byTime.values()]
        .filter((c) => c.notes.length || c.grace.length)
        .sort((a, b) => a.at - b.at),
      anchors: [...anchors],
      lanes,
    });
  }
  return { rows, groups };
}

function columnText(col: Column, fifths: number, options: RhythmOptions) {
  const { kind, voiceCount, ordering } = options;
  const pitchText = (pitch: number | null, voice: number) =>
    (voice === voiceCount ? "" : SLASH_VOICE_SEPARATOR.repeat(voice)) +
    (pitch === null ? "0" : (kind === "keyboard" ? keyboardPitchValue : numericPitchValue)(pitch, fifths));
  const spell = (n: Note | null, voice: number) => pitchText(n?.pitch ?? null, voice);
  const mainToken = (n: Note | null, voice: number) => {
    const main = spell(n, voice);
    const ornament = n?.chord.ornaments.find((o) => o.kind === "upper-mordent" || o.kind === "lower-mordent");
    if (
      !n ||
      n.tuplet ||
      !ornament ||
      (options.bracketMode ?? "triplet") !== "triplet" ||
      n.chord.notes.filter((member) => !member.rest).length !== 1
    )
      return main;
    const neighbour = slashGridNeighbour(
      n,
      ornament.kind === "lower-mordent" ? "lower-mordent" : "upper-mordent",
    );
    return "[" + main + pitchText(neighbour, voice) + main + "]";
  };
  const chord = slashGridDelimiter("chord", options),
    grace = slashGridDelimiter("grace", options);
  const roll = slashGridDelimiter("arpeggio", options);
  const values = [...col.notes].sort((a, b) => {
    if (ordering === "voice-asc" || ordering === "voice-desc") {
      const byVoice = (a.voice - b.voice) * (ordering === "voice-asc" ? 1 : -1);
      if (byVoice) return byVoice;
    }
    return (
      ((a.note?.pitch ?? -999) - (b.note?.pitch ?? -999)) * (ordering === "pitch-desc" ? -1 : 1) ||
      a.voice - b.voice
    );
  });
  const tokens: string[] = [];
  const done = new Set<Note>();
  for (const value of values) {
    if (value.note && done.has(value.note)) continue;
    const group = roll && value.note && col.rolled.find((g) => g.has(value.note!));
    if (group && roll) {
      const members = values.filter((v) => v.note && group.has(v.note));
      for (const v of members) done.add(v.note!);
      tokens.push(roll[0] + members.map((v) => spell(v.note, v.voice)).join("") + roll[1]);
    } else tokens.push(mainToken(value.note, value.voice));
  }
  const main = tokens.length > 1 && chord ? chord[0] + tokens.join("") + chord[1] : tokens.join("");
  return (grace ? col.grace.map((g) => grace[0] + spell(g.note, g.voice) + grace[1]).join("") : "") + main;
}

// Snap endpoints once within their fixed budget, reserving one slot for every
// distinct onset. Differences between consecutive snapped endpoints telescope.
function boundaries(times: number[], start: number, end: number, cells: number): number[] {
  let previous = -1;
  return times.map(
    (at, i) =>
      (previous = Math.max(
        previous + 1,
        Math.min(Math.round(((at - start) * cells) / (end - start)), cells - times.length + 1 + i),
      )),
  );
}
export function sharedGridRows(
  score: Score,
  options: RhythmOptions,
  args: {
    symbol: string;
    glyphUnit: number;
    noteUnit: number;
    durationText: (duration: number) => string;
    whole: boolean;
  },
) {
  const plan = planRows(score, options);
  const { glyphUnit, noteUnit, durationText, symbol } = args;
  const lattice = Math.max(glyphUnit, noteUnit);
  const bracket = slashGridDelimiter("triplet", options) ??
    slashGridDelimiter("subdivide", options) ?? ["[", "]"];
  const separator = symbol === " " ? "\t" : " ";
  const textRows: string[] = [];
  for (const [m, row] of plan.rows.entries()) {
    const bar = score.parts[0].measures[m],
      nominal = (bar.time.beats * 4) / bar.time.beatType;
    const shortest = bar.pickup || m === plan.rows.length - 1;
    const written = shortest
      ? Math.min(nominal, Math.max(...score.parts.map((p) => p.measures[m]?.duration.toFloat() ?? 0)))
      : nominal;
    const beat = args.whole ? written : beatLength(bar.time.beats, bar.time.beatType);
    const segments: string[] = [];
    for (let start = 0; start < written - EPS; start += beat) {
      const end = Math.min(written, start + beat);
      const pins = [
        ...new Set([
          start,
          ...row.anchors.filter(
            (x) =>
              x > start + EPS &&
              x < end - EPS &&
              Math.abs((x - start) / lattice - Math.round((x - start) / lattice)) < EPS,
          ),
          end,
        ]),
      ].sort((a, b) => a - b);
      let segment = "";
      for (let p = 1; p < pins.length; p++) {
        const a = pins[p - 1],
          b = pins[p];
        const columns = row.columns.filter((c) => c.at >= a - EPS && c.at < b - EPS);
        const times = columns.map((c) => c.at),
          tokens = columns.map((c) => columnText(c, slashGridKey(score, m, c.at, bar.key.fifths), options));
        if (!times.length || times[0] > a + EPS) {
          times.unshift(a);
          tokens.unshift("");
        }
        times.push(b);
        const cells = Math.round((b - a) / glyphUnit);
        const positions = boundaries(times, a, b, cells);
        const fits =
          cells >= times.length - 1 &&
          times.every((t, i) => Math.abs(t - a - positions[i] * glyphUnit) <= glyphUnit / 2 + EPS) &&
          positions.every(
            (slot, i) => i === 0 || !tokens[i - 1] || (slot - positions[i - 1]) * glyphUnit + EPS >= noteUnit,
          );
        if (fits) {
          for (let i = 0; i < tokens.length; i++) {
            const duration = (positions[i + 1] - positions[i]) * glyphUnit;
            const marks = durationText(Math.max(0, duration - (tokens[i] ? noteUnit : 0)));
            if (segment && tokens[i] && !slashGridDelimiter("chord", options)) segment += "\t";
            segment += tokens[i] + marks;
          }
        } else {
          // More onsets than available printed dots: share the span with
          // ordinary bracketed columns. Small integer weights retain order
          // without declaring progressively finer punctuation.
          const weights = boundaries(times, a, b, Math.max(times.length - 1, 2 * (times.length - 1), cells));
          const parts = tokens.map(
            (token, i) => token + symbol.repeat(weights[i + 1] - weights[i] - (token ? 1 : 0)),
          );
          segment +=
            bracket[0] + parts.join(separator) + bracket[1] + durationText(Math.max(0, b - a - noteUnit));
        }
      }
      segments.push(segment);
    }
    textRows.push(segments.join("/") + "/");
  }
  return textRows;
}

interface Tone {
  voice: number;
  pitch: number | null;
  grace: boolean;
  mordent?: "upper-mordent" | "lower-mordent";
  roll?: number;
  from: number;
  to: number;
  markerFrom: number;
}
interface Atom {
  tones: Tone[];
  at: number;
  duration: number;
  tuplet?: { id: number; numerator: number; denominator: number };
}
interface ReadRow {
  atoms: Atom[];
  scales: number[];
  beat: number;
  length: number;
  beats: number;
  beatType: 2 | 4 | 8 | 16;
  pickup: boolean;
  shapes: string[];
  line: number;
  from: number;
  to: number;
}
function readBeat(text: string, sourceStart: number, options: SlashScoreOptions, baseUnit: number) {
  let cursor = 0,
    i = 0,
    rollId = 0;
  let tones: Tone[] = [];
  const columns: Atom[] = [];
  const mappings = slashGridMappings(options);
  const noteUnit = options.noteDivision ? 4 / options.noteDivision : 0;
  const gridBrackets = slashGridDelimiter("triplet", options) ??
    slashGridDelimiter("subdivide", options) ?? ["[", "]"];
  const errors: string[] = [];
  const glyph = (c: string) => (mappings[c] ? 4 / mappings[c] : 0);
  function markers() {
    let duration = 0;
    while (i < text.length && glyph(text[i])) duration += glyph(text[i++]);
    return duration;
  }
  // A tight upper/lower-neighbour figure has an outer duration. Its first
  // pitch is the editable source. Reading the three written letters also lets
  // a metadata-free edition realize the same ornament through buildTimeline.
  function mordentAt(at: number) {
    if (text[at] !== "[" || (options.bracketMode ?? "triplet") !== "triplet") return null;
    let pos = at + 1;
    const values: Tone[] = [];
    for (let member = 0; member < 3; member++) {
      const markerFrom = pos;
      while (text[pos] === SLASH_VOICE_SEPARATOR) pos++;
      const from = pos,
        value = slashGridPitchAt(text, pos, options);
      if (!value) return null;
      const count = from - markerFrom;
      const voice = count ? Math.min(((count - 1) % 9) + 1, options.voiceCount) : options.voiceCount;
      values.push({
        voice,
        pitch: value.pitch,
        grace: false,
        markerFrom: sourceStart + markerFrom,
        from: sourceStart + from,
        to: sourceStart + value.next,
      });
      pos = value.next;
    }
    const [first, neighbour, last] = values;
    const distance = neighbour.pitch! - first.pitch!;
    if (
      text[pos] !== "]" ||
      first.voice !== neighbour.voice ||
      first.voice !== last.voice ||
      first.pitch !== last.pitch ||
      Math.abs(distance) < 1 ||
      Math.abs(distance) > 2
    )
      return null;
    first.mordent = distance > 0 ? "upper-mordent" : "lower-mordent";
    return { tone: first, end: pos + 1 };
  }
  function inColumn(until: number, grace: boolean, roll?: number) {
    while (i < until) {
      const wave = mordentAt(i);
      if (wave && wave.end <= until) {
        tones.push({ ...wave.tone, grace, roll });
        i = wave.end;
        continue;
      }
      const nested = slashGridContainerAt(text, i, options);
      if (nested && nested.end <= until) {
        i = nested.bodyFrom;
        inColumn(
          nested.bodyTo,
          grace || nested.spec.mode === "grace",
          nested.spec.mode === "arpeggio" ? ++rollId : roll,
        );
        i = nested.end;
        continue;
      }
      const fromMarker = i;
      while (i < until && text[i] === SLASH_VOICE_SEPARATOR) i++;
      const from = i,
        mark = i - fromMarker;
      const match = slashGridPitchAt(text, i, options);
      if (i < until && (text[i] === "0" || (match && match.next <= until))) {
        const rest = text[i] === "0";
        i = rest ? i + 1 : match!.next;
        tones.push({
          voice: mark ? Math.min(((mark - 1) % 9) + 1, options.voiceCount) : options.voiceCount,
          pitch: rest ? null : match!.pitch,
          grace,
          roll,
          from: from + sourceStart,
          to: i + sourceStart,
          markerFrom: fromMarker + sourceStart,
        });
      } else i++;
    }
  }
  function token(limit: number) {
    const opening = i;
    while (i < limit) {
      const wave = mordentAt(i);
      if (wave && wave.end <= limit) {
        tones.push(wave.tone);
        i = wave.end;
        break;
      }
      const nested = slashGridContainerAt(text, i, options);
      if (nested && nested.end <= limit && nested.spec.mode === "grace") {
        i = nested.bodyFrom;
        inColumn(nested.bodyTo, true);
        i = nested.end;
        continue;
      }
      if (
        nested &&
        nested.end <= limit &&
        (nested.spec.mode === "chord" || nested.spec.mode === "arpeggio")
      ) {
        i = nested.bodyFrom;
        inColumn(nested.bodyTo, false, nested.spec.mode === "arpeggio" ? ++rollId : undefined);
        i = nested.end;
        break;
      }
      let next = i;
      while (next < limit && text[next] === SLASH_VOICE_SEPARATOR) next++;
      const match = slashGridPitchAt(text, next, options);
      const stop = text[next] === "0" ? next + 1 : match?.next;
      if (stop === undefined || stop > limit) break;
      inColumn(stop, false);
      if (slashGridDelimiter("chord", options)) break;
    }
    return i > opening;
  }
  while (i < text.length) {
    if (text[i] === "\t" || (/\s/.test(text[i]) && !glyph(text[i]))) {
      i++;
      continue;
    }
    if (glyph(text[i])) {
      cursor += markers();
      continue;
    }
    const opening = slashGridContainerAt(text, i, options);
    const wave = mordentAt(i);
    if (opening && opening.spec.open === gridBrackets[0] && !(wave && (noteUnit || glyph(text[wave.end])))) {
      const shared = !opening.ratio && /\s/.test(text.slice(opening.bodyFrom, opening.bodyTo));
      const tuplet = shared
        ? undefined
        : {
            id: sourceStart + i,
            numerator: opening.ratio?.ratioNumerator ?? 3,
            denominator: opening.ratio?.ratioDenominator ?? 2,
          };
      if (opening.ratioError) errors.push(opening.ratioError);
      i = opening.bodyFrom;
      const cells: Array<{ tones: Tone[]; weight: number }> = [];
      while (i < opening.bodyTo) {
        if (text[i] === "\t" || (/\s/.test(text[i]) && !glyph(text[i]))) {
          i++;
          continue;
        }
        if (glyph(text[i])) {
          const begin = i,
            duration = markers();
          cells.push({ tones: [], weight: shared ? i - begin : duration });
          continue;
        }
        tones = [];
        if (!token(opening.bodyTo)) {
          errors.push("共享格中有无法读取的音符");
          i++;
          continue;
        }
        const begin = i,
          marks = markers();
        cells.push({ tones, weight: shared ? 1 + i - begin : marks + noteUnit || baseUnit / 2 });
      }
      i = opening.end;
      const weight = cells.reduce((sum, c) => sum + c.weight, 0);
      const duration =
        shared || noteUnit
          ? noteUnit + markers() || baseUnit
          : (weight * (opening.ratio?.ratioDenominator ?? 2)) / (opening.ratio?.ratioNumerator ?? 3);
      let used = 0;
      for (const cell of cells) {
        if (cell.tones.length)
          columns.push({
            tones: cell.tones,
            at: cursor + (duration * used) / weight,
            duration: (duration * cell.weight) / weight,
            tuplet,
          });
        used += cell.weight;
      }
      cursor += duration;
      continue;
    }
    tones = [];
    if (!token(text.length)) {
      if (!/\s/.test(text[i])) errors.push("共享拍格中有无法读取的符号 " + text[i]);
      i++;
      continue;
    }
    const duration = noteUnit + markers() || baseUnit;
    columns.push({ tones, at: cursor, duration });
    cursor += duration;
  }
  return { columns, duration: cursor, errors: [...new Set(errors)] };
}

function withSharedKeyChanges(options: SlashScoreOptions): SlashScoreOptions {
  const changes = [
    ...(options.keyChanges ?? []),
    ...(options.annotations ?? []).filter((a) => a.type === "key"),
  ];
  const ordered = new Map<string, SlashKeyChange>();
  for (const change of changes) {
    if (!("fifths" in change) || !Number.isInteger(change.fifths) || Math.abs(change.fifths) > 7) continue;
    ordered.set(change.measure + "/" + (change.offset ?? 0), change);
  }
  return {
    ...options,
    keyChanges: [...ordered.values()].sort(
      (a, b) => a.measure - b.measure || (a.offset ?? 0) - (b.offset ?? 0),
    ),
  };
}

function readRows(text: string, options: SlashScoreOptions) {
  options = withSharedKeyChanges(options);
  const input = slashScoreSourceRows(text, options.kind);
  const map = slashGridMappings(options);
  const baseUnit = 4 / Math.max(4, ...Object.values(map)); // weight base in a relative group
  const signature = JSON.stringify([
    map,
    options.noteDivision,
    ...slashGridDelimiterSpecs(options).map((spec) => spec.mode),
  ]);
  const rows: ReadRow[] = [],
    diagnostics: SlashScoreDiagnostic[] = [];
  let beats = options.beats,
    type = options.beatType as 2 | 4 | 8 | 16,
    priorEnd = 0;
  const { omittedLeading, finalLength } = slashBoundaryDurations(text, options);
  for (const [mi, row] of input.entries()) {
    for (const match of text
      .slice(priorEnd, row.from)
      .matchAll(/^\s*(\d{1,2})\s*\/\s*(2|4|8|16)\s*拍\s*[：:]\s*$/gm)) {
      beats = Number(match[1]);
      type = Number(match[2]) as typeof type;
    }
    priorEnd = row.to;
    const beat = options.wholeMeasureGroups ? (beats * 4) / type : beatLength(beats, type);
    const count = options.wholeMeasureGroups ? 1 : Math.round((beats * 4) / type / beat);
    const cleaned = row.text.replace(/\[(?:line|end)\s*\d+\s*\]/gi, (value) => "\t".repeat(value.length));
    const groups = cleaned.split("/");
    if (!groups[groups.length - 1]?.trim()) groups.pop();
    const closed = cleaned.trimEnd().endsWith("/");
    const line = row.line;
    const last = mi === input.length - 1;
    let pickup = mi === 0 && !last && groups.length < count;
    let length = last && finalLength !== undefined ? finalLength : Math.min(count, groups.length) * beat;
    const atoms: Atom[] = [],
      scales: number[] = [];
    let from = row.from;
    const error = (group: number, why: string, incomplete = false) =>
      diagnostics.push({
        severity: incomplete ? "incomplete" : "error",
        line,
        from: row.from,
        to: row.to,
        measureIndices: [mi],
        beatLocations: [{ measureIndex: mi, beatIndex: group, beatCount: count }],
        message: `第 ${line} 行小节时值错误：${why}`,
      });
    for (const [g, group] of groups.entries()) {
      const parsed = readBeat(
        group,
        from,
        { ...options, fifths: readFifths(options, mi, g * beat) },
        baseUnit,
      );
      const target = Math.max(0, Math.min(beat, length - g * beat));
      // QQ reading editions start at the first real pitch and declare the
      // omitted leading time separately. Whole omitted beats are mapped by
      // the exporter; only the residual fraction lies inside this first beat.
      const leadingFill =
        mi === 0 &&
        g === 0 &&
        parsed.columns[0]?.at === 0 &&
        parsed.columns[0].tones.some((t) => t.pitch !== null)
          ? declaredOpeningFill(omittedLeading, beat, target - parsed.duration)
          : 0;
      const duration = parsed.duration + leadingFill;
      if (duration > target + EPS)
        error(g, `第 ${g + 1} 拍写了 ${Number(duration.toFixed(3))} 个四分音符，超过 ${target} 个四分音符`);
      else if (
        duration < target - EPS &&
        mi === 0 &&
        !last &&
        (pickup || options.wholeMeasureGroups) &&
        g === groups.length - 1 &&
        duration > EPS
      ) {
        // This format writes every cell, including leading silence. A partial
        // final group in the opening bar states its actual pickup length.
        length = g * beat + duration;
        pickup = true;
      } else if (duration < target - EPS && !pickup)
        error(
          g,
          `第 ${g + 1} 拍只有 ${Number(duration.toFixed(3))} 个四分音符，应为 ${target} 个四分音符`,
          !closed && g === groups.length - 1,
        );
      for (const detail of parsed.errors) error(g, detail);
      scales.push(duration);
      for (const c of parsed.columns) {
        const at = g * beat + leadingFill + c.at;
        const fifths = readFifths(options, mi, at);
        if (fifths !== readFifths(options, mi, g * beat)) {
          for (const tone of c.tones)
            if (tone.pitch !== null)
              tone.pitch = slashGridPitchAt(text, tone.from, { ...options, fifths })?.pitch ?? tone.pitch;
        }
        atoms.push({ ...c, at });
      }
      from += group.length + 1;
    }
    if (groups.length !== count && !pickup && !last)
      error(groups.length - 1, `本小节有 ${groups.length} 个拍组，应为 ${count} 个拍组`);
    // Bind structural rhythm and voice ownership, never pitch. Spelling,
    // spacing or a transposition that leaves this mapping intact is editable.
    const meterKey = [
      signature,
      beats,
      type,
      length,
      ...scales.map((x) => approximateFraction(x).toString()),
    ].join("|");
    const shapes = Array.from({ length: options.voiceCount }, (_, part) => {
      const visible = atoms.flatMap((a) => {
        const lane = a.tones.filter((t) => t.voice === part + 1);
        return lane.length
          ? [
              approximateFraction(a.at).toString() +
                ":" +
                lane.map((t) => (t.grace ? "g" : t.mordent ? t.mordent : t.roll ? "a" : "n")).join(""),
            ]
          : [];
      });
      return meterKey + "|" + visible.join(",");
    });
    rows.push({
      atoms,
      scales,
      beat,
      length,
      beats,
      beatType: type,
      pickup,
      shapes,
      line,
      from: row.from,
      to: row.to,
    });
  }
  return { rows, diagnostics };
}

function readFifths(options: SlashScoreOptions, measure: number, offset: number) {
  let fifths = options.fifths;
  for (const mark of options.keyChanges ?? []) {
    if (mark.measure < measure || (mark.measure === measure && (mark.offset ?? 0) <= offset + EPS))
      fifths = mark.fifths;
  }
  return fifths;
}
export function sharedGridDiagnostics(text: string, options: SlashScoreOptions) {
  return readRows(text, options).diagnostics;
}
export function sharedGridSources(text: string, options: SlashScoreOptions): SlashPitchSource[] {
  return sourcesFromRows(readRows(text, options).rows);
}
function sourcesFromRows(rows: readonly ReadRow[]): SlashPitchSource[] {
  const result: SlashPitchSource[] = [];
  let event = 0;
  for (const row of rows)
    for (const atom of row.atoms) {
      for (const tone of atom.tones)
        if (tone.pitch !== null)
          result.push({
            from: tone.from,
            to: tone.to,
            markerFrom: tone.markerFrom,
            pitch: tone.pitch,
            grace: tone.grace,
            eventIndex: event,
            voiceIndex: tone.voice,
            markerCount: tone.from - tone.markerFrom,
          });
      event++;
    }
  return result;
}
export function readGridBinding(text: string): GridBinding | undefined {
  const footer = /^[ \t]*\/\/[ \t]*@jpeditor[ \t]+(\{[^\r\n]*\})[ \t]*$/m.exec(text);
  if (!footer) return;
  try {
    const grid = JSON.parse(footer[1]).rg;
    if (grid?.v === 1 && Array.isArray(grid.rows) && Array.isArray(grid.groups)) return grid;
  } catch {
    /* Typing an unfinished settings comment keeps the readable beat. */
  }
}
export function createGridBinding(text: string, score: Score, options: SlashScoreOptions, generated?: string): GridBinding {
  const plan = planRows(score, options);
  // Never attach timings from a Score to a row whose visible rhythm was
  // independently edited. Derive anchors from the same canonical projection
  // used for writing, then compare each voice with the actual document.
  const mappings = slashGridMappings(options);
  const [symbol, division] = Object.entries(mappings)[0] ?? [".", 16];
  const canonical = generated ?? scoreToSlashScore(
    score,
    options.kind,
    division,
    symbol,
    {
      ...options,
      bracketMode: options.bracketMode ?? "triplet",
      durationNotation: options,
    },
    options.voiceCount,
  );
  const expected = readRows(canonical, options).rows;
  const rows = text === canonical ? expected : readRows(text, options).rows;
  return {
    v: 1,
    groups: plan.groups,
    rows: rows.map((row, m) => ({
      shapes: row.shapes.map((shape, p) => (shape === expected[m]?.shapes[p] ? shape : "")),
      lanes: plan.rows[m]?.lanes ?? [],
    })),
  };
}

function fromTone(chord: Chord, pitch: number | null, fifths = chord.measure.key.fifths) {
  if (pitch === null) {
    const note = new Note(chord);
    note.rest = true;
    note.number = "0";
    return note;
  }
  const note = slashGridNote(chord, pitch, fifths);
  const tonic = MusicCommon.getBasePitch(MusicCommon.keyNameOfFifths(fifths));
  note.step = MusicCommon.jpToStep(note.number, tonic, fifths);
  const natural = MusicCommon.stepToPitch(note.step);
  note.alter = ((((pitch - natural + 6) % 12) + 12) % 12) - 6;
  note.octave = (pitch - natural - note.alter) / 12 - 1;
  return note;
}
function link(from: Note, to: Note) {
  from.tieStart = to.tieEnd = true;
  from.tieNext = to;
  to.tiePrev = from;
}
function readableLane(
  bar: Measure,
  row: ReadRow,
  voice: number,
  previous: Chord | undefined,
  keyAt: (offset: number) => number,
) {
  const groups = new Map<number, { numerator: number; denominator: number; chords: Chord[] }>();
  const lane = row.atoms
    .map((a) => ({ ...a, tones: a.tones.filter((t) => t.voice === voice) }))
    .filter((a) => a.tones.length && a.at < row.length - EPS);
  if (!lane.length || lane[0].at > EPS) {
    const chord = new Chord(bar);
    chord.position = new Fraction();
    chord.duration = approximateFraction(lane[0]?.at ?? row.length);
    if (
      previous &&
      !previous.rest &&
      previous.position.plus(previous.duration ?? new Fraction()).equals(previous.measure.duration)
    ) {
      for (const old of previous.notes.filter((n) => !n.rest)) {
        const note = fromTone(chord, old.pitch);
        chord.add(note);
        link(old, note);
      }
      chord.transparentContinuation = true;
    } else {
      chord.rest = true;
      chord.add(fromTone(chord, null));
    }
    slashGridSpelling(chord, chord.duration.toFloat());
    bar.add(chord);
  }
  for (const [i, cell] of lane.entries()) {
    const chord = new Chord(bar);
    chord.position = approximateFraction(cell.at);
    chord.duration = approximateFraction((lane[i + 1]?.at ?? row.length) - cell.at);
    chord.voice = 1;
    slashGridSpelling(chord, chord.duration.toFloat());
    const rolls = new Map<number, number[]>();
    for (const tone of cell.tones) {
      const note = fromTone(chord, tone.pitch, keyAt(cell.at));
      if (tone.mordent) chord.ornaments.push({ kind: tone.mordent });
      if (tone.grace) chord.graceNotes.push(note);
      else {
        chord.add(note);
        if (tone.roll !== undefined && tone.pitch !== null) {
          const r = rolls.get(tone.roll) ?? [];
          r.push(tone.pitch);
          rolls.set(tone.roll, r);
        }
      }
    }
    chord.rest = chord.notes.every((n) => n.rest);
    setChordArpeggioPitchGroups(chord, [...rolls.values()]);
    bar.add(chord);
    if (cell.tuplet && chord.notes.length) {
      const info = cell.tuplet;
      const group = groups.get(info.id) ?? {
        numerator: info.numerator,
        denominator: info.denominator,
        chords: [],
      };
      const writtenEnd = chord.position.plus(approximateFraction(cell.duration));
      const soundingEnd = chord.position.plus(chord.duration);
      if (writtenEnd.compareTo(soundingEnd) < 0) {
        chord.duration = writtenEnd.minus(chord.position);
        const tail = new Chord(bar);
        tail.position = writtenEnd;
        tail.duration = soundingEnd.minus(writtenEnd);
        tail.rest = chord.rest;
        for (const n of chord.notes) {
          const continued = fromTone(tail, n.rest ? null : n.pitch);
          if (!n.rest) link(n, continued);
          tail.add(continued);
        }
        tail.transparentContinuation = !tail.rest;
        slashGridSpelling(tail, tail.duration.toFloat());
        bar.add(tail);
      }
      slashGridSpelling(chord, (chord.duration.toFloat() * info.numerator) / info.denominator);
      group.chords.push(chord);
      groups.set(info.id, group);
    }
  }
  for (const { numerator, denominator, chords } of groups.values()) {
    const first = chords[0],
      last = chords[chords.length - 1];
    const tuplet = new Tuplet(first.notes[0], last.notes[0], numerator, denominator);
    for (const c of chords)
      for (const n of c.notes) {
        n.tuplet = tuplet;
        n.tupletBegin = c === first;
        n.tupletEnd = c === last;
      }
    tuplet.refreshTiming();
  }
}

const fractionString = (s: unknown): s is string =>
  typeof s === "string" && /^\d{1,12}(?:\/[1-9]\d{0,11})?$/.test(s);
function validLane(lane: GridChord[], row: ReadRow, voice: number, previous: Map<number, Chord[]>): boolean {
  if (!Array.isArray(lane)) return false;
  const tones = row.atoms.flatMap((a) => a.tones.filter((t) => t.voice === voice && !t.grace));
  const grace = row.atoms.flatMap((a) => a.tones.filter((t) => t.voice === voice && t.grace));
  const used = new Set<number>(),
    usedGrace = new Set<number>();
  let prevAt = -1;
  for (const [index, c] of lane.entries()) {
    if (!c || !fractionString(c.at) || !fractionString(c.len) || !Array.isArray(c.notes) || !c.notes.length)
      return false;
    const start = Fraction.fromString(c.at).toFloat(),
      len = Fraction.fromString(c.len).toFloat();
    if (start < prevAt - EPS || len <= 0 || start + len > row.length + EPS) return false;
    prevAt = start;
    for (const n of c.notes) {
      if (typeof n === "number") {
        if (n === -1) continue;
        if (!Number.isInteger(n) || !tones[n] || used.has(n)) return false;
        used.add(n);
      } else if (
        !Array.isArray(n) ||
        n.length !== 3 ||
        n.some((v) => !Number.isInteger(v) || v < 0) ||
        (n[0] === previous.size && (n[1] >= index || n[2] >= lane[n[1]].notes.length)) ||
        (n[0] !== previous.size && !previous.get(n[0])?.[n[1]]?.notes[n[2]])
      )
        return false;
    }
    if (
      c.grace &&
      (!Array.isArray(c.grace) || c.grace.some((i) => !Number.isInteger(i) || !grace[i] || usedGrace.has(i)))
    )
      return false;
    for (const i of c.grace ?? []) usedGrace.add(i);
  }
  return used.size === tones.length && usedGrace.size === grace.length;
}
export function sharedGridScore(text: string, options: SlashScoreOptions) {
  options = withSharedKeyChanges(options);
  const { rows, diagnostics } = readRows(text, options);
  if (!rows.length) throw new Error("没有找到斜杠谱小节；每个有效小节需单独一行并包含 / 分隔");
  const binding = readGridBinding(text);
  const score = new Score();
  score.keyMarks = (options.keyChanges ?? []).map(
    (mark) => new KeyMark(mark.measure, approximateFraction(mark.offset ?? 0), mark.fifths),
  );
  score.title = options.title || (options.kind === "keyboard" ? "键盘谱" : "数字谱");
  score.subtitle = options.subtitle;
  score.composer = options.composer;
  score.arranger = options.arranger;
  score.lyricist = options.lyricist;
  score.tempoBpm = options.tempoBpm;
  score.tempoBeatUnit = options.tempoBeatUnit ?? "quarter";
  score.instrumentName = options.voiceCount > 1 ? options.instrumentName || "钢琴" : "";
  score.piano = options.voiceCount === 2;
  score.ensemble = options.voiceCount > 2;
  score.openingMeterIsAuthoritative = true;
  for (let p = 0; p < options.voiceCount; p++) {
    const part = new Part();
    part.voiceIndex = p + 1;
    part.hand = score.piano ? (p === 0 ? "right" : "left") : null;
    part.instrumentName = score.instrumentName;
    score.parts.push(part);
    const exact = new Map<number, Chord[]>();
    const groups = new Map<number, Array<{ chord: Chord; shape: GridChord }>>();
    const slurs: Array<{ chord: Chord; to: [number, number] }> = [];
    let position = new Fraction();
    for (const [mi, row] of rows.entries()) {
      const measure = new Measure(mi);
      measure.position = position;
      position = position.plus(approximateFraction(row.length));
      measure.time.beats = row.beats;
      measure.time.beatType = row.beatType;
      measure.timeChange =
        mi > 0 && (rows[mi - 1].beats !== row.beats || rows[mi - 1].beatType !== row.beatType);
      const keyAt = (offset: number) => readFifths(options, mi, offset);
      measure.key.fifths = keyAt(0);
      measure.keyChange =
        mi > 0 && score.keyMarks.some((mark) => mark.measure === mi && mark.offset.equals(0));
      measure.pickup = row.pickup;
      measure.displayNumber = row.pickup ? null : mi + (rows[0].pickup ? 0 : 1);
      measure.newSystem =
        measure.displayNumber !== null && measure.displayNumber > 1 && (measure.displayNumber - 1) % 3 === 0;
      measure.timingMinimumDuration = approximateFraction(row.length);
      part.measures.push(measure);
      const saved = binding?.rows[mi];
      const lane = saved?.shapes?.[p] === row.shapes[p] ? saved?.lanes?.[p] : undefined;
      if (!lane || !validLane(lane, row, p + 1, exact)) {
        const prior = chordsOf(part.measures[mi - 1]);
        readableLane(measure, row, p + 1, prior[prior.length - 1], keyAt);
        exact.set(mi, []); // later exact ties may only reference a validated written chord
        continue;
      }
      const tones = row.atoms.flatMap((a) => a.tones.filter((t) => t.voice === p + 1));
      const main = tones.filter((t) => !t.grace),
        graces = tones.filter((t) => t.grace);
      const made: Chord[] = [];
      exact.set(mi, made);
      for (const shape of lane) {
        const c = new Chord(measure);
        c.position = Fraction.fromString(shape.at);
        const fifths = keyAt(c.position.toFloat());
        const tonic = MusicCommon.getBasePitch(MusicCommon.keyNameOfFifths(fifths));
        c.duration = Fraction.fromString(shape.len);
        c.beams = shape.beams;
        c.dot = shape.dot;
        c.beats = shape.beats;
        c.voice = shape.voice;
        c.fermata = !!shape.fermata;
        c.transparentContinuation = !!shape.transparent;
        c.generatedTimingContinuation = !!shape.generated;
        c.persistGeneratedContinuation = !!shape.persist;
        c.ornaments = (shape.ornaments ?? []).map((o) => ({ ...o }));
        for (const [i, ref] of shape.notes.entries()) {
          const old = Array.isArray(ref) ? exact.get(ref[0])![ref[1]].notes[ref[2]] : null;
          const pitch = old
            ? old.rest
              ? null
              : old.pitch
            : typeof ref === "number" && ref >= 0
              ? main[ref].pitch
              : null;
          const note = fromTone(c, pitch, fifths);
          if (old && !old.rest) {
            link(old, note);
            note.number = old.number;
            note.jpOctave = old.jpOctave;
            note.jpAlter = old.jpAlter;
          }
          const written = Array.isArray(shape.spell) && shape.spell[i];
          if (written && pitch !== null && /^[1-7]$/.test(written[0])) {
            const step = [0, 2, 4, 5, 7, 9, 11][Number(written[0]) - 1];
            const accidental = written[2] === "#" ? 1 : written[2] === "b" ? -1 : 0;
            if (tonic + step + written[1] * 12 + accidental === pitch) {
              note.number = written[0];
              note.jpOctave = written[1];
              note.jpAlter = written[2];
            }
          }
          c.add(note);
        }
        c.rest = c.notes.every((n) => n.rest);
        for (const g of shape.grace ?? []) c.graceNotes.push(fromTone(c, graces[g].pitch, fifths));
        if (Array.isArray(shape.roll))
          setChordArpeggioPitchGroups(
            c,
            shape.roll.map((set) => set.map((i) => c.notes[i]?.pitch).filter(Number.isFinite)),
          );
        if (shape.group !== undefined && binding?.groups[shape.group]) {
          const list = groups.get(shape.group) ?? [];
          list.push({ chord: c, shape });
          groups.set(shape.group, list);
        }
        if (shape.slur) slurs.push({ chord: c, to: shape.slur });
        measure.add(c);
        made.push(c);
      }
    }
    for (const [id, members] of groups) {
      const shape = binding!.groups[id],
        first = members[0],
        last = members[members.length - 1];
      if (!first.shape.start || !last.shape.end || !(shape.n >= 2 && shape.n <= 9 && shape.d > 0)) continue;
      const tuplet = new Tuplet(first.chord.notes[0], last.chord.notes[0], shape.n, shape.d, part);
      tuplet.partIndex = shape.part;
      tuplet.voiceIndex = shape.voice;
      tuplet.scope = shape.scope;
      tuplet.writtenUnit = fractionString(shape.unit) ? Fraction.fromString(shape.unit) : null;
      tuplet.binaryRestoreUnit = fractionString(shape.restore) ? Fraction.fromString(shape.restore) : null;
      for (const { chord, shape: member } of members)
        for (const n of chord.notes) {
          n.tuplet = tuplet;
          n.tupletBegin = !!member.start;
          n.tupletEnd = !!member.end;
        }
      tuplet.refreshTiming();
    }
    for (const { chord, to } of slurs) {
      const dst = exact.get(to[0])?.[to[1]];
      if (dst) {
        chord.slurStart = true;
        chord.slurEndChord = dst;
        dst.slurEnd = true;
      }
    }
  }
  return { score, diagnostics, rows, sources: sourcesFromRows(rows) };
}
