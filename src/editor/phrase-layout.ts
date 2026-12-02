import { StateEffect, type ChangeSpec } from "@codemirror/state";
import { invertedEffects } from "@codemirror/commands";
import { Chord, type Score } from "../score/score";
import { parseEditableDocument, type EditableDocumentParseResult } from "./document-parser";

export const phraseLayoutChange = StateEffect.define<boolean>();
export const phraseLayoutHistory = invertedEffects.of(transaction => transaction.effects.flatMap(effect =>
  effect.is(phraseLayoutChange) ? [phraseLayoutChange.of(!effect.value)] : []));

interface SectionRange { name: string; from: number; to: number; body: string }

function layoutSections(text: string): SectionRange[] {
  const headers = [...text.matchAll(/^\.[^\n]+/gm)];
  return headers.flatMap((header, index) => {
    const name = header[0].trim();
    if (!/^\.(?:voice(?:\..+)?|words)$/i.test(name)) return [];
    const from = header.index! + header[0].length;
    const to = headers[index + 1]?.index ?? text.length;
    return [{ name, from, to, body: text.slice(from, to) }];
  });
}

/** The writer may re-anchor lyrics along with voice breaks. Apply all affected sections together. */
export function phraseLayoutEdits(current: string, before: string, after: string):
  { changes: ChangeSpec[]; conflicts: string[]; verifyLyrics: boolean } {
  const live = layoutSections(current), source = layoutSections(before), target = layoutSections(after);
  const names = (sections: SectionRange[]): string => sections.map(section => section.name.toLowerCase()).join("\n");
  if (names(live) !== names(source) || names(target) !== names(source)) {
    return { changes: [], conflicts: [".Voice / .Words 段落结构"], verifyLyrics: false };
  }
  const changes: ChangeSpec[] = [], conflicts: string[] = [];
  source.forEach((section, i) => {
    if (section.body === target[i].body) return;
    const { name, from, to, body } = live[i];
    if (body !== section.body) conflicts.push(name);
    else changes.push({ from, to, insert: target[i].body });
  });
  const editedLyrics = live.some((section, i) => section.name.toLowerCase() === ".words" && section.body !== source[i].body);
  return { changes: conflicts.length ? [] : changes, conflicts, verifyLyrics: !conflicts.length && !!changes.length && editedLyrics };
}

/** JPW counts an interior line break as an extra lyric-anchor measure. A user's own
 * verse can move to a different note even when neither layout changes the .Words text. */
export function checkPhraseLyricPlacement(currentText: string, proposedText: string, liveScore?: Score): EditableDocumentParseResult | null {
  const lyricsByNote = (score: Score): string => JSON.stringify(score.parts[0].measures.flatMap(measure =>
    measure.entries.filter((entry): entry is Chord => entry instanceof Chord).map(chord => chord.notes[0]?.lyrics)));
  try {
    const original = liveScore ?? parseEditableDocument(currentText, "jpw", null)?.score;
    const proposed = parseEditableDocument(proposedText, "jpw", null);
    return proposed && original && lyricsByNote(original) === lyricsByNote(proposed.score) ? proposed : null;
  } catch {
    return null;
  }
}
