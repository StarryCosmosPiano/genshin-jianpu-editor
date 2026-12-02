export type SaveResult = { status: "success"; snapshot: SaveSnapshot }
  | { status: "exported"; snapshot: SaveSnapshot; method: "shared" | "downloaded" }
  | { status: "cancelled" } | { status: "failed"; error: string };

export interface SaveContent {
  text: string;
  format: string;
  options: unknown;
}

export interface SaveSnapshot {
  session: number;
  content: SaveContent;
  key: string;
}

function contentKey(content: SaveContent): string {
  // TXT settings are persisted in the source metadata. Parsed options may lag
  // behind a text edit and settle after Save; they are not additional bytes.
  return JSON.stringify({ format: content.format, text: content.text });
}

/** A save acknowledges the bytes captured for that write, never later edits. */
export class DocumentSaveSession {
  private session = 0;
  private baseline: Pick<SaveContent, "format" | "text"> | null = null;

  get generation(): number { return this.session; }

  /** A conversion can retire a file target without changing the undoable saved baseline. */
  invalidateWrites(): void { this.session++; }

  capture(content: SaveContent): SaveSnapshot {
    const copy = structuredClone(content);
    return { session: this.session, content: copy, key: contentKey(copy) };
  }

  begin(content: SaveContent, savedContent: SaveContent | null = content): void {
    this.session++;
    this.baseline = savedContent && { format: savedContent.format, text: savedContent.text };
  }

  isDirty(content: SaveContent): boolean {
    return this.baseline === null || this.baseline.format !== content.format || this.baseline.text !== content.text;
  }

  isCurrent(snapshot: SaveSnapshot): boolean { return snapshot.session === this.session; }

  acknowledge(snapshot: SaveSnapshot): boolean {
    if (!this.isCurrent(snapshot)) return false;
    // The key was captured before the asynchronous write. Decode it once
    // here so dirty checks can compare strings directly on every keystroke.
    this.baseline = JSON.parse(snapshot.key) as Pick<SaveContent, "format" | "text">;
    return true;
  }
}
