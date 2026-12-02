import { Fraction } from "../common/fraction";
import {
  Chord, Entry, Key, Note, Score, Time, Tuplet,
} from "../score/score";

/** Stable addresses and measure signatures for reusing a previous layout. */
export interface ScoreLayoutSnapshot {
  /** Exact signature for score-wide layout inputs; compare before measureKeys. */
  globalKey: string;
  /** Indexed like score.parts[part].measures[measure]. */
  measureKeys: string[][];
  /** Resolve old PageItem.data through new.models.get(old.modelKeys.get(data)). */
  modelKeys: Map<object, string>;
  models: Map<string, object>;
}

function measureAtAddress(address: string): string | null {
  const match = /^s\/p(\d+)\/m(\d+)(?:\/|$)/.exec(address);
  return match ? `${match[1]}/${match[2]}` : null;
}

function isLink(owner: unknown, key: string): boolean {
  return (owner instanceof Entry && key === "measure")
    || (owner instanceof Note && (key === "chord" || key === "tieNext" || key === "tiePrev"))
    || (owner instanceof Chord && key === "slurEndChord")
    || (owner instanceof Tuplet && (key === "first" || key === "last" || key === "part"));
}

export function buildScoreLayoutSnapshot(score: Score): ScoreLayoutSnapshot {
  const modelKeys = new Map<object, string>();
  const models = new Map<string, object>();
  const register = (model: object, address: string): void => {
    if (modelKeys.has(model)) return;
    modelKeys.set(model, address);
    models.set(address, model);
  };

  // Register just the model objects that layout can retain. Fractions and
  // collection wrappers are values: a shared Fraction must not become a
  // cross-measure dependency merely because it shares an instance.
  register(score, "s");
  score.parts.forEach((part, partIndex) => {
    const partAddress = `s/p${partIndex}`;
    register(part, partAddress);
    part.measures.forEach((measure, measureIndex) => {
      const measureAddress = `${partAddress}/m${measureIndex}`;
      register(measure, measureAddress);
      register(measure.key, `${measureAddress}/key`);
      register(measure.time, `${measureAddress}/time`);
      measure.entries.forEach((entry, entryIndex) => {
        const entryAddress = `${measureAddress}/e${entryIndex}`;
        register(entry, entryAddress);
        if (!(entry instanceof Chord)) return;
        entry.ornaments.forEach((ornament, index) => register(ornament,
          `${entryAddress}/o${index}`));
        for (const [listName, notes] of [
          ["n", entry.notes], ["g", entry.graceNotes],
        ] as const) {
          notes.forEach((note, noteIndex) => {
            const noteAddress = `${entryAddress}/${listName}${noteIndex}`;
            register(note, noteAddress);
            note.lyrics.forEach((lyric, lyricIndex) => register(lyric,
              `${noteAddress}/l${lyricIndex}`));
            if (note.tuplet) register(note.tuplet, `${noteAddress}/t`);
          });
        }
      });
    });
  });
  score.tempoMarks.forEach((mark, index) => register(mark, `s/tempo${index}`));
  score.keyMarks.forEach((mark, index) => register(mark, `s/key${index}`));
  score.textMarks.forEach((mark, index) => register(mark, `s/text${index}`));
  score.crossPartArpeggios.forEach((mark, index) => register(mark, `s/arpeggio${index}`));
  score.credit.forEach((credit, index) => register(credit, `s/credit${index}`));

  const omittedScoreFields = new Set([
    "parts", "tempoMarks", "keyMarks", "textMarks", "crossPartArpeggios",
    // Timing edits are source bookkeeping; the transformed chords are above.
    "noteTimingEdits",
  ]);

  function serialize(
    root: object,
    ownerMeasure: string | null = null,
    dependencies?: Set<string>,
    omitted?: ReadonlySet<string>,
  ): string {
    const seen = new Set<object>();
    const localSeen = new Map<object, number>();
    const localAddress = ownerMeasure === null ? null : modelKeys.get(root);
    const localPrefix = localAddress && localAddress + "/";
    // Resolve graph links once and let the native JSON writer handle the
    // many scalar note fields without calling a replacer for every digit.
    function project(value: unknown, owner?: object, key = ""): unknown {
      if (value === null || typeof value !== "object") return value;
      if (value instanceof Fraction || value instanceof Key || value instanceof Time) return value;
      const address = modelKeys.get(value);
      if (address) {
        if (address !== localAddress && !(localPrefix && address.startsWith(localPrefix))) {
          const targetMeasure = measureAtAddress(address);
          if (targetMeasure && targetMeasure !== ownerMeasure) {
            dependencies?.add(targetMeasure);
            return { $ref: address };
          }
        }
        if (isLink(owner, key) || seen.has(value)) return { $ref: address };
        seen.add(value);
      } else {
        // Detached tie/slur endpoints can still have circular back links.
        const localId = localSeen.get(value);
        if (localId !== undefined) return { $localRef: localId };
        localSeen.set(value, localSeen.size);
      }
      if (Array.isArray(value)) return value.map(item => project(item));
      if (value instanceof Set) return [...value].sort().map(item => project(item));
      if (value instanceof Map) return [...value].map(([k, v]) => [project(k), project(v)]);
      const fields = { ...value } as Record<string, unknown>;
      if (value instanceof Chord) delete fields.beamGroup;
      if (value === root && omitted) for (const field of omitted) delete fields[field];
      for (const field of Object.keys(fields)) {
        const item = fields[field];
        if (item !== null && typeof item === "object") fields[field] = project(item, value, field);
      }
      return fields;
    }
    return JSON.stringify(project(root));
  }

  const globalKey = serialize(score, null, undefined, omittedScoreFields)
    + serialize(score.tempoMarks) + serialize(score.keyMarks);
  const partSignatures = score.parts.map((part) => serialize(part, null, undefined, new Set(["measures"])));

  const textMarksByMeasure = new Map<number, Array<[number, string]>>();
  score.textMarks.forEach((mark, index) => {
    const list = textMarksByMeasure.get(mark.measure) ?? [];
    list.push([index, serialize(mark)]);
    textMarksByMeasure.set(mark.measure, list);
  });
  const arpeggiosByMeasure = new Map<number, Array<[number, string]>>();
  score.crossPartArpeggios.forEach((mark, index) => {
    const list = arpeggiosByMeasure.get(mark.measure) ?? [];
    list.push([index, serialize(mark)]);
    arpeggiosByMeasure.set(mark.measure, list);
  });

  const dependencies: Array<Array<Set<string>>> = [];
  const baseKeys = score.parts.map((part, partIndex) => part.measures.map((measure, measureIndex) => {
    const dep = new Set<string>();
    (dependencies[partIndex] ??= [])[measureIndex] = dep;
    return serialize(measure, `${partIndex}/${measureIndex}`, dep);
  }));
  const measureKeys = score.parts.map((part, partIndex) => part.measures.map((_measure, measureIndex) => {
    const related = [...dependencies[partIndex][measureIndex]].sort().map((target) => {
      const [targetPart, targetMeasure] = target.split("/").map(Number);
      return [target, baseKeys[targetPart]?.[targetMeasure] ?? "missing"];
    });
    // JSON escapes control characters. A raw NUL therefore separates these
    // exact component strings without quoting the entire measure a second time.
    return [partIndex, measureIndex, partSignatures[partIndex], baseKeys[partIndex][measureIndex],
      JSON.stringify(textMarksByMeasure.get(measureIndex) ?? []),
      JSON.stringify(arpeggiosByMeasure.get(measureIndex) ?? []),
      ...related.flat()].join("\0");
  }));

  return { globalKey, measureKeys, modelKeys, models };
}
