import { readTupletPrefix } from "./tuplet-ratio";
import { slashScoreSourceRows, type SlashGroupMode, type SlashScoreOptions } from "./index";

export interface SlashTextContainer {
  from: number;
  to: number;
  bodyFrom: number;
  bodyTo: number;
  mode: SlashGroupMode;
  row: number;
  group: number;
}

type RowContainer = Omit<SlashTextContainer, "row">;
type RowSyntax = { complete: boolean; containers: RowContainer[] };
type Modes = Record<string, { close: string; mode: SlashGroupMode }>;

function delimiterModes(options: SlashScoreOptions): Modes {
  return {
    "(": { close: ")", mode: options.parenMode ?? "chord" },
    "[": { close: "]", mode: options.bracketMode ?? "triplet" },
    "{": { close: "}", mode: options.braceMode },
    "<": { close: ">", mode: options.angleMode ?? "grace" },
    "|": { close: "|", mode: options.barMode ?? "none" },
  };
}

function scanRow(text: string, modes: Modes): RowSyntax {
  const containers: RowContainer[] = [];
  let complete = true;
  const stack: Array<{ from: number; bodyFrom: number; close: string; mode: SlashGroupMode; group: number }> = [];
  let group = 0;
  for (let index = 0; index < text.length;) {
    const character = text[index];
    const tag = character === "[" && /^\[(?:line|end)\s*\d+\s*\]/i.exec(text.slice(index));
    if (tag) { index += tag[0].length; continue; }
    if (character === ";" || character === "；"
      || text.startsWith("//", index) && index > 0 && /\s/.test(text[index - 1])) break;
    if (character === "/") {
      // The TXT grammar splits beat groups before reading containers.
      if (stack.length) complete = false;
      stack.length = 0;
      group++;
      index++;
      continue;
    }
    const token = character === "|" && text[index + 1] === "|" ? "||" : character;
    const top = stack[stack.length - 1];
    if (top && token === top.close) {
      stack.pop();
      containers.push({ from: top.from, to: index + token.length,
        bodyFrom: top.bodyFrom, bodyTo: index,
        mode: top.mode, group: top.group });
    } else if (modes[character] && !(character === "|" && modes[character].mode === "none")) {
      const spec = modes[character];
      const bodyFrom = index + token.length;
      const prefix = spec.mode === "triplet" ? readTupletPrefix(text, bodyFrom) : null;
      stack.push({ from: index, bodyFrom: prefix?.end ?? bodyFrom,
        close: token === "||" ? "||" : spec.close, mode: spec.mode, group });
    } else if (")]}>".includes(character)) {
      complete = false;
    }
    index += token.length;
  }
  if (stack.length) complete = false;
  return { complete, containers: containers.sort((a, b) => a.from - b.from || b.to - a.to) };
}

// Beat containers cannot span physical lines. Keep relative positions for the
// previous revision's rows so inserting an earlier line only rebases offsets.
let lastRows: { modeKey: string; rows: Map<string, RowSyntax> } | undefined;

/** Inspect only accepted music rows; prose, line tags and footer JSON are not
 * notation. An unfinished pair is a typing draft, never a committed rewrite. */
export function scanSlashTextSyntax(text: string, options: SlashScoreOptions, includeContainers = true): {
  complete: boolean;
  containers: SlashTextContainer[];
  rowCount: number;
} {
  const rows = slashScoreSourceRows(text, options.kind);
  const modes = delimiterModes(options);
  const modeKey = Object.values(modes).map(spec => spec.mode).join("/");
  const previous = lastRows?.modeKey === modeKey ? lastRows.rows : undefined;
  const current = new Map<string, RowSyntax>();
  const containers: SlashTextContainer[] = [];
  let complete = true;
  rows.forEach((row, rowIndex) => {
    const syntax = current.get(row.text) ?? previous?.get(row.text) ?? scanRow(row.text, modes);
    current.set(row.text, syntax);
    if (!syntax.complete) complete = false;
    if (includeContainers) for (const item of syntax.containers) {
      containers.push({ ...item, row: rowIndex, from: row.from + item.from, to: row.from + item.to,
        bodyFrom: row.from + item.bodyFrom, bodyTo: row.from + item.bodyTo });
    }
  });
  lastRows = { modeKey, rows: current };
  return { complete, containers, rowCount: rows.length };
}
