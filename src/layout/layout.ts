// Ported from mp/layout/layout.kt. Pure model + geometry; SVG emission lives in
// painter.ts. Skija Path/Canvas/Font replaced by GraphicPath command lists,
// the common geom types, and the Font abstraction (measurement via SVG/canvas).

import { Fraction } from "../common/fraction";
import { Point, Rect, Matrix33, newMatrix, Colors } from "../common/geom";
import { pathTightBounds } from "../common/measure";
import { Font } from "./font";
import { normalizeEngravingStyle, type EngravingStyle } from "./style";
import { staffBraceSegments } from "./brace";
import { buildRhythmGrid } from "./rhythm-grid";
import { RHYTHM_GUIDE_STYLE, rhythmGuideStrokeWidth, rhythmGuideTickHeight } from "./rhythm-guide-style";
import {
  buildMeasureLayout,
  packMeasureSystems,
  type MeasureLayout as HorizontalMeasureLayout,
  type RhythmColumnKind,
  type RhythmItem,
} from "./horizontal";
import { MetaData, GlyphCodes } from "../smufl/smufl";
import * as S from "../score/score";
import { chordArpeggioNoteGroups } from "../score/arpeggio";
import { buildScoreLayoutSnapshot, type ScoreLayoutSnapshot } from "./score-layout-snapshot";
import { headerFontSize, type HeaderTypography, type HeaderTextField } from "../score/header-typography";

function getOrNull<T>(arr: T[], i: number): T | null {
  return i >= 0 && i < arr.length ? arr[i] : null;
}

function continuationColor(color: number, continuation: boolean): number {
  if (!continuation) return color;
  const alpha = (color >>> 24) & 0xff;
  const fade = (channel: number) => Math.round(channel + (255 - channel) * 0.58);
  const red = fade((color >>> 16) & 0xff);
  const green = fade((color >>> 8) & 0xff);
  const blue = fade(color & 0xff);
  return ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
}

function fadeTiedContinuation(chord: S.Chord, options: LayoutOptions, note?: S.Note): boolean {
  if (!options.engravingStyle.tieContinuationGray) return false;
  if (chord.transparentContinuation) return true;
  if (note) return note.tieEnd && note.tiePrev !== null;
  return chord.notes.some((item) => item.tieEnd && item.tiePrev !== null);
}

export function pointRotate(p: Point, cos: number, sin: number): Point {
  return p.rotate(cos, sin);
}

// ---------------- PageItem hierarchy ----------------

export class PageItem {
  parent: PageItem | null = null;
  children: PageItem[] = [];
  _width = 0;
  _height = 0;
  matrix: Matrix33 = newMatrix();
  classes = new Set<string>();
  data: unknown = null;
  _selected = false;
  selectable = false;
  /** Decorative annotations may draw outside their owner without changing flow/pagination. */
  affectsLayout = true;

  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    this._selected = v;
  }

  get bound(): Rect {
    return new Rect(0, 0, this.width, this.height);
  }

  changeColor(clr: number): void {
    for (const it of this.children) it.changeColor(clr);
    if (this instanceof TextFrame) {
      this.color = clr;
    } else if (this instanceof GraphicLine) {
      this.strokeColor = clr;
    } else if (this instanceof GraphicPath) {
      if (this.stroke) this.strokeColor = clr;
      if (this.fill) this.fillColor = clr;
    }
  }

  pos(root: PageItem | null): Point {
    let loc = new Point(this.x, this.y);
    if (this.parent === root) return loc;
    const pp = this.parent!.pos(root);
    loc = loc.offset(pp);
    return loc;
  }

  get x(): number {
    return this.matrix.translateX;
  }
  set x(v: number) {
    this.matrix.translateX = v;
  }
  get y(): number {
    return this.matrix.translateY;
  }
  set y(v: number) {
    this.matrix.translateY = v;
  }
  get width(): number {
    return this._width;
  }
  set width(v: number) {
    this._width = v;
  }
  get height(): number {
    return this._height;
  }
  set height(v: number) {
    this._height = v;
  }

  get childrenBound(): Rect {
    let r = new Rect();
    for (const ch of this.children) {
      if (!ch.affectsLayout) continue;
      let rr = ch instanceof Group ? ch.childrenBound : ch.bound;
      rr = rr.offset(ch.x, ch.y);
      r = r.union(rr);
    }
    return r;
  }

  update(): void {
    let r = new Rect();
    for (const ch of this.children) {
      ch.update();
      if (!ch.affectsLayout) continue;
      let rr1 = ch.bound;
      rr1 = rr1.offset(ch.x, ch.y);
      r = r.union(rr1);
    }
    this.width = r.right;
    this.height = r.bottom;
  }

  add(pageItem: PageItem): void {
    this.children.push(pageItem);
    pageItem.parent = this;
  }
}

/** A non-visual score input hit region aligned to one rendered measure. */
export interface RhythmInputSpan {
  pageIndex: number;
  partIndexes: number[];
  measureIndex: number;
  xStart: number;
  xEnd: number;
  yTop: number;
  yBottom: number;
  division: number;
  /** Exact rendered rhythm anchors, in local quarter-note units. */
  anchors?: Array<{ tick: number; x: number }>;
  /** Every editable rhythm-guide tick, using the exact x coordinate drawn by
   * the ruler. Empty cells must snap to these rather than re-interpolating
   * from sparse note anchors. */
  gridAnchors?: Array<{ tick: number; x: number; muted?: boolean }>;
  /** Real member columns for explicit tuplets.  Unlike `gridAnchors`, these
   * positions are not binary subdivisions.  Input-mode hit testing uses the
   * enclosing range to keep mouse clicks on the three actual 3:2 cells. */
  tupletGroups?: Array<{
    partIndex: number;
    startTick: number;
    endTick: number;
    startX: number;
    endX: number;
    anchors: Array<{ tick: number; x: number }>;
  }>;
  /** Exact rendered row rectangles for each source part. */
  partRows?: Array<{ partIndex: number; yTop: number; yBottom: number }>;
  /** Owning rendered system; read-only convenience for picking clients. */
  owner?: PageItem;
}

export type PathSeg = { op: "M" | "L" | "C" | "Z"; pts: number[] };

export class GraphicPath extends PageItem {
  segs: PathSeg[] = [];
  strokeWidth = 1;
  strokeColor = 0;
  fillColor = 0;
  stroke = false;
  fill = false;

  get d(): string {
    let s = "";
    for (const seg of this.segs) {
      if (seg.op === "Z") s += "Z";
      else s += `${seg.op}${seg.pts.join(" ")} `;
    }
    return s.trim();
  }

  override update(): void {
    const bnd = this.computeTightBounds();
    this.width = bnd.width;
    this.height = bnd.height;
    this.x += bnd.left;
    this.y += bnd.top;
    this.offset(-bnd.left, -bnd.top);
  }

  offset(dx: number, dy: number): void {
    for (const seg of this.segs) {
      for (let i = 0; i < seg.pts.length; i += 2) {
        seg.pts[i] += dx;
        seg.pts[i + 1] += dy;
      }
    }
  }
  moveTo(x: number | Point, y = 0): void {
    if (x instanceof Point) this.segs.push({ op: "M", pts: [x.x, x.y] });
    else this.segs.push({ op: "M", pts: [x, y] });
  }
  lineTo(x: number | Point, y = 0): void {
    if (x instanceof Point) this.segs.push({ op: "L", pts: [x.x, x.y] });
    else this.segs.push({ op: "L", pts: [x, y] });
  }
  cubicTo(p1: Point, p2: Point, p3: Point): void;
  cubicTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void;
  cubicTo(
    a: number | Point,
    b?: number | Point,
    c?: number | Point,
    d?: number,
    e?: number,
    f?: number,
  ): void {
    if (a instanceof Point) {
      const p1 = a, p2 = b as Point, p3 = c as Point;
      this.segs.push({ op: "C", pts: [p1.x, p1.y, p2.x, p2.y, p3.x, p3.y] });
    } else {
      this.segs.push({ op: "C", pts: [a, b as number, c as number, d!, e!, f!] });
    }
  }
  computeTightBounds(): Rect {
    if (this.segs.length === 0) return new Rect();
    return pathTightBounds(this.d);
  }
  close(): void {
    this.segs.push({ op: "Z", pts: [] });
  }
}

export class Group extends PageItem {
  private retainedBounds: Rect | null = null;
  /** Emergency fit for a complete overwide system; ordinary systems stay at 1. */
  fitScale = 1;

  /** A reused completed system may move as a whole during pagination, but
   * its already normalized descendants need no further geometry updates. */
  retainGeometry(): void {
    this.retainedBounds ??= super.childrenBound;
  }

  override get childrenBound(): Rect {
    return this.retainedBounds ?? super.childrenBound;
  }
  get minY(): number | null {
    const children = this.children.filter((child) => child.affectsLayout);
    if (children.length === 0) return null;
    return children.reduce((m, c) => (c.y < m.y ? c : m)).y;
  }
  get minX(): number | null {
    const children = this.children.filter((child) => child.affectsLayout);
    if (children.length === 0) return null;
    return children.reduce((m, c) => (c.x < m.x ? c : m)).x;
  }
  get maxX(): number | null {
    const children = this.children.filter((child) => child.affectsLayout);
    if (children.length === 0) return null;
    const it = children.reduce((m, c) => (c.x + c.width > m.x + m.width ? c : m));
    return it.x + it.width;
  }
  get maxY(): number | null {
    const children = this.children.filter((child) => child.affectsLayout);
    if (children.length === 0) return null;
    const it = children.reduce((m, c) => (c.y + c.height > m.y + m.height ? c : m));
    return it.y + it.height;
  }

  normalizeX(): void {
    if (this.children.length === 0) return;
    const mx = this.minX;
    if (mx === null) return;
    for (const it of this.children) it.x -= mx;
    this.x += mx;
  }
  normalizeY(): void {
    if (this.children.length === 0) return;
    const mx = this.minY;
    if (mx === null) return;
    for (const it of this.children) it.y -= mx;
    this.y += mx;
  }

  override update(): void {
    if (this.retainedBounds) return;
    for (const it of this.children) it.update();
    const bnd = this.childrenBound;
    for (const it of this.children) {
      it.x -= bnd.left;
      it.y -= bnd.top;
    }
    this.x += bnd.left;
    this.y += bnd.top;
    this.width = bnd.width;
    this.height = bnd.height;
  }
}

export class TextFrame extends PageItem {
  text = "";
  color = Colors.black;
  strokeColor = Colors.black;
  strokeWidth = 0;
  nonScalingStroke = false;
  font!: Font;
  previous: TextFrame | null = null;
  next: TextFrame | null = null;

  measureText(beg = 0, len = -1): number {
    const str = len < 0 ? this.text.substring(beg) : this.text.substring(beg, beg + len);
    return this.font.measureText(str);
  }

  override get bound(): Rect {
    const fm = this.font.metrics;
    return new Rect(0, fm.ascent, this.width, fm.descent);
  }

  override update(): void {
    this.width = this.measureText();
    this.height = this.font.size;
  }
}

export class GraphicLine extends PageItem {
  p0 = new Point();
  p1 = new Point();
  strokeWidth = 1;
  strokeColor = 0;

  override update(): void {
    this.y += this.p0.y;
    this.x += this.p0.x;
    this.p1 = this.p1.offset(-this.p0.x, -this.p0.y);
    this.p0 = new Point(0, 0);
    this.width = Math.abs(this.p1.x);
    this.height = Math.abs(this.p1.y);
    if (this.p0.x === this.p1.x) this.width = this.strokeWidth;
    if (this.p0.y === this.p1.y) this.height = this.strokeWidth;
  }
}

export class SmuflText extends TextFrame {
  asPath = false;
  meta: MetaData;
  constructor(options: LayoutOptions) {
    super();
    this.meta = options.smuflMeta;
    this.font = options.smuflFont;
  }
  override get bound(): Rect {
    const first = this.text[0];
    const box = this.meta.getBBox(first);
    if (!box) throw new Error("no smufl bbox");
    const dy1 = (box.bBoxNE[1] * this.font.size) / 4;
    const dy2 = (box.bBoxSW[1] * this.font.size) / 4;
    const l = (box.bBoxSW[0] * this.font.size) / 4;
    const r = (box.bBoxNE[0] * this.font.size) / 4;
    return new Rect(l, dy2, r, dy1);
  }
}

export class JpOctaveDot extends GraphicPath {
  owner: JpNumber | null = null;

  constructor(radius: number, color: number) {
    super();
    this.selectable = true;
    this.fill = true;
    this.fillColor = color;
    const d = radius * 2;
    const k = radius * 0.5522847498;
    this.moveTo(d, radius);
    this.cubicTo(d, radius + k, radius + k, d, radius, d);
    this.cubicTo(radius - k, d, 0, radius + k, 0, radius);
    this.cubicTo(0, radius - k, radius - k, 0, radius, 0);
    this.cubicTo(radius + k, 0, d, radius - k, d, radius);
    this.close();
  }
}

export class JpNumber extends TextFrame {
  constructor() {
    super();
    this.selectable = true;
  }
  get left(): number {
    return this.measureText(0, 1) / 2;
  }
  get right(): number {
    return this.measureText(0, 1) / 2 + this.measureText(1);
  }
  get cx(): number {
    return this.measureText(0, 1) / 2;
  }
  get numberPos(): number {
    let end = this.text.length;
    while (end > 0 && this.text[end - 1] === "·") end--;
    return this.measureText(0, end);
  }
  override get bound(): Rect {
    const bnd = LayoutOptions.charBound(this.font, this.text[0]);
    return new Rect(0, bnd.top, this.width, bnd.bottom);
  }
}

export class Lyric extends TextFrame {
  _widths = [0, 0, 0];
  constructor() {
    super();
    this.selectable = true;
  }
  get left(): number {
    return this._widths[0] + this._widths[1] / 2;
  }
  get right(): number {
    return this._widths[1] / 2 + this._widths[2];
  }
  override update(): void {
    let sl = "", sc = "", sr = "";
    if (this.text.length === 1) {
      sc = this.text;
    } else {
      const punct = "1234567890.,;'\"!?。：，；！？“”｡､";
      let pos = 0;
      while (pos < this.text.length) {
        const c = this.text[pos];
        if (punct.includes(c)) sl += c;
        else break;
        pos++;
      }
      while (pos < this.text.length) {
        const c = this.text[pos];
        if (!punct.includes(c)) sc += c;
        else break;
        pos++;
      }
      sr = this.text.substring(pos);
    }
    this._widths[0] = this.measureText(0, sl.length);
    this._widths[1] = this.measureText(sl.length, sc.length);
    this._widths[2] = this.measureText(sl.length + sc.length, sr.length);
    this.width = this._widths[0] + this._widths[1] + this._widths[2];
    this.height = this.font.size;
  }
}

export abstract class SlurTieBase extends Group {
  static calcSlurPoints(pl: Point, pr: Point, musicScale = 1): [Point, Point, number] {
    const xr = pr.x, xl = pl.x, yr = pr.y, yl = pl.y;
    const dx = xr - xl, dy = yr - yl;
    const square = dx * dx + dy * dy;
    const dist = Math.sqrt(square);
    const theta = Math.atan2(dy, dx);
    const cos = Math.cos(-theta);
    const sin = Math.sin(-theta);
    // Evaluate the slur in music units to preserve its minimum bow at every scale.
    const musicDist = dist / musicScale;
    const xlen = Math.min(musicDist * 0.04 + 10, musicDist * 0.25) * musicScale;
    const naturalSag = Math.log10(Math.max(musicDist, 1)) * 17 - 16;
    const minimumSag = Math.min(6, Math.max(4, musicDist * 0.16));
    const h = -Math.max(minimumSag, naturalSag) * musicScale;
    const p1 = new Point(xlen, h).rotate(cos, sin).offset(xl, yl);
    const p2 = new Point(dist - xlen, h).rotate(cos, sin).offset(xl, yl);
    return [p1, p2, cos];
  }

  protected abstract drawCurve(path: GraphicPath, pl: Point, pr: Point, thickness: number, musicScale: number): void;

  init(pl: Point, pr: Point, thickness: number, clr: number, musicScale = 1): void {
    const obj = new GraphicPath();
    obj.fill = true;
    obj.stroke = true;
    obj.strokeWidth = musicScale;
    obj.strokeColor = clr;
    obj.fillColor = clr;
    this.drawCurve(obj, pl, pr, thickness, musicScale);
    obj.close();

    const box = obj.computeTightBounds();
    obj.offset(-box.left, -box.top);
    obj.x = 0;
    obj.y = 0;
    obj.width = box.width;
    obj.height = box.height;

    this.add(obj);
    this.x = box.left;
    this.y = box.top;
    this.width = box.width;
    this.height = box.height;
  }
}

type TieFragment = "incoming" | "outgoing";

export class Tie extends SlurTieBase {
  constructor(private readonly fragment?: TieFragment) { super(); }

  protected drawCurve(path: GraphicPath, pl: Point, pr: Point, thickness: number, musicScale: number): void {
    const dx = pr.x - pl.x, dy = pr.y - pl.y;
    const span = Math.hypot(dx, dy);
    if (span < 1e-6) { path.moveTo(pl); return; }
    const halfSpan = this.fragment ? span : span / 2;
    const rise = Math.min(10 * musicScale, Math.max(3.25 * musicScale, halfSpan * 0.55));
    const band = Math.min(thickness / 3, rise * 0.3);
    const point = (along: number, above: number) =>
      new Point(pl.x + (dx * along + dy * above) / span, pl.y + (dy * along - dx * above) / span);

    // Each shoulder meets the level crown tangentially. A system break
    // bisects that crown, keeping the cut edge at its full ribbon thickness.
    const contour = (from: number, to: number, h: number, startTip: boolean, endTip: boolean) => {
      const shoulder = Math.sign(to - from) * halfSpan * 0.72;
      if (startTip) {
        path.cubicTo(point(from + shoulder * 0.08, h * 0.55),
          point(from + shoulder * 0.4, h), point(from + shoulder, h));
      }
      path.lineTo(point(endTip ? to - shoulder : to, h));
      if (endTip) {
        path.cubicTo(point(to - shoulder * 0.4, h),
          point(to - shoulder * 0.08, h * 0.55), point(to, 0));
      }
    };
    const leftTip = this.fragment !== "incoming", rightTip = this.fragment !== "outgoing";
    path.moveTo(point(0, leftTip ? 0 : rise));
    contour(0, span, rise, leftTip, rightTip);
    if (!rightTip) path.lineTo(point(span, rise - band));
    contour(span, 0, rise - band, rightTip, leftTip);
  }
}

export class Slur extends SlurTieBase {
  protected drawCurve(path: GraphicPath, pl: Point, pr: Point, thickness: number, musicScale: number): void {
    const [p1, p2, cos] = SlurTieBase.calcSlurPoints(pl, pr, musicScale);
    const lw0 = thickness / cos;
    path.moveTo(pl);
    path.cubicTo(p1, p2, pr);
    path.cubicTo(p2.offset(0, lw0 / 2), p1.offset(lw0 / 2, 0), pl);
  }
}

/** Fit a completed system by scaling its measured geometry, not only its SVG.
 * Keeping the PageItem coordinates and font metrics physical also keeps note
 * picking, playback highlights and the rhythm input grid aligned. The source
 * Score and the user's document-wide engraving preferences are untouched. */
export function fitSystemToWidth(group: Group, availableWidth: number): void {
  if (!Number.isFinite(availableWidth) || availableWidth <= 1) return;
  // Normal justified systems can extend by a final barline's ink width.
  // Keep that sub-point stroke allowance from shrinking ordinary notation.
  if (group.width <= availableWidth + 1) return;
  const scaleGeometry = (item: PageItem, factor: number, move: boolean): void => {
    if (move) { item.x *= factor; item.y *= factor; }
    item.width *= factor;
    item.height *= factor;
    if (item instanceof TextFrame) {
      item.font = item.font.scaled(factor);
      item.strokeWidth *= factor;
    } else if (item instanceof GraphicLine) {
      item.p0 = new Point(item.p0.x * factor, item.p0.y * factor);
      item.p1 = new Point(item.p1.x * factor, item.p1.y * factor);
      item.strokeWidth *= factor;
    } else if (item instanceof GraphicPath) {
      item.segs = item.segs.map(segment => ({ ...segment, pts: segment.pts.map(value => value * factor) }));
      item.strokeWidth *= factor;
    }
    for (const child of item.children) scaleGeometry(child, factor, true);
  };
  // Remeasure text with the same browser engine after changing its point size.
  // A small physical inset also leaves room for the final barline's stroke.
  for (let attempt = 0; attempt < 4 && group.width > availableWidth; attempt++) {
    const factor = (availableWidth - 1) / group.width;
    scaleGeometry(group, factor, false);
    group.fitScale *= factor;
    group.update();
  }
  group.classes.add('width-fitted-system');
}

// ---------------- Entry hierarchy ----------------

export abstract class Entry {
  group = new Group();
  selected = false;
  line!: Line;
  /** Shared rhythmic anchor used to align right/left-hand piano entries. */
  syncMeasure = -1;
  /** Original score measure index, independent of repeat-flow position. */
  syncSourceMeasure = -1;
  syncTick = new Fraction(0);
  syncOrder = 0;
  syncBeats = 4;
  syncBeatType = 4;
  syncPickup = false;
  syncDisplayNumber: number | null = null;
  /** Original Score part index used when building input hit spans. */
  sourcePartIndex = 0;
  /** Instrument-group index used to keep ensemble hit spans per instrument. */
  sourceGroupIndex = 0;
  constructor() {
    this.group.classes.add("entry");
  }
  update(): void {
    this.group.update();
  }
  abstract entryItem(): PageItem | null;
  entryWidth(): number {
    return this.entryItem()?.width ?? 0;
  }
}

export class KeySig extends Entry {
  /** Original score measure used by the editor when this signature is picked. */
  sourceMeasureIndex = -1;
  constructor(key: S.Key, opt: LayoutOptions) {
    super();
    this.group.classes.add("key-signature-entry");
    const names = ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"];
    const name = names[key.fifths + 7];
    const tf = new TextFrame();
    tf.color = opt.color;
    tf.y = -opt.numberSize;
    tf.text = `1=${name}`;
    tf.font = opt.lrcFont.scaled(0.6);
    const w = tf.measureText();
    tf.x = -w / 2;
    this.group.add(tf);
    this.group.data = this;
  }
  entryItem(): PageItem | null {
    return null;
  }
  override entryWidth(): number {
    return 0;
  }
}

/** A local text instruction anchored to a rhythmic position. */
export class ScoreTextEntry extends Entry {
  readonly frame: TextFrame;
  constructor(mark: S.ScoreTextMark, opt: LayoutOptions) {
    super();
    this.group.classes.add("score-text-annotation");
    this.group.data = mark;
    this.frame = new TextFrame();
    this.frame.classes.add("score-text-frame");
    this.frame.text = mark.text;
    this.frame.font = opt.lrcFont.scaled(0.55);
    this.frame.color = opt.color;
    this.frame.update();
    // Leave a dedicated tier for local key/tempo marks at the same cursor;
    // otherwise a user text mark could cover the `1=X` label completely.
    this.frame.y = mark.placement === "below" ? opt.numberSize * 0.8 : -opt.numberSize * 2.05;
    this.frame.x = mark.placement === "right" ? 0 : -this.frame.width / 2;
    this.group.add(this.frame);
  }
  entryItem(): PageItem | null { return this.frame; }
  override entryWidth(): number { return 0; }
}

export class TimeSig extends Entry {
  /** Original score measure used by the editor when this signature is picked. */
  sourceMeasureIndex = -1;
  hline!: GraphicLine;
  width = 0;
  beats: number;
  beatType: number;
  constructor(beats: number, beatType: number, opt: LayoutOptions) {
    super();
    this.beats = beats;
    this.beatType = beatType;
    this.layout(opt);
    this.group.data = this;
  }
  static fromTime(t: S.Time, opt: LayoutOptions): TimeSig {
    return new TimeSig(t.beats, t.beatType, opt);
  }
  entryItem(): PageItem | null {
    return this.hline;
  }
  override entryWidth(): number {
    return this.width;
  }
  layout(opt: LayoutOptions): void {
    const top = (-opt.numberSize * 23) / 28;
    const bot = (opt.numberSize * 5) / 28;
    const cy = (bot + top) / 2;
    const font = opt.numberFont.withBold().makeWithSize(opt.numberSize * 0.75);
    const tf1 = new TextFrame();
    tf1.color = opt.color;
    tf1.font = font;
    tf1.text = String(this.beats);
    const w1 = tf1.measureText();
    const tf2 = new TextFrame();
    tf2.font = font;
    tf2.color = opt.color;
    tf2.text = String(this.beatType);
    const w2 = tf2.measureText();
    this.width = Math.max(w1, w2);
    const ln = new GraphicLine();
    ln.strokeWidth = opt.musicLength(1.5);
    ln.strokeColor = opt.color;
    const y = cy - ln.strokeWidth / 2;
    ln.p0 = new Point(0, y);
    ln.p1 = new Point(this.width, y);
    tf1.y = y - opt.numberSize * 0.1;
    tf1.x = (this.width - w1) / 2;
    tf2.y = y + opt.numberSize * 0.625;
    tf2.x = (this.width - w2) / 2;
    this.hline = ln;
    this.group.add(tf1);
    this.group.add(tf2);
    this.group.add(ln);
  }
}

export class NoteEntry extends Entry {
  chord!: S.Chord;
  verse = 0; // repeat pass / lyric verse this rendered entry belongs to
  lrc: Lyric | null = null;
  number: JpNumber | null = null;
  numbers: JpNumber[] = [];
  accidental: TextFrame | null = null;
  beams = 0;
  octaveDot: JpOctaveDot[] = [];
  notations: SmuflText[] = [];
  /** Selectable visual group for each non-metrical grace note. */
  graceItems = new Map<S.Note, Group>();
  private rowYs: number[] = [];

  constructor() {
    super();
    this.group.data = this;
  }
  get jpOctave(): number {
    return this.chord.notes[0].jpOctave;
  }
  get numberPos(): number {
    return this.number!.numberPos;
  }
  addAccidental(tf: TextFrame): void {
    this.accidental = tf;
    this.group.add(tf);
  }
  add(item: JpNumber | Lyric): void {
    if (item instanceof JpNumber) {
      if (this.number === null) this.number = item;
      this.numbers.push(item);
      this.group.add(item);
    } else {
      this.lrc = item;
      this.group.add(item);
    }
  }
  get left(): number {
    return this.number !== null ? this.number.left : 0;
  }
  get cx(): number {
    return this.number!.x + this.number!.cx;
  }
  get right(): number {
    return this.number?.right ?? 0;
  }
  entryItem(): TextFrame | null {
    return this.number;
  }
  get beginOfSlurTied(): boolean {
    if (this.chord.slurStart) return true;
    if (this.chord.notes.some((note) => note.tieStart)) return true;
    return false;
  }
  get endOfSlurTied(): boolean {
    if (this.chord.slurEnd) return true;
    if (this.chord.notes.some((note) => note.tieEnd)) return true;
    return false;
  }

  private static noteText(nt: S.Note): string {
    return nt.displayText ?? nt.number;
  }

  private static noteOctave(nt: S.Note): number {
    return nt.displayOctave ?? nt.jpOctave;
  }

  private static noteAlter(nt: S.Note): string {
    return nt.displayAlter ?? nt.jpAlter;
  }

  private static noteBaselineOffset(nt: S.Note, opt: LayoutOptions): number {
    // Q has a deep descender, so its uppercase body appears higher than the
    // surrounding keyboard letters on a shared typographic baseline.
    return NoteEntry.noteText(nt).substring(0, 1) === "Q"
      ? opt.numberSize * 0.05
      : 0;
  }

  private static noteTop(nt: S.Note, opt: LayoutOptions): number {
    const octave = NoteEntry.noteOctave(nt);
    const numberTop = opt.numberBound(NoteEntry.noteText(nt) || "1").top
      + NoteEntry.noteBaselineOffset(nt, opt);
    if (octave <= 0) return numberTop;
    const diameter = opt.octaveDotDiameter();
    const gap = opt.octaveDotGap();
    return numberTop - gap - octave * diameter - (octave - 1) * gap;
  }

  private static noteBottom(
    nt: S.Note,
    ch: S.Chord,
    opt: LayoutOptions,
    includeBeams = true,
  ): number {
    const octave = NoteEntry.noteOctave(nt);
    const numberBottom = opt.numberBound(NoteEntry.noteText(nt) || "1").bottom
      + NoteEntry.noteBaselineOffset(nt, opt);
    const rhythmicBottom = includeBeams
      ? Math.max(numberBottom, ch.beams * opt.jpBeamDist)
      : numberBottom;
    if (octave >= 0) return rhythmicBottom;
    const diameter = opt.octaveDotDiameter();
    const gap = opt.octaveDotGap();
    const count = -octave;
    return rhythmicBottom + gap + count * diameter + (count - 1) * gap;
  }

  /** Bottom chord tone stays on the rhythmic baseline; upper tones grow upward. */
  private static chordRowYs(notes: S.Note[], ch: S.Chord, opt: LayoutOptions): number[] {
    if (notes.length === 0) return [];
    // Build the visual stack in pitch order, then map the resulting y values
    // back to the original note indexes.  The model order carries voice/tie
    // identity and must not be mutated merely because we are laying it out.
    const order = notes.map((note, index) => ({ note, index }))
      .sort((left, right) => right.note.pitch - left.note.pitch || left.index - right.index);
    const rows = [0];
    const baseGap = opt.numberSize * opt.engravingStyle.chordRowGap;
    // Keep an independently adjustable blank band between an octave dot and
    // the neighbouring chord tone.  The dot-to-owner gap stays small, while
    // this band makes it visually unambiguous which row owns the dot.
    const clearance = opt.numberSize * 0.12 * opt.engravingStyle.octaveDotClearance;
    for (let i = 1; i < notes.length; i++) {
      // Reduction beams belong to the bottom rhythmic baseline, not to every
      // upper chord row. Including them here made a tied chord change height
      // when its duration was split differently on the other side of a barline.
      const occupied = NoteEntry.noteBottom(order[i - 1].note, ch, opt, false)
        - NoteEntry.noteTop(order[i].note, opt)
        + clearance;
      rows.push(rows[i - 1] + Math.max(baseGap, occupied));
    }
    const bottomBaseline = rows[rows.length - 1];
    const result = new Array<number>(notes.length).fill(0);
    for (let i = 0; i < order.length; i++) {
      result[order[i].index] = rows[i] - bottomBaseline;
    }
    return result;
  }

  entryTop(opt: LayoutOptions): number {
    const bnd = opt.numberBound("1");
    if (this.numbers.length !== this.chord.notes.length) return bnd.top - opt.numberSize / 8;
    let ypos = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.chord.notes.length; i++) {
      const nt = this.chord.notes[i];
      const top = (this.rowYs[i] ?? 0) + NoteEntry.noteTop(nt, opt);
      ypos = Math.min(ypos, top);
    }
    if (!Number.isFinite(ypos)) ypos = bnd.top;
    return ypos - opt.numberSize / 8;
  }
  entryBottom(options: LayoutOptions): number {
    if (this.numbers.length !== this.chord.notes.length) {
      return Math.max(options.numberBound("1").bottom, this.chord.beams * options.jpBeamDist);
    }
    let y = this.chord.beams * options.jpBeamDist;
    for (let i = 0; i < this.chord.notes.length; i++) {
      const nt = this.chord.notes[i];
      const bottom = (this.rowYs[i] ?? 0) + NoteEntry.noteBottom(
        nt,
        this.chord,
        options,
        true,
      );
      y = Math.max(y, bottom);
    }
    return y;
  }

  static addAccidental(
    it: JpNumber,
    options: LayoutOptions,
    nt: S.Note,
    ent: NoteEntry,
    rowY = 0,
  ): void {
    const alt = NoteEntry.noteAlter(nt);
    if (alt !== " ") {
      const tf = new SmuflText(options);
      tf.classes.add("jianpu-accidental");
      tf.classes.add(alt === "b"
        ? "jianpu-accidental-flat"
        : alt === "#"
          ? "jianpu-accidental-sharp"
          : "jianpu-accidental-natural");
      tf.color = continuationColor(options.color, fadeTiedContinuation(ent.chord, options, nt));
      if (nt.displayHidden) tf.classes.add("notation-hidden-label");
      if (options.smuflAsPath) tf.asPath = true;
      let smufl: string;
      switch (alt) {
        case "b": smufl = GlyphCodes.accidentalFlat; break;
        case "#": smufl = GlyphCodes.accidentalSharp; break;
        case "n": smufl = GlyphCodes.accidentalNatural; break;
        default: throw new Error("");
      }
      const yOffset = alt === "b" ? 0.1 : 0; // 简谱中降号下移
      tf.text = smufl;
      tf.font = tf.font.makeWithSize(tf.font.size * 0.8 * options.engravingStyle.accidentalScale);
      tf.update();
      const gap = options.numberSize * 0.14 * options.engravingStyle.accidentalGapScale;
      tf.x = it.x + it.bound.left - gap - tf.bound.right;
      const numBnd = options.numberBound("1");
      tf.y = rowY + numBnd.top + tf.font.size * yOffset;
      ent.addAccidental(tf);
    }
  }
  static octaveDot(
    nt: S.Note,
    ch: S.Chord,
    options: LayoutOptions,
    ent: NoteEntry,
    owner: JpNumber,
    rowY = 0,
    includeBeams = true,
  ): void {
    const oct = NoteEntry.noteOctave(nt);
    // Digits do not all share exactly the same tight top/bottom bounds.  Use
    // the owning digit instead of the former generic "1", so an upper or
    // lower dot hugs the number it actually belongs to.
    const numBound = options.numberBound(NoteEntry.noteText(nt) || "1");
    const diameter = options.octaveDotDiameter();
    const gap = options.octaveDotGap();
    for (let d = 0; d < Math.abs(oct); d++) {
      const color = continuationColor(options.color, fadeTiedContinuation(ent.chord, options, nt));
      const tf = new JpOctaveDot(diameter / 2, color);
      tf.owner = owner;
      if (nt.displayHidden) tf.classes.add("notation-hidden-label");
      tf.update();
      tf.x = owner.x + owner.cx - tf.width / 2;
      if (oct > 0) {
        tf.y = rowY + numBound.top - gap - diameter - d * (diameter + gap);
      } else {
        const anchor = includeBeams
          ? Math.max(numBound.bottom, ch.beams * options.jpBeamDist)
          : numBound.bottom;
        tf.y = rowY + anchor + gap + d * (diameter + gap);
      }
      ent.group.add(tf);
      ent.octaveDot.push(tf);
    }
  }
  static addLyric(ch: S.Chord, options: LayoutOptions, ent: NoteEntry, it: JpNumber, lrc: number): void {
    for (const l of ch.notes[0].lyrics) {
      if (!l.refrain) {
        if (l.number !== lrc) continue;
      }
      let text = l.text;
      if (options.ignoreVerseNumber) {
        for (let idx = 0; idx < l.text.length; idx++) {
          const _ch = l.text[idx];
          if ((_ch >= "0" && _ch <= "9") || _ch === ".") {
            // skip leading verse number/dot
          } else {
            text = l.text.substring(idx);
            break;
          }
        }
      }
      const lit = new Lyric();
      lit.font = options.lrcFont;
      lit.y = 1.0 * options.numberFont.size;
      lit.text = options.halfWidthPunct ? CJKUtil.toHalfWidth(text) : text;
      lit.color = options.color;
      lit.update();
      lit.x = it.left - lit.left;
      ent.add(lit);
    }
  }
  static addNotations(ch: S.Chord, options: LayoutOptions, ent: NoteEntry): void {
    if (ch.fermata) {
      const t = new SmuflText(options);
      t.classes.add("jianpu-fermata");
      t.data = ch;
      t.selectable = true;
      t.color = options.color;
      t.text = GlyphCodes.fermataAbove;
      // Measure the glyph before positioning it.  Without an explicit update
      // its TextFrame bound remains zero, so the picker hits the enclosing
      // note entry instead of the fermata and input-mode deletion cannot
      // select the semantic notation object.
      t.update();
      t.y = ent.entryTop(options);
      const hasSlurTied = ent.beginOfSlurTied || ent.endOfSlurTied;
      if (hasSlurTied) t.y -= options.smuflFont.size / 4;
      t.x += ent.numberPos / 2;
      t.x -= t.bound.width / 2;
      ent.group.add(t);
      ent.notations.push(t);
    }
    if (ch.notes.filter((note) => !note.rest).length === 1 && ch.ornaments.length > 0 && ent.number) {
      const base = ent.number;
      for (const ornament of ch.ornaments) {
      const tf: TextFrame = ornament.kind === "trill"
          ? new TextFrame()
          : new SmuflText(options);
        tf.color = options.color;
        if (ornament.kind === "trill") {
          tf.font = options.lrcFont.scaled(0.5 * options.engravingStyle.notationScale).withBold();
          tf.text = "Tr";
        } else {
          tf.font = options.smuflFont.scaled(0.48);
          tf.text = ornament.kind === "upper-mordent"
            ? GlyphCodes.ornamentShortTrill
            : GlyphCodes.ornamentMordent;
        }
        tf.update();
        tf.x = base.x + base.cx - tf.width / 2;
        tf.y = ent.entryTop(options) - options.numberSize * (0.16 + ent.notations.length * 0.38);
        tf.classes.add("jianpu-ornament");
        // Keep the semantic ornament on the rendered glyph so the editor can
        // select and remove/edit it instead of treating it as a plain note.
        tf.data = ornament;
        tf.selectable = true;
        ent.group.add(tf);
      }
    }
  }

  arpeggioMemberBounds(pitches: readonly number[], options: LayoutOptions): { top: number; bottom: number } | null {
    if (this.numbers.length !== this.chord.notes.length) return null;
    const remaining = [...pitches];
    const rows = this.chord.notes.flatMap((note, index) => {
      if (note.rest) return [];
      const match = remaining.indexOf(note.pitch);
      if (match < 0) return [];
      remaining.splice(match, 1);
      return [index];
    });
    return this.arpeggioRowBounds(rows, options);
  }

  private arpeggioRowBounds(rows: readonly number[], options: LayoutOptions): { top: number; bottom: number } | null {
    if (rows.length === 0) return null;
    // Group.update rebases children into a normalized box. Read the rendered
    // baseline after those translations, not the original pre-layout rowYs.
    const baseline = (index: number): number => (this.numbers[index]?.y ?? this.rowYs[index] ?? 0)
      - NoteEntry.noteBaselineOffset(this.chord.notes[index], options);
    const top = Math.min(...rows.map(index => baseline(index)
      + NoteEntry.noteTop(this.chord.notes[index], options)));
    const bottom = Math.max(...rows.map(index => baseline(index)
      + NoteEntry.noteBottom(this.chord.notes[index], this.chord, options)));
    return Number.isFinite(top) && Number.isFinite(bottom) ? { top, bottom } : null;
  }

  arpeggioVisualLeft(): number {
    const visible = this.group.children.filter(child => child.affectsLayout
      && !child.classes.has("jianpu-cross-part-arpeggio-reserve"));
    return visible.length > 0 ? Math.min(...visible.map(child => child.x
      + (child instanceof Group ? child.childrenBound.left : child.bound.left))) : 0;
  }

  private static addArpeggio(
    ch: S.Chord,
    options: LayoutOptions,
    ent: NoteEntry,
  ): number {
    const existingLeft = Math.min(0, ...ent.group.children.map(child => child.x));
    const groups = chordArpeggioNoteGroups(ch);
    if (groups.length === 0) return existingLeft;
    const amplitude = Math.max(options.musicLength(1.5), options.numberSize * 0.055);
    const halfWave = Math.max(options.musicLength(3), options.numberSize * 0.12);
    const gap = options.numberSize * 0.12;
    const laneWidth = amplitude * 2 + gap;
    const occupied: Array<{ top: number; bottom: number; lane: number }> = [];
    let leftEdge = existingLeft;
    for (const members of groups) {
      const bounds = ent.arpeggioRowBounds(members.map(note => ch.notes.indexOf(note)), options);
      if (!bounds) continue;
      let { top, bottom } = bounds;
      if (bottom - top < options.numberSize * 0.72) {
        const center = (top + bottom) / 2;
        top = center - options.numberSize * 0.36;
        bottom = center + options.numberSize * 0.36;
      }
      let lane = 0;
      while (occupied.some(item => item.lane === lane
        && top < item.bottom + gap && bottom > item.top - gap)) lane++;
      occupied.push({ top, bottom, lane });
      const centerX = existingLeft - gap - amplitude - lane * laneWidth;
      const path = new GraphicPath();
      path.data = ch;
      path.selectable = true;
      path.classes.add("jianpu-arpeggio");
      path.stroke = true;
      path.fill = false;
      path.strokeColor = options.color;
      path.strokeWidth = Math.max(options.musicLength(1), options.numberSize * 0.035);
      path.moveTo(centerX, top);
      let y = top;
      let direction = 1;
      while (y < bottom - 1e-6) {
        const next = Math.min(bottom, y + halfWave);
        const dy = next - y;
        path.cubicTo(
          centerX + amplitude * direction, y + dy * 0.22,
          centerX + amplitude * direction, y + dy * 0.78,
          centerX, next,
        );
        direction *= -1;
        y = next;
      }
      ent.group.add(path);
      leftEdge = Math.min(leftEdge, centerX - amplitude - path.strokeWidth / 2);
    }
    return leftEdge;
  }

  private static addGraceNotes(
    ch: S.Chord,
    options: LayoutOptions,
    ent: NoteEntry,
    leftEdge: number,
  ): void {
    if (ch.graceNotes.length === 0) return;
    const group = new Group();
    group.classes.add("jianpu-grace-group");
    const font = options.numberFont.scaled(0.56);
    const gap = options.numberSize * 0.08;
    const diameter = Math.max(options.musicLength(0.5), options.octaveDotDiameter() * 0.62);
    const mainNumber = ent.number;
    if (!mainNumber) return;
    const mainPosition = mainNumber.pos(ent.group);
    const mainNote = ch.notes[0];
    const mainBound = options.numberBound(mainNote ? NoteEntry.noteText(mainNote) : "1");
    // A lower octave dot belongs to the grace note, but it must not push the
    // main note (or the row below it) down.  Reserve the complete lower-dot
    // stack, plus the two grace beams, above the main-note top and move the
    // grace group upward.  This keeps the lower baseline invariant while
    // allowing the ornament to grow only into the free space above it.
    const preliminaryBeamGap = Math.max(options.musicLength(1.4), options.jpBeamDist * 0.52);
    const lowerDotDepths = ch.graceNotes.map((note) => {
      const octave = Math.abs(NoteEntry.noteOctave(note));
      if (NoteEntry.noteOctave(note) >= 0 || octave === 0) return 0;
      const dotGap = Math.max(options.musicLength(0.4), options.octaveDotGap() * 0.62);
      return dotGap + diameter + (octave - 1) * (diameter + dotGap);
    });
    const lowerDotDepth = Math.max(0, ...lowerDotDepths);
    const lowerDotLift = lowerDotDepth > 0
      ? lowerDotDepth + preliminaryBeamGap * 2 + options.numberSize * 0.04
      : 0;
    const graceBottom = mainPosition.y + mainBound.top - lowerDotLift;
    let cursor = 0;
    let firstBeamX = Number.POSITIVE_INFINITY;
    let lastBeamX = Number.NEGATIVE_INFINITY;
    let contentBottom = Number.NEGATIVE_INFINITY;
    const graceNumbers: JpNumber[] = [];

    ch.graceNotes.forEach((note, index) => {
      const noteGroup = new Group();
      noteGroup.data = note;
      noteGroup.selectable = true;
      noteGroup.classes.add("jianpu-grace-note");
      const number = new JpNumber();
      number.classes.add("jianpu-grace-number");
      number.text = NoteEntry.noteText(note);
      number.font = font;
      number.color = options.color;
      const numberBound = LayoutOptions.charBound(font, NoteEntry.noteText(note) || "1");
      number.y = graceBottom - numberBound.bottom;
      number.update();
      noteGroup.add(number);

      const displayAlter = NoteEntry.noteAlter(note);
      if (displayAlter !== " ") {
        const accidental = new SmuflText(options);
        accidental.classes.add("jianpu-grace-accidental");
        accidental.color = options.color;
        accidental.font = options.smuflFont.makeWithSize(font.size * 0.72);
        accidental.text = displayAlter === "b"
          ? GlyphCodes.accidentalFlat
          : displayAlter === "#"
            ? GlyphCodes.accidentalSharp
            : GlyphCodes.accidentalNatural;
        accidental.update();
        accidental.x = number.x - accidental.width - gap * 0.35;
        accidental.y = number.y;
        noteGroup.add(accidental);
      }

      const displayOctave = NoteEntry.noteOctave(note);
      for (let dotIndex = 0; dotIndex < Math.abs(displayOctave); dotIndex++) {
        const dot = new JpOctaveDot(diameter / 2, options.color);
        dot.owner = number;
        dot.update();
        dot.x = number.x + number.cx - dot.width / 2;
        const dotGap = Math.max(options.musicLength(0.4), options.octaveDotGap() * 0.62);
        if (displayOctave > 0) {
          dot.y = number.y + numberBound.top -
            dotGap - diameter - dotIndex * (diameter + dotGap);
        } else {
          dot.y = number.y + numberBound.bottom +
            dotGap + dotIndex * (diameter + dotGap);
        }
        noteGroup.add(dot);
      }

      noteGroup.update();
      noteGroup.x = cursor;
      group.add(noteGroup);
      ent.graceItems.set(note, noteGroup);
      graceNumbers.push(number);
      const numberX = noteGroup.x + number.x;
      if (index === 0) firstBeamX = numberX;
      lastBeamX = numberX + number.width;
      contentBottom = Math.max(contentBottom, noteGroup.y + noteGroup.height);
      cursor += noteGroup.width + gap;
    });

    const beamGap = preliminaryBeamGap;
    const firstBeamY = contentBottom + beamGap * 0.7;
    const graceBeams: GraphicLine[] = [];
    for (let level = 0; level < 2; level++) {
      const beam = new GraphicLine();
      beam.data = ch.graceNotes[ch.graceNotes.length - 1];
      beam.selectable = true;
      beam.classes.add("jianpu-grace-beam");
      beam.strokeColor = options.color;
      beam.strokeWidth = Math.max(options.musicLength(1), options.numberSize * 0.032);
      beam.p0 = new Point(firstBeamX, firstBeamY + level * beamGap);
      beam.p1 = new Point(lastBeamX, firstBeamY + level * beamGap);
      group.add(beam);
      graceBeams.push(beam);
    }

    group.update();
    const graceToMainGap = options.numberSize * 0.42;
    group.x = leftEdge - graceToMainGap - group.width;
    ent.group.add(group);

    // Compact grace-note link: leave from beneath the grace digit's lower beam
    // and meet the vertical middle of the main digit.
    const lastNote = ch.graceNotes[ch.graceNotes.length - 1];
    const lastNumber = graceNumbers[graceNumbers.length - 1];
    const lowerBeam = graceBeams[graceBeams.length - 1];
    if (lastNote && lastNumber && lowerBeam && mainNumber) {
      const lowerBeamPosition = lowerBeam.pos(ent.group);
      const lastNumberPosition = lastNumber.pos(ent.group);
      const startX = Math.max(
        lowerBeamPosition.x + lowerBeam.width * 0.64,
        lastNumberPosition.x + lastNumber.width * 0.58,
      );
      const startY = lowerBeamPosition.y + lowerBeam.height +
        Math.max(options.musicLength(0.45), options.numberSize * 0.025);
      const endX = mainPosition.x + mainNumber.bound.left - options.numberSize * 0.035;
      if (endX > startX + options.numberSize * 0.05) {
        const endY = mainPosition.y + (mainBound.top + mainBound.bottom) / 2;
        const span = endX - startX;
        const drop = Math.max(0, endY - startY);
        const radius = Math.min(
          options.numberSize * 0.09,
          span * 0.22,
          Math.max(options.numberSize * 0.035, drop * 0.42),
        );
        const link = new GraphicPath();
        link.data = lastNote;
        link.selectable = true;
        link.classes.add("jianpu-grace-link");
        link.stroke = true;
        link.fill = false;
        link.strokeColor = options.color;
        link.strokeWidth = Math.max(options.musicLength(1), options.numberSize * 0.032);
        link.moveTo(startX, startY);
        // Curved L: descend first, then sweep right.  Both legs bow slightly
        // so the link reads as one continuous musical gesture rather than two
        // straight segments joined at a mechanical corner.
        link.cubicTo(
          startX - radius * 0.22, startY + drop * 0.44,
          startX - radius * 0.08, endY - radius * 0.72,
          startX + radius, endY - radius * 0.08,
        );
        link.cubicTo(
          startX + radius * 1.75, endY + radius * 0.18,
          endX - span * 0.28, endY + radius * 0.14,
          endX, endY,
        );
        ent.group.add(link);
      }
    }
  }

  static fromChord(res: Entry[], ch: S.Chord, lrc: number, options: LayoutOptions): void {
    let ent = new NoteEntry();
    ent.beams = ch.beams;
    ent.chord = ch;
    ent.verse = lrc;
    const notes = ch.notes.length > 0 ? ch.notes : [];
    ent.rowYs = NoteEntry.chordRowYs(notes, ch, options);
    const noteTexts = notes.map((note) => NoteEntry.noteText(note));
    // Chord rows used to share x=0, which left-aligned their glyphs. That is
    // barely visible for equal-width digits, but makes a narrow keyboard key
    // such as J sit conspicuously to the left of a wide W. Keep the widest
    // row at x=0 and align every first glyph by its advance-box centre.
    const chordCenter = noteTexts.reduce((center, text) =>
      Math.max(center, options.numberFont.measureText(text.substring(0, 1)) / 2), 0);
    let it: JpNumber | null = null;
    for (let i = 0; i < notes.length; i++) {
      const nt = notes[i];
      const num = new JpNumber();
      num.color = continuationColor(options.color, fadeTiedContinuation(ch, options, nt));
      num.text = noteTexts[i];
      num.font = options.numberFont;
      if (nt.displayHidden) num.classes.add("notation-hidden-label");
      num.x = chordCenter - num.cx;
      const rowY = ent.rowYs[i] ?? 0;
      const displayRowY = rowY + NoteEntry.noteBaselineOffset(nt, options);
      num.y = displayRowY;
      ent.add(num);
      NoteEntry.addAccidental(num, options, nt, ent, displayRowY);
      NoteEntry.octaveDot(
        nt,
        ch,
        options,
        ent,
        num,
        displayRowY,
        i === ent.rowYs.reduce((lowest, row, index) =>
          row > ent.rowYs[lowest] ? index : lowest, 0),
      );
      if (i === 0) it = num;
    }
    if (!it) throw new Error("chord without notes");
    if (ch.dot > 0) {
      const augmentationDots = "·".repeat(ch.dot);
      for (const number of ent.numbers) number.text += augmentationDots;
    }
    NoteEntry.addLyric(ch, options, ent, it, lrc);
    NoteEntry.addNotations(ch, options, ent);
    const ornamentLeft = NoteEntry.addArpeggio(ch, options, ent);
    NoteEntry.addGraceNotes(ch, options, ent, ornamentLeft);
    ent.update();
    res.push(ent);
    // A tuplet member is one selectable symbol on its compressed timeline.
    // Expanding its written half/whole value as ordinary beats adds false
    // rest zeroes and input anchors (e.g. 5-0000 instead of three members).
    // Keep the model's written value and duration for playback/serialization.
    const visualBeats = notes.some((note) => note.tuplet && !note.tuplet.ornamentProxy)
      ? 1 : ch.beats;
    for (let i = 1; i < visualBeats; i++) {
      ent = new NoteEntry();
      ent.chord = ch;
      ent.verse = lrc;
      const num = ch.rest ? "0" : "-";
      it = new JpNumber();
      it.text = num;
      it.color = continuationColor(options.color, fadeTiedContinuation(ch, options));
      it.font = options.numberFont;
      ent.add(it);
      ent.update();
      res.push(ent);
    }
  }
}

export class Barline extends Entry {
  constructor(final: boolean, opt: LayoutOptions) {
    super();
    this.group.data = this;
    // Measure the same digit font used for the notes. The stroke extends one
    // half digit height beyond both ends of its actual SVG glyph bounds.
    const digits = "01234567".split("").map((digit) => opt.numberBound(digit));
    const digitTop = Math.min(...digits.map((digit) => digit.top));
    const digitBottom = Math.max(...digits.map((digit) => digit.bottom));
    const digitHeight = Math.max(...digits.map((digit) => digit.height));
    const top = digitTop - digitHeight / 2;
    const bot = digitBottom + digitHeight / 2;
    const style = opt.engravingStyle;
    const heavyWidth = opt.musicLength(style.finalBarlineWidth);
    const res = this.group;
    const widths = final ? [heavyWidth, heavyWidth] : [opt.musicLength(style.barlineWidth)];
    const dist = final ? opt.musicLength(style.finalBarlineGap) : heavyWidth;
    let xpos = 0;
    for (const w of widths) {
      const l = new GraphicLine();
      l.strokeColor = opt.color;
      l.x = xpos + w / 2;
      l.p0 = new Point(0, top);
      l.p1 = new Point(0, bot);
      l.strokeWidth = w;
      xpos += w + dist;
      res.add(l);
    }
    res.update();
  }
  entryItem(): PageItem | null {
    return this.group.children[0];
  }
}

export class LineBreak extends Entry {
  newPage = false;
  constructor() {
    super();
    this.group.width = 0;
    this.group.height = 0;
    this.group.data = this;
  }
  entryItem(): PageItem | null {
    return null;
  }
}

export class BeamLine extends GraphicLine {
  level = 0;
  left: NoteEntry | null = null;
  right: NoteEntry | null = null;
  constructor(lev: number, l: NoteEntry, r: NoteEntry, opt: LayoutOptions) {
    super();
    this.selectable = true;
    this.level = lev;
    this.left = l;
    this.right = r;
    const grp = l.line.group;
    this.p0 = l.entryItem()!.pos(grp);
    this.p1 = r.entryItem()!.pos(grp);
    this.p1 = this.p1.offset(r.numberPos, 0);
    this.p0 = new Point(this.p0.x, opt.jpBeamDist * lev);
    this.p1 = new Point(this.p1.x, opt.jpBeamDist * lev);
    this.strokeWidth = opt.musicLength(1.25);
    this.strokeColor = opt.color;
    this.x = this.p0.x;
    this.p1 = this.p1.offset(-this.p0.x, 0);
    this.p0 = new Point(0, this.p0.y);
  }
}

interface RhythmGuideGrid {
  endTick: number;
  endX: number;
  division: number;
  majorStep: number;
  gridAnchors: Array<{ tick: number; x: number; muted?: boolean }>;
}

/** Build the single authoritative time-to-x map used by both the visible
 * rhythm ruler and notation-input hit testing. */
function buildRhythmGuideGrid(
  positionedEntries: readonly { entry: Entry; x: number }[],
  style: EngravingStyle,
): RhythmGuideGrid | null {
  const anchors = positionedEntries.map((positioned) => ({
    tick: positioned.entry.syncTick.toFloat(),
    x: positioned.x,
    entry: positioned.entry,
  })).sort((left, right) => left.tick - right.tick || left.x - right.x);
  const endAnchor = [...anchors].reverse().find((item) => item.entry instanceof Barline);
  if (!endAnchor || endAnchor.tick <= 1e-8 || anchors.length < 2) return null;

  const meterAnchor = anchors.find((anchor) =>
    anchor.entry.syncBeats > 0 && anchor.entry.syncBeatType > 0)?.entry;
  return buildRhythmGrid({ anchors, endTick: endAnchor.tick,
    beats: meterAnchor?.syncBeats ?? 4, beatType: meterAnchor?.syncBeatType ?? 4,
    mode: style.rhythmGuideMode, manualDivision: style.rhythmGuideDivision, dotted: style.rhythmGuideDotted,
    automaticDivisions: anchors.flatMap(anchor => anchor.entry instanceof NoteEntry
      ? [Math.min(64, 4 * (1 << Math.max(0, anchor.entry.beams)))] : []) });
}

// ---------------- Line / layout ----------------

function entryRhythmAnchor(e: Entry): number {
  const item = e.entryItem();
  if (item === null) return e.group.width / 2;
  if (e instanceof NoteEntry && e.number) return item.x + e.number.cx;
  return item.x + item.width / 2;
}

function entryRhythmKind(e: Entry): RhythmColumnKind {
  if (e instanceof NoteEntry) return "note";
  if (e instanceof Barline) return "barline";
  if (e instanceof KeySig) return "key";
  if (e instanceof TimeSig) return "time";
  return "other";
}

/** Beat-anchored labels which must not become rhythmic columns. */
function isFloatingAnnotation(e: Entry): boolean {
  return e instanceof KeySig || e instanceof ScoreTextEntry;
}

/** Place all above-staff annotations on one non-rhythmic tier.  The groups may
 * live in different staff subgroups (piano/ensemble), so every collision is
 * measured in the common parent coordinate system and only the local y value
 * is adjusted. */
function stackFloatingAnnotationGroups(
  parent: Group,
  sourceGroups: readonly Group[],
  contentTop: number,
  opt: LayoutOptions,
): void {
  const groups = [...new Set(sourceGroups)].filter((group) => {
    const mark = group.data as S.ScoreTextMark | null;
    return mark?.placement !== "below";
  });
  if (groups.length === 0) return;
  type Annotation = { left: number; right: number; top: number; bottom: number };
  const verticalGap = opt.numberSize * 0.08;
  const horizontalGap = opt.numberSize * 0.1;
  const baselineBottom = contentTop - opt.numberSize * 0.68;
  for (const group of groups) {
    const position = group.pos(parent);
    group.y += baselineBottom - (position.y + group.childrenBound.bottom);
  }
  const placed: Annotation[] = [];
  for (const group of groups) {
    let position = group.pos(parent);
    const left = position.x + group.childrenBound.left;
    const right = position.x + group.childrenBound.right;
    const height = group.childrenBound.height || group.height;
    let top = position.y + group.childrenBound.top;
    const collisions = (): Annotation[] => placed.filter((item) =>
      left < item.right + horizontalGap && right > item.left - horizontalGap &&
      top < item.bottom + verticalGap && top + height > item.top - verticalGap);
    let hit = collisions();
    let guard = 0;
    while (hit.length > 0 && guard++ <= placed.length + 1) {
      const nextTop = Math.min(...hit.map((item) =>
        item.top - height - verticalGap - 1e-4));
      // Keep the search strictly monotonic even when glyph bounds land on an
      // exact floating-point boundary. Without this epsilon, three labels at
      // one beat (key + text + tempo) can repeatedly collide at the same y and
      // lock the browser's synchronous layout loop.
      top = nextTop < top - 1e-7
        ? nextTop
        : top - Math.max(1e-4, verticalGap);
      hit = collisions();
    }
    position = group.pos(parent);
    group.y += top - (position.y + group.childrenBound.top);
    placed.push({ left, right, top, bottom: top + height });
  }
}

function measuredRhythmItem(e: Entry): RhythmItem<Entry> {
  e.update();
  const anchor = entryRhythmAnchor(e);
  const bounds = e.group.childrenBound;
  return {
    value: e,
    tickKey: e.syncTick.toString(),
    tick: e.syncTick.toFloat(),
    order: e.syncOrder,
    kind: entryRhythmKind(e),
    // Use the tight child bounds instead of Group.width.  Arpeggios and
    // grace groups intentionally extend to the left of the rhythmic anchor;
    // dropping that negative bound lets the previous note/barline cover them.
    left: Math.max(0, anchor - bounds.left),
    right: Math.max(0, bounds.right - anchor),
  };
}

function horizontalMeasureOptions(opt: LayoutOptions) {
  const scale = opt.engravingStyle.noteGapScale;
  return {
    edgePadding: opt.numberSize * 0.12 * scale,
    normalClearance: opt.numberSize * 0.08 * scale,
    boundaryClearance: opt.numberSize * 0.16 * scale,
    minimumElasticUnit: opt.numberSize * 0.14 * scale,
    spacingExponent: opt.engravingStyle.rhythmicSpacingExponent,
  };
}

function addSystemMeasureNumber(
  target: Group,
  x: number,
  number: number | null,
  opt: LayoutOptions,
  contentTop = target.childrenBound.top,
): void {
  if (number === null) return;
  const label = new TextFrame();
  label.classes.add("measure-number");
  label.affectsLayout = false;
  label.text = `(${number})`;
  label.font = opt.numberFont.makeWithSize(opt.publicationUnit * 0.48);
  label.color = opt.color;
  label.update();
  label.x = x;
  label.y = contentTop - opt.numberSize * 0.12 - label.font.metrics.descent;
  target.add(label);
}

interface TempoPositionedEntry {
  entry: Entry;
  x: number;
}

function tempoMarkX(
  mark: S.TempoMark,
  positionedEntries: readonly TempoPositionedEntry[],
): number | null {
  return rhythmicPositionX(mark.measure, mark.offset.toFloat(), positionedEntries);
}

function rhythmicPositionX(
  measure: number,
  tick: number,
  positionedEntries: readonly TempoPositionedEntry[],
): number | null {
  const anchors = positionedEntries
    .filter(({ entry }) =>
      entry.syncSourceMeasure === measure &&
      (entry instanceof NoteEntry || entry instanceof Barline))
    .map(({ entry, x }) => ({ tick: entry.syncTick.toFloat(), x }))
    .sort((left, right) => left.tick - right.tick || left.x - right.x);
  if (anchors.length === 0) return null;

  const unique: Array<{ tick: number; x: number }> = [];
  for (const anchor of anchors) {
    const previous = unique[unique.length - 1];
    if (previous && Math.abs(previous.tick - anchor.tick) < 1e-8) continue;
    unique.push(anchor);
  }
  const exact = unique.find((anchor) => Math.abs(anchor.tick - tick) < 1e-8);
  if (exact) return exact.x;
  if (tick <= unique[0].tick) return unique[0].x;
  if (tick >= unique[unique.length - 1].tick) return unique[unique.length - 1].x;
  const rightIndex = unique.findIndex((anchor) => anchor.tick > tick);
  if (rightIndex <= 0) return unique[0].x;
  const left = unique[rightIndex - 1];
  const right = unique[rightIndex];
  const ratio = (tick - left.tick) / Math.max(1e-8, right.tick - left.tick);
  return left.x + (right.x - left.x) * ratio;
}

function makeTempoMarker(mark: S.TempoMark, opt: LayoutOptions): Group {
  const group = new Group();
  group.data = mark;
  group.selectable = true;
  group.classes.add("tempo-annotation");
  group.classes.add(`tempo-${mark.kind}`);
  if (mark.kind === "tempo") {
    const note = new SmuflText(opt);
    note.text = mark.beatUnit === "eighth"
      ? GlyphCodes.metNote8thUp
      : GlyphCodes.metNoteQuarterUp;
    // The publication header uses a full-height metronome note.  Keep later
    // tempo changes at the same visible stem height instead of shrinking the
    // SMuFL glyph together with the smaller BPM text.
    note.font = opt.smuflFont.makeWithSize(opt.publicationUnit * 0.88);
    note.color = opt.color;
    note.update();
    group.add(note);
    let symbolRight = note.bound.right;
    if (mark.beatUnit === "dotted-quarter") {
      const dot = new TextFrame();
      dot.text = "·";
      dot.font = opt.lrcFont.scaled(0.34).withBold();
      dot.color = opt.color;
      dot.x = symbolRight + opt.numberSize * 0.01;
      dot.y = -opt.numberSize * 0.01;
      dot.update();
      group.add(dot);
      symbolRight = dot.x + dot.bound.right;
    }

    const value = new TextFrame();
    value.text = `=${S.formatTempoBpm(S.tempoBpmForUnit(mark.bpm ?? 90, mark.beatUnit))}`;
    value.font = opt.lrcFont.scaled(0.46);
    value.color = opt.color;
    value.update();
    value.x = symbolRight + opt.numberSize * 0.08;
    value.y = -opt.numberSize * 0.02;
    group.add(value);
  } else {
    const text = new TextFrame();
    text.text = mark.kind === "accel" ? "accel." : "rit.";
    text.font = opt.lrcFont.scaled(0.46).withBold();
    text.color = opt.color;
    text.update();
    group.add(text);
  }
  group.update();
  return group;
}

function addTempoAnnotations(
  target: Group,
  marks: readonly S.TempoMark[],
  positionedEntries: readonly TempoPositionedEntry[],
  opt: LayoutOptions,
  topFor: (mark: S.TempoMark, marker: Group) => number,
): void {
  const canonical: S.TempoMark[] = [];
  for (const mark of marks) {
    const existing = canonical.findIndex((item) =>
      item.measure === mark.measure &&
      item.offset.equals(mark.offset) &&
      item.kind === mark.kind);
    if (existing >= 0) canonical[existing] = mark;
    else canonical.push(mark);
  }

  const placed: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  const horizontalGap = opt.numberSize * 0.1;
  const verticalGap = opt.numberSize * 0.08;
  for (const mark of canonical) {
    const x = tempoMarkX(mark, positionedEntries);
    if (x === null) continue;
    const marker = makeTempoMarker(mark, opt);
    marker.x = x - marker.width / 2;
    let top = topFor(mark, marker);
    for (let attempt = 0; attempt <= placed.length; attempt++) {
      const collisions = placed.filter((item) =>
        marker.x < item.right + horizontalGap &&
        marker.x + marker.width > item.left - horizontalGap &&
        top < item.bottom + verticalGap &&
        top + marker.height > item.top - verticalGap);
      if (collisions.length === 0) break;
      top = Math.min(...collisions.map((item) =>
        item.top - marker.height - verticalGap - 1e-6));
    }
    marker.y = top;
    target.add(marker);
    placed.push({
      left: marker.x,
      right: marker.x + marker.width,
      top,
      bottom: top + marker.height,
    });
  }
}

function addCrossPartArpeggios(
  target: Group,
  marks: readonly S.CrossPartArpeggio[],
  lines: readonly Line[],
  opt: LayoutOptions,
): void {
  const occupied: Array<{ measure: number; offset: Fraction; top: number; bottom: number; lane: number }> = [];
  for (const mark of marks) {
    const selected = lines.flatMap(line => line.entries.flatMap(entry => {
      if (!(entry instanceof NoteEntry) || entry.syncSourceMeasure !== mark.measure
        || !entry.syncTick.equals(mark.offset)) return [];
      const pitches = mark.pitches.filter(item => item.part === entry.sourcePartIndex).map(item => item.pitch);
      const bounds = entry.arpeggioMemberBounds(pitches, opt);
      return bounds ? [{ entry, box: entry.group.pos(target), bounds }] : [];
    }));
    if (new Set(selected.map(item => item.entry.sourcePartIndex)).size < 2) continue;
    const top = Math.min(...selected.map(({ box, bounds }) => box.y + bounds.top));
    const bottom = Math.max(...selected.map(({ box, bounds }) => box.y + bounds.bottom));
    const left = Math.min(...selected.map(({ entry, box }) =>
      box.x + entry.arpeggioVisualLeft()));
    const amplitude = Math.max(opt.musicLength(1.5), opt.numberSize * 0.055);
    const gap = opt.numberSize * 0.16;
    const laneWidth = amplitude * 2 + gap;
    let lane = 0;
    while (occupied.some(item => item.measure === mark.measure && item.offset.equals(mark.offset)
      && item.lane === lane && top < item.bottom + gap && bottom > item.top - gap)) lane++;
    occupied.push({ measure: mark.measure, offset: mark.offset, top, bottom, lane });
    const centerX = left - gap - amplitude - lane * laneWidth;
    const path = new GraphicPath();
    path.classes.add("jianpu-cross-part-arpeggio");
    path.data = mark;
    path.selectable = true;
    path.stroke = true;
    path.fill = false;
    path.strokeColor = opt.color;
    path.strokeWidth = Math.max(opt.musicLength(1), opt.numberSize * 0.035);
    path.moveTo(centerX, top);
    const step = Math.max(opt.musicLength(3), opt.numberSize * 0.12);
    let y = top;
    let direction = mark.direction === "down" ? -1 : 1;
    while (y < bottom - 1e-6) {
      const next = Math.min(bottom, y + step);
      path.cubicTo(centerX + amplitude * direction, y + (next - y) * 0.22,
        centerX + amplitude * direction, y + (next - y) * 0.78, centerX, next);
      direction *= -1;
      y = next;
    }
    target.add(path);
  }
}

/** Reserve horizontal collision space before a shared cross-part arpeggio.
 * Single-row arpeggios already participate in NoteEntry.childrenBound; the
 * cross-row wave is added after system layout, so it needs an equivalent
 * invisible left extent before rhythmic columns are measured. */
function reserveCrossPartArpeggioSpace(
  entries: readonly Entry[],
  marks: readonly S.CrossPartArpeggio[],
  opt: LayoutOptions,
): void {
  for (const mark of marks) {
    const selected = entries.filter((entry): entry is NoteEntry => entry instanceof NoteEntry
      && entry.syncSourceMeasure === mark.measure && entry.syncTick.equals(mark.offset)
      && entry.arpeggioMemberBounds(mark.pitches.filter(item => item.part === entry.sourcePartIndex)
        .map(item => item.pitch), opt) !== null);
    if (new Set(selected.map(entry => entry.sourcePartIndex)).size < 2) continue;
    const amplitude = Math.max(opt.musicLength(1.5), opt.numberSize * 0.055);
    const lanes = marks.filter(item => item.measure === mark.measure && item.offset.equals(mark.offset)).length;
    const reserve = lanes * (amplitude * 2 + opt.numberSize * 0.16) + opt.numberSize * 0.08;
    for (const entry of selected) {
      entry.group.update();
      const visualLeft = entry.arpeggioVisualLeft();
      const existingAnchor = entry.group.children.find((child): child is GraphicLine =>
        child instanceof GraphicLine
        && child.classes.has("jianpu-cross-part-arpeggio-reserve"));
      const anchor = existingAnchor ?? new GraphicLine();
      if (!existingAnchor) anchor.classes.add("jianpu-cross-part-arpeggio-reserve");
      anchor.strokeColor = 0x00000000;
      anchor.strokeWidth = 0;
      anchor.p0 = new Point(visualLeft - reserve, 0);
      anchor.p1 = new Point(visualLeft - reserve + 0.01, 0.01);
      if (!existingAnchor) entry.group.add(anchor);
      entry.group.update();
    }
  }
}

class EntryItemInfo {
  dist = 0;
  rate = 0;
  entry: Entry | null = null;
}

class Page {
  lines: Line[] = [];
}

function tupletAbsoluteRange(tuplet: S.Tuplet): { start: number; end: number } {
  const measureStart = tuplet.first.chord.measure.position;
  const start = measureStart.plus(tuplet.actualStart ?? tuplet.first.chord.position).toFloat();
  const end = measureStart.plus(
    tuplet.actualEnd
      ?? tuplet.last.chord.position.plus(tuplet.last.chord.duration ?? new Fraction(0)),
  ).toFloat();
  return { start, end };
}

function sameTupletRange(left: S.Tuplet, right: S.Tuplet): boolean {
  const a = tupletAbsoluteRange(left), b = tupletAbsoluteRange(right);
  return left.ratioNumerator === right.ratioNumerator && left.ratioDenominator === right.ratioDenominator
    && Math.abs(a.start - b.start) < 1e-8 && Math.abs(a.end - b.end) < 1e-8;
}

/** Keep independent voice timing while suppressing duplicate brackets across
 * the separate rows of one piano/ensemble system. */
function overlappingTupletSuppression(lines: readonly Line[]): Set<S.Tuplet> {
  const tuplets = new Set<S.Tuplet>();
  for (const line of lines) {
    for (const entry of line.entries) {
      if (!(entry instanceof NoteEntry)) continue;
      for (const note of entry.chord.notes) {
        if (note.tuplet && !note.tuplet.ornamentProxy) tuplets.add(note.tuplet);
      }
    }
  }
  // Only identical real spans describe a shared visual bracket. A short
  // triplet inside a longer one belongs to its own voice and needs its own 3.
  const clusters: S.Tuplet[][] = [];
  for (const tuplet of [...tuplets]
    .filter((item) => item.scope === "voice")
    .sort((left, right) => {
      const a = tupletAbsoluteRange(left), b = tupletAbsoluteRange(right);
      return a.start - b.start || b.end - a.end;
    })) {
    const cluster = clusters.find((items) => sameTupletRange(items[0], tuplet));
    if (cluster) cluster.push(tuplet);
    else clusters.push([tuplet]);
  }
  const suppressed = new Set<S.Tuplet>();
  for (const cluster of clusters) {
    if (cluster.length < 2) continue;
    const visible = [...cluster].sort((left, right) =>
      (left.partIndex ?? Number.MAX_SAFE_INTEGER) - (right.partIndex ?? Number.MAX_SAFE_INTEGER))[0];
    for (const tuplet of cluster) if (tuplet !== visible) suppressed.add(tuplet);
  }
  return suppressed;
}

export class Line {
  group = new Group();
  entries: Entry[] = [];
  beams: BeamLine[] = [];
  maxBeamLevel = 0;
  chordEntry = new Map<S.Chord, NoteEntry>();

  addEntry(e: Entry): void {
    if (e instanceof NoteEntry) {
      if (e.number?.text === "-") {
        // beat-extension dash: not a chord anchor
      } else {
        this.chordEntry.set(e.chord, e);
      }
    }
    this.entries.push(e);
    this.group.add(e.group);
    e.line = this;
  }

  addEntries(entries: Entry[]): void {
    for (const e of entries) this.addEntry(e);
  }

  private entryX(e: Entry): number {
    let res = e.group.x;
    const it = e.entryItem();
    if (it === null) return res;
    res += it.x;
    return res;
  }

  private adjust(width: number, maxHorizontalScale: number, noteGapScale = 1): void {
    const infos: EntryItemInfo[] = [];
    let idx = 0;
    for (const e of this.entries) {
      const next = getOrNull(this.entries, idx + 1);
      if (next === null) break;
      if (next instanceof LineBreak) break;
      const xx = this.entryX(e);
      const xxNext = this.entryX(next);
      const dist = xxNext - xx - e.entryWidth();
      if (dist < -1) throw new Error("neg dist");
      const smallDist = e instanceof NoteEntry && !(next instanceof Barline);
      const it = new EntryItemInfo();
      it.entry = e;
      it.dist = dist;
      it.rate = smallDist ? 2 * noteGapScale : 1;
      if (next instanceof TimeSig) it.rate = 0.1;
      infos.push(it);
      idx++;
      if (idx === this.entries.length - 1) break;
    }
    infos.sort((a, b) => {
      const diff = a.dist * b.rate - b.dist * a.rate;
      if (diff < 0) return -1;
      else if (diff === 0) return a.rate < b.rate ? -1 : a.rate > b.rate ? 1 : 0;
      else return 1;
    });

    let right = 0;
    let lastVisible: Entry | null = null;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (!(e instanceof LineBreak)) {
        if (lastVisible === null) lastVisible = e;
      }
      const r = e.group.x + e.group.childrenBound.right;
      if (r > right) right = r;
      if (e instanceof NoteEntry) {
        if (e.lrc !== null) break;
      }
    }
    let extra = width - right;
    const maxExtra = maxHorizontalScale * right;
    let dontMoveLastBarline = false;
    if (extra > maxExtra) {
      extra = maxExtra;
      dontMoveLastBarline = true;
      // 非致命：某行内容远窄于可用宽度（如稀疏/末行），此处已 clamp 掉多余空白照常排版。
      // 仅调试时输出，避免污染控制台（识别出的谱常有短行会触发）。
      if ((globalThis as { __omrDebug?: boolean }).__omrDebug) console.debug("[layout] space too large (clamped)");
    }

    let totalDist = 0;
    let totalRate = 0;
    let end = 0;
    let share = 0;
    for (let i = 0; i <= infos.length; i++) {
      end = i;
      if (i === infos.length) break;
      const it = infos[i];
      const curShare = it.dist / it.rate;
      share = (extra + totalDist + it.dist) / (totalRate + it.rate);
      if (share < curShare) break;
      totalDist += it.dist;
      totalRate += it.rate;
    }
    share = (extra + totalDist) / totalRate;

    const offsets = new Map<Entry, number>();
    for (let i = 0; i < end; i++) {
      const it = infos[i];
      const dist = share * it.rate;
      offsets.set(it.entry!, dist - it.dist);
    }
    let offset = 0;
    for (const e of this.entries) {
      if (e instanceof NoteEntry) {
        for (const dot of e.octaveDot) {
          const owner = dot.owner ?? e.number!;
          dot.x = owner.x + owner.cx - dot.width / 2;
        }
      }
      e.group.x += offset;
      if (offsets.has(e)) offset += offsets.get(e)!;
    }
    if (!dontMoveLastBarline) this.adjustLastBarline(lastVisible, width);
  }

  private adjustLastBarline(lastVisible: Entry | null, width: number): void {
    if (!(lastVisible instanceof Barline)) return;
    const prev = this.entries.indexOf(lastVisible) - 1;
    const prevEnt = getOrNull(this.entries, prev);
    if (!(prevEnt instanceof NoteEntry)) return;
    const dx = lastVisible.group.x - (prevEnt.group.x + prevEnt.number!.right);
    const maxDx = prevEnt.number!.font.size * 3;
    const space = width - lastVisible.group.bound.right - lastVisible.group.x;
    if (space > 0) lastVisible.group.x += Math.min(space, maxDx - dx);
  }

  private calcXPos(opt: LayoutOptions): void {
    const rhythmicEntries = this.entries.filter((entry) => !isFloatingAnnotation(entry));
    for (const e of this.entries) e.group.normalizeX();
    let curX = 0;
    rhythmicEntries.forEach((e, idx) => {
      const it = e.entryItem();
      let x = 0;
      let w = 0;
      if (it !== null) x = it.x;
      w = e.entryWidth();
      if (e instanceof Barline) {
        const next = getOrNull(this.entries, idx + 1);
        if (!(next instanceof TimeSig)) curX += it!.height / 5;
      }
      if (e instanceof TimeSig) curX += it!.height / 5;
      e.group.x = curX - x;
      curX += w;
      const next = getOrNull(rhythmicEntries, idx + 1);
      if (next && !(next instanceof LineBreak)) {
        // Give the global horizontal-spacing control a real geometric effect
        // in single-staff scores as well as paired piano systems. The previous
        // implementation only changed justification weights, which could look
        // identical once a line had already filled the page.
        const nearBoundary = e instanceof Barline || next instanceof Barline ||
          e instanceof TimeSig || next instanceof TimeSig || e instanceof KeySig || next instanceof KeySig;
        const gap = opt.numberSize * (nearBoundary ? 0.16 : 0.11) * opt.engravingStyle.noteGapScale;
        curX += gap;
      }
    });
    curX = 0;
    let offset = 0;
    for (const e of this.entries) {
      let lrc: Lyric | null = null;
      if (e instanceof NoteEntry) lrc = e.lrc;
      if (lrc === null) {
        e.group.x += offset;
        continue;
      }
      const xx = Math.max(curX - lrc.x, e.group.x + offset);
      offset = xx - e.group.x;
      e.group.x = xx;
      curX = xx + lrc.x + lrc.width;
    }
  }

  private doLineBreak(width: number): Line[] {
    const res: Line[] = [];
    const rhythmicEntries = this.entries.filter((entry) => !isFloatingAnnotation(entry));
    let idx = 0;
    while (idx < rhythmicEntries.length) {
      let last = idx;
      let preferred = -1;
      const grp = rhythmicEntries[idx].group;
      const l = grp.x;
      while (last < rhythmicEntries.length) {
        const lastGrp = rhythmicEntries[last].group;
        if (rhythmicEntries[last] instanceof LineBreak) {
          last++;
          break;
        }
        const r = lastGrp.x + (lastGrp.maxX ?? 0);
        if (r - l < width) {
          if (rhythmicEntries[last] instanceof Barline) preferred = last + 1;
          last++;
          continue;
        }
        // Prefer a completed measure over breaking in the middle of one. A
        // genuinely over-wide single measure may still split as a fallback.
        if (preferred > idx) last = preferred;
        else if (last === idx) last++;
        break;
      }
      const line = new Line();
      for (let i = idx; i < last; i++) line.addEntry(rhythmicEntries[i]);
      const sourceMeasures = new Set(line.entries.map((entry) => entry.syncSourceMeasure));
      for (const annotation of this.entries.filter(isFloatingAnnotation)) {
        if (sourceMeasures.has(annotation.syncSourceMeasure)) line.addEntry(annotation);
      }
      res.push(line);
      idx = last;
    }
    return res;
  }

  private updateXPos(l: Line, width: number, maxHorizontalScale: number, noteGapScale: number): void {
    const first = l.entries[0];
    const dx = first.group.x;
    for (const e of l.entries) e.group.x -= dx;
    const last = l.entries[l.entries.length - 1];
    if (last.group.width < 0) throw new Error("");
    l.adjust(width, maxHorizontalScale, noteGapScale);
  }

  private layoutVertically(lines: Line[], opt: LayoutOptions, height: number, firstHeaderReserve = 0): Group[] {
    const top = opt.marginTop;
    const dist = opt.systemGap();
    const res: Page[] = [];
    let occupied = 0;
    let pageBreak = false;
    for (const l of lines) {
      l.group.update();
      const pageIndex = Math.max(0, res.length - 1);
      const reserve = pageIndex === 0 ? firstHeaderReserve : 0;
      const availableHeight = Math.max(0, height - reserve);
      const hasPrevious = res.length > 0 && res[res.length - 1].lines.length > 0;
      const needed = l.group.height + (hasPrevious ? dist : 0);
      const newPage = res.length === 0 || pageBreak || occupied + needed > availableHeight;
      if (newPage) {
        res.push(new Page());
        occupied = 0;
        pageBreak = false;
      }
      const pg = res[res.length - 1];
      if (pg.lines.length > 0) occupied += dist;
      l.group.y = occupied;
      occupied += l.group.height;
      pg.lines.push(l);
      const lst = l.entries[l.entries.length - 1];
      if (lst instanceof LineBreak) pageBreak = lst.newPage;
    }
    const grps: Group[] = [];
    let y = 0;
    res.forEach((pg, pageIndex) => {
      const grp = new Group();
      const reserve = pageIndex === 0 ? firstHeaderReserve : 0;
      y = top + reserve;
      for (const line of pg.lines) {
        const l = line.group;
        l.y = y;
        grp.add(l);
        y += l.height + dist;
      }
      grp.update();
      grps.push(grp);
    });
    return grps;
  }

  private addSlurTie(grp: SlurTieBase, a: S.Note, b: S.Note, ypos: number, thickness: number, clr: number, musicScale: number): void {
    const ena = this.chordEntry.get(a.chord);
    const enb = this.chordEntry.get(b.chord);
    grp.classes.add("tie-span");
    let pl = new Point(ena!.cx, ypos);
    let pr = new Point(enb!.cx, ypos);
    const dx = ena!.number!.font.size / 14;
    if (a.tiePrev !== null || a.tupletEnd) pl = pl.offset(dx, 0);
    if (b.tieNext !== null) pr = pr.offset(-dx, 0);
    pr = pr.offset(enb!.group.x - ena!.group.x, 0);
    grp.init(pl, pr, thickness, clr, musicScale);
    grp.x += ena!.group.x;
    grp.normalizeX();
    grp.normalizeY();
    this.group.add(grp);
  }

  private addSystemTieFragment(
    pl: Point,
    pr: Point,
    thickness: number,
    clr: number,
    side: TieFragment,
    musicScale: number,
  ): void {
    if (pr.x <= pl.x + 1e-6) return;
    const grp = new Tie(side);
    grp.classes.add("tie-span");
    grp.classes.add(`tie-system-${side}`);
    grp.init(pl, pr, thickness, clr, musicScale);
    this.group.add(grp);
  }

  private addTie(opt: LayoutOptions): void {
    const thickness = opt.musicLength(opt.slurTieThickness);
    const noteEntries = this.entries.filter((entry): entry is NoteEntry =>
      entry instanceof NoteEntry && this.chordEntry.get(entry.chord) === entry);
    if (noteEntries.length === 0) return;
    const firstNote = noteEntries[0];
    const lastNote = noteEntries[noteEntries.length - 1];
    const firstCenter = firstNote.group.x + firstNote.cx;
    const lastCenter = lastNote.group.x + lastNote.cx;
    const finalBarline = [...this.entries].reverse().find((entry): entry is Barline =>
      entry instanceof Barline);
    const finalBarlineItem = finalBarline?.entryItem();
    const finalBarlineCenter = finalBarline && finalBarlineItem
      ? finalBarline.group.x + finalBarlineItem.x + finalBarlineItem.width / 2
      : lastCenter + opt.numberSize * 0.62;
    // Piano/ensemble systems reserve roughly 0.62 number-heights between the
    // brace-side line and the first rhythmic anchor.  Starting half a number
    // to the left of that anchor keeps an incoming tie inside this reserved
    // strip instead of crossing the brace.
    const leftBoundary = firstCenter - opt.numberSize * 0.5;
    const rightBoundary = Math.max(
      lastCenter + opt.numberSize * 0.42,
      finalBarlineCenter - opt.numberSize * 0.1,
    );

    for (const e of noteEntries) {
      const nt = e.chord.notes.find((note) => note.tieStart && note.tieNext !== null);
      if (!nt) continue;
      const ent = this.chordEntry.get(nt.chord);
      if (!ent) {
        console.error("no entry for tied");
        continue;
      }
      const endCh = nt.tieNext?.chord;
      const endEntry = endCh ? this.chordEntry.get(endCh) : undefined;
      if (endEntry) {
        const ypos = Math.min(this.tiedTop(e, opt, true), this.tiedTop(endEntry, opt, false));
        this.addSlurTie(new Tie(), nt, nt.tieNext!, ypos, thickness, opt.color, opt.musicLength(1));
      } else if (nt.tieNext) {
        const dx = e.number!.font.size / 14;
        const startX = e.group.x + e.cx + (nt.tiePrev !== null ? dx : 0);
        const ypos = this.tiedTop(e, opt, true);
        this.addSystemTieFragment(
          new Point(startX, ypos),
          new Point(Math.max(rightBoundary, startX + opt.numberSize * 0.42), ypos),
          thickness,
          opt.color,
          "outgoing",
          opt.musicLength(1),
        );
      }
    }

    // The source note of a tie can live on the previous system or page.  Draw
    // the second fragment independently on the destination line; otherwise the
    // continuation is correctly grey and silent but appears to have no tie.
    for (const e of noteEntries) {
      const nt = e.chord.notes.find((note) =>
        note.tieEnd &&
        note.tiePrev !== null &&
        !this.chordEntry.has(note.tiePrev.chord));
      if (!nt || !nt.tiePrev) continue;
      const dx = e.number!.font.size / 14;
      const endX = e.group.x + e.cx - (nt.tieNext !== null ? dx : 0);
      const ypos = this.tiedTop(e, opt, false);
      this.addSystemTieFragment(
        new Point(Math.min(leftBoundary, endX - opt.numberSize * 0.42), ypos),
        new Point(endX, ypos),
        thickness,
        opt.color,
        "incoming",
        opt.musicLength(1),
      );
    }
  }
  private tiedTop(ent: NoteEntry, opt: LayoutOptions, left: boolean): number {
    let res = ent.entryTop(opt);
    const nt = ent.chord.notes[0];
    if (left) {
      if (nt.tupletBegin) res -= opt.numberSize / 2;
    } else {
      if (nt.tupletEnd) res -= opt.numberSize / 2;
    }
    return res;
  }
  private slurTop(ent: NoteEntry, opt: LayoutOptions, left: boolean): number {
    let res = ent.entryTop(opt);
    if (left) {
      if (ent.chord.notes.some((note) => note.tieStart)) res -= opt.numberSize / 8;
    } else {
      if (ent.chord.notes.some((note) => note.tieEnd)) res -= opt.numberSize / 8;
    }
    if (ent.chord.notes.some((note) => note.tupletEnd || note.tupletBegin)) {
      res -= opt.numberSize / 2;
    }
    return res;
  }
  private addSlur(opt: LayoutOptions): void {
    const thickness = opt.musicLength(opt.slurTieThickness);
    const noteEntries = this.entries.filter((entry): entry is NoteEntry => entry instanceof NoteEntry);
    for (const e of this.entries) {
      if (!(e instanceof NoteEntry)) continue;
      const nt = e.chord.notes[0];
      if (!e.chord.slurStart) continue;
      const endCh = e.chord.slurEndChord;
      const endEntry = endCh ? this.chordEntry.get(endCh) : undefined;
      if (!endEntry) continue;
      const startIndex = noteEntries.indexOf(e);
      const endIndex = noteEntries.indexOf(endEntry);
      const span = startIndex >= 0 && endIndex >= startIndex
        ? noteEntries.slice(startIndex, endIndex + 1)
        : [e, endEntry];
      // The arc belongs above the tallest chord it crosses, not merely above
      // its two endpoints. Otherwise a middle vertical chord cuts through it.
      const ypos = Math.min(...span.map((entry, index) =>
        this.slurTop(entry, opt, index === 0)));
      const nb = endCh!.notes[0];
      const slur = new Slur();
      // Every rendered occurrence refers to the same semantic start chord.
      slur.data = e.chord;
      slur.classes.add("jianpu-slur");
      this.addSlurTie(slur, nt, nb, ypos, thickness, opt.color, opt.musicLength(1));
    }
  }

  private layoutRhythmically(
    width: number,
    height: number,
    opt: LayoutOptions,
    firstHeaderReserve: number,
    tempoMarks: readonly S.TempoMark[],
  ): Group[] {
    interface MeasureRecord {
      index: number;
      entries: Entry[];
      pickup: boolean;
      displayNumber: number | null;
      breakBefore: boolean;
      pageBefore: boolean;
      forceAfter: boolean;
      pageAfter: boolean;
    }

    const records: MeasureRecord[] = [];
    const byIndex = new Map<number, MeasureRecord>();
    const pendingBefore = new Map<number, boolean>();
    let current: MeasureRecord | null = null;
    for (const entry of this.entries) {
      if (entry instanceof LineBreak) {
        const target = entry.syncMeasure >= 0 ? byIndex.get(entry.syncMeasure) : current;
        if (target) {
          target.forceAfter = true;
          target.pageAfter ||= entry.newPage;
        } else if (entry.syncMeasure >= 0) {
          pendingBefore.set(entry.syncMeasure, entry.newPage);
        }
        continue;
      }
      let record = byIndex.get(entry.syncMeasure);
      if (!record) {
        record = {
          index: entry.syncMeasure,
          entries: [],
          pickup: entry.syncPickup,
          displayNumber: entry.syncDisplayNumber,
          breakBefore: pendingBefore.has(entry.syncMeasure),
          pageBefore: pendingBefore.get(entry.syncMeasure) ?? false,
          forceAfter: false,
          pageAfter: false,
        };
        records.push(record);
        byIndex.set(entry.syncMeasure, record);
      }
      record.entries.push(entry);
      current = record;
    }

    const measureOptions = horizontalMeasureOptions(opt);
    const measures: HorizontalMeasureLayout<Entry>[] = records.map((record) => {
      const barDuration = record.entries
        .filter((entry): entry is Barline => entry instanceof Barline)
        .reduce((duration, entry) => Math.max(duration, entry.syncTick.toFloat()), 0);
      const first = record.entries.find((entry) => !isFloatingAnnotation(entry));
      const meterDuration = first ? first.syncBeats * 4 / first.syncBeatType : 4;
      const duration = record.pickup && barDuration > 1e-8
        ? barDuration
        : Math.max(barDuration, meterDuration);
      return buildMeasureLayout(
        record.index,
        duration,
        record.entries.filter((entry) => !isFloatingAnnotation(entry)).map(measuredRhythmItem),
        measureOptions,
        {
          ...record,
          widthWeight: record.pickup ? Math.max(0.12, duration / Math.max(duration, meterDuration)) : 1,
          countInTarget: !record.pickup,
        },
      );
    });
    const systems = packMeasureSystems(
      measures,
      width,
      opt.engravingStyle.measuresPerSystem,
      opt.engravingStyle.justifyLastSystem,
    );

    const lines: Line[] = [];
    for (const system of systems) {
      const line = new Line();
      line.group.classes.add("rhythmic-system");
      for (const measure of system.measures) {
        for (const column of measure.columns) {
          for (const entry of column.items) {
            line.addEntry(entry);
            entry.group.x = measure.x + column.x - entryRhythmAnchor(entry);
          }
        }
      }
      // Attach non-rhythmic labels after columns are positioned. They retain
      // their beat anchor without consuming any horizontal spacing.
      for (const measure of system.measures) {
        const record = records.find((item) => item.index === measure.index);
        for (const entry of record?.entries ?? []) {
          if (isFloatingAnnotation(entry)) line.addEntry(entry);
        }
      }
      line.positionFloatingAnnotations();
      const lastMeasure = system.measures[system.measures.length - 1];
      if (lastMeasure?.forceAfter || system.pageAfter) {
        const lineBreak = new LineBreak();
        lineBreak.newPage = system.pageAfter;
        line.addEntry(lineBreak);
      }
      const widthAnchor = new GraphicLine();
      widthAnchor.strokeColor = 0x00000000;
      widthAnchor.strokeWidth = 0;
      widthAnchor.p0 = new Point(0, 0);
      widthAnchor.p1 = new Point(system.width, 0);
      line.group.add(widthAnchor);

      line.addBeams(opt);
      line.addTuplet(opt);
      line.addTie(opt);
      line.addSlur(opt);
      line.updateLyricY(opt);
      line.positionKeySignatures(opt);
      line.positionScoreTexts(opt);
      line.addSingleTempoMarks(opt, tempoMarks);
      line.positionAnnotationCollisions(opt);
      const numberedMeasure = system.measures.find((measure) => measure.displayNumber !== null);
      if (numberedMeasure) {
        addSystemMeasureNumber(line.group, numberedMeasure.x, numberedMeasure.displayNumber, opt);
      }
      line.group.normalizeY();
      line.group.update();
      line.addRhythmGuide(opt);
      fitSystemToWidth(line.group, width);
      lines.push(line);
    }
    return this.layoutVertically(lines, opt, height, firstHeaderReserve);
  }

  layout(
    width: number,
    height: number,
    opt: LayoutOptions,
    firstHeaderReserve = 0,
    tempoMarks: readonly S.TempoMark[] = [],
  ): Group[] {
    if (opt.engravingStyle.rhythmicSpacingEnabled) {
      return this.layoutRhythmically(width, height, opt, firstHeaderReserve, tempoMarks);
    }
    this.calcXPos(opt);
    const lines = this.doLineBreak(width);
    for (const l of lines) {
      this.updateXPos(l, width, opt.maxHorizontalScale, opt.engravingStyle.noteGapScale);
      l.positionFloatingAnnotations();
      l.addBeams(opt);
      l.addTuplet(opt);
      l.addTie(opt);
      l.addSlur(opt);
      l.updateLyricY(opt);
      l.positionKeySignatures(opt);
      l.positionScoreTexts(opt);
      l.addSingleTempoMarks(opt, tempoMarks);
      l.positionAnnotationCollisions(opt);
      const numberedEntry = l.entries.find((entry) => entry.syncDisplayNumber !== null);
      if (numberedEntry) {
        addSystemMeasureNumber(
          l.group,
          numberedEntry.group.x + entryRhythmAnchor(numberedEntry),
          numberedEntry.syncDisplayNumber,
          opt,
        );
      }
      l.group.normalizeY();
      l.group.update();
      l.addRhythmGuide(opt);
      fitSystemToWidth(l.group, width);
    }
    return this.layoutVertically(lines, opt, height, firstHeaderReserve);
  }

  private rhythmAnchorX(entry: Entry): number {
    if (entry instanceof NoteEntry && entry.number) {
      return entry.group.x + entry.number.x + entry.number.cx;
    }
    const item = entry.entryItem();
    return entry.group.x + (item ? item.x + item.width / 2 : entry.group.width / 2);
  }

  private addSingleTempoMarks(opt: LayoutOptions, marks: readonly S.TempoMark[]): void {
    if (marks.length === 0) return;
    const positioned = this.entries
      .filter((entry) => entry.syncSourceMeasure >= 0)
      .map((entry) => ({ entry, x: this.rhythmAnchorX(entry) }));
    const contentTop = this.group.childrenBound.top;
    addTempoAnnotations(
      this.group,
      marks,
      positioned,
      opt,
      (_mark, marker) => contentTop - marker.height - opt.numberSize * 0.18,
    );
  }

  /** Keep key-change labels above the actual highest note in this line. */
  private positionKeySignatures(opt: LayoutOptions): void {
    const keys = this.entries.filter((entry): entry is KeySig => entry instanceof KeySig);
    if (keys.length === 0) return;
    const notes = this.entries.filter((entry): entry is NoteEntry => entry instanceof NoteEntry);
    if (notes.length === 0) return;
    const contentTop = Math.min(...notes.map((entry) =>
      entry.group.y + entry.group.childrenBound.top));
    // Local key changes need a full annotation tier above the highest chord.
    // The extra half-character clearance keeps `1=X` from looking attached to
    // an octave dot while its zero-width rhythmic entry leaves note x-positions
    // unchanged.
    const clearance = opt.numberSize * 0.68;
    for (const key of keys) {
      // childrenBound is local to the key group: solve for its y so the
      // bottom edge clears the tallest chord by a stable engraving gap.
      key.group.y = contentTop - clearance - key.group.childrenBound.bottom;
    }
  }

  /** Snap floating key/text labels to the already laid-out rhythmic anchors. */
  positionFloatingAnnotations(): void {
    const anchors = this.entries
      .filter((entry) => entry instanceof NoteEntry || entry instanceof Barline)
      .map((entry) => ({ entry, x: this.rhythmAnchorX(entry) }));
    for (const entry of this.entries.filter(isFloatingAnnotation)) {
      const x = rhythmicPositionX(entry.syncSourceMeasure, entry.syncTick.toFloat(), anchors);
      if (x !== null) entry.group.x = x - entryRhythmAnchor(entry);
    }
  }

  /** Text instructions float above the rhythmic column just like tempo/key
   * marks. They keep zero rhythmic width and clear the actual tallest chord,
   * including octave dots and vertical chord stacks. */
  private positionScoreTexts(opt: LayoutOptions): void {
    const texts = this.entries.filter((entry): entry is ScoreTextEntry =>
      entry instanceof ScoreTextEntry
      && (entry.group.data as S.ScoreTextMark | null)?.placement !== "below");
    if (texts.length === 0) return;
    const notes = this.entries.filter((entry): entry is NoteEntry => entry instanceof NoteEntry);
    if (notes.length === 0) return;
    const keys = this.entries.filter((entry): entry is KeySig => entry instanceof KeySig);
    const contentTop = Math.min(...notes.map((entry) =>
      entry.group.y + entry.group.childrenBound.top));
    for (const text of texts) {
      const sharesKeyColumn = keys.some((key) => key.syncMeasure === text.syncMeasure
        && key.syncTick.equals(text.syncTick));
      const clearance = opt.numberSize * (sharesKeyColumn ? 1.35 : 0.45);
      text.group.y = contentTop - clearance - text.group.childrenBound.bottom;
    }
  }

  /**
   * Put local annotations (key changes, text and tempo/rit./accel. marks) on
   * one shared tier, then raise only the labels whose horizontal bounds would
   * collide.  These labels are non-rhythmic and therefore never participate
   * in measure width calculation; their vertical tier is the only layout
   * adjustment they are allowed to make.
   */
  private positionAnnotationCollisions(opt: LayoutOptions): void {
    const notes = this.entries.filter((entry): entry is NoteEntry => entry instanceof NoteEntry);
    if (notes.length === 0) return;
    const contentTop = Math.min(...notes.map((entry) =>
      entry.group.y + entry.group.childrenBound.top));
    const groups: Group[] = [
      ...this.entries
        .filter((entry) => entry instanceof KeySig || entry instanceof ScoreTextEntry)
        .map((entry) => entry.group),
      ...this.group.children.filter((child) => child.classes.has("tempo-annotation"))
        .filter((child): child is Group => child instanceof Group),
    ];
    stackFloatingAnnotationGroups(this.group, groups, contentTop, opt);
  }

  /** Top of musical glyphs only, excluding key/time/text annotations. */
  musicalContentTop(): number {
    const musical = this.entries.filter((entry) =>
      entry instanceof NoteEntry || entry instanceof Barline);
    if (musical.length === 0) return 0;
    return Math.min(...musical.map((entry) =>
      entry.group.y + entry.group.childrenBound.top));
  }

  rhythmGuideEntries(offsetX = 0): Array<{ entry: Entry; x: number }> {
    return this.entries
      .filter((entry) => entry.syncMeasure >= 0 && (entry instanceof NoteEntry || entry instanceof Barline))
      .map((entry) => ({ entry, x: offsetX + this.rhythmAnchorX(entry) }));
  }

  addRhythmGuide(
    opt: LayoutOptions,
    positionedEntries: Array<{ entry: Entry; x: number }> = this.rhythmGuideEntries(),
    target: Group = this.group,
    baselineY = this.group.height + opt.numberSize * 0.46,
    updateTarget = true,
  ): void {
    const style = opt.engravingStyle;
    if (!style.rhythmGuideEnabled) return;
    const byMeasure = new Map<number, Array<{ entry: Entry; x: number }>>();
    for (const positioned of positionedEntries) {
      const list = byMeasure.get(positioned.entry.syncMeasure) ?? [];
      list.push(positioned);
      byMeasure.set(positioned.entry.syncMeasure, list);
    }
    if (byMeasure.size === 0) return;

    const strokeWidth = rhythmGuideStrokeWidth(opt.musicLength(1), style.contentScale);
    for (const [measureIndex, entries] of byMeasure) {
      const geometry = buildRhythmGuideGrid(entries, style);
      if (!geometry || geometry.gridAnchors.length === 0) continue;

      const baseline = new GraphicLine();
      baseline.classes.add("rhythm-guide-line");
      baseline.classes.add(`rhythm-guide-measure-${measureIndex}`);
      baseline.strokeColor = RHYTHM_GUIDE_STYLE.color;
      baseline.strokeWidth = strokeWidth;
      baseline.p0 = new Point(geometry.gridAnchors[0].x, baselineY);
      baseline.p1 = new Point(geometry.endX, baselineY);
      target.add(baseline);

      for (const anchor of geometry.gridAnchors) {
        const majorRatio = anchor.tick / geometry.majorStep;
        const major = Math.abs(majorRatio - Math.round(majorRatio)) < 1e-7;
        const activeDotted = style.rhythmGuideDotted && !anchor.muted;
        const mark = new GraphicLine();
        mark.classes.add("rhythm-guide-tick");
        mark.classes.add(`rhythm-guide-measure-${measureIndex}`);
        mark.classes.add(major ? "rhythm-guide-major" : "rhythm-guide-minor");
        if (style.rhythmGuideDotted) {
          mark.classes.add(activeDotted ? "rhythm-guide-dotted" : "rhythm-guide-muted");
        }
        if (major) {
          mark.classes.add(`rhythm-guide-beat-${Math.round(majorRatio)}`);
        }
        mark.strokeColor = anchor.muted ? RHYTHM_GUIDE_STYLE.mutedColor : RHYTHM_GUIDE_STYLE.color;
        mark.strokeWidth = strokeWidth;
        const height = opt.musicLength(rhythmGuideTickHeight(major, style.rhythmGuideDotted, Boolean(anchor.muted)));
        mark.p0 = new Point(anchor.x, baselineY);
        mark.p1 = new Point(anchor.x, baselineY - height);
        target.add(mark);
      }
    }
    if (updateTarget) target.update();
  }

  private getEntry(ch: S.Chord): NoteEntry | null {
    return this.chordEntry.get(ch) ?? null;
  }

  addTuplet(opt: LayoutOptions, suppressedTuplets: ReadonlySet<S.Tuplet> = new Set()): void {
    const tuplets = new Set<S.Tuplet>();
    for (const e of this.entries) {
      if (!(e instanceof NoteEntry)) continue;
      for (const t of e.chord.notes.map((note) => note.tuplet)) {
        if (!t || t.ornamentProxy || suppressedTuplets.has(t)) continue;
        tuplets.add(t);
      }
    }
    // Distinct real ranges need distinct marks, even when the voice clocks
    // overlap. Merge only coincident voice-local spans on this same line.
    const clusters: S.Tuplet[][] = [];
    for (const tuplet of [...tuplets].sort((left, right) => {
      const a = tupletAbsoluteRange(left), b = tupletAbsoluteRange(right);
      return a.start - b.start || b.end - a.end;
    })) {
      const matching = tuplet.scope === "voice"
        ? clusters.find((items) => items.every((item) => item.scope === "voice")
          && sameTupletRange(items[0], tuplet))
        : undefined;
      if (matching) {
        matching.push(tuplet);
      } else {
        clusters.push([tuplet]);
      }
    }
    const numberSize = opt.numberFont.size;
    for (const cluster of clusters) {
      const t = [...cluster].sort((left, right) => {
        const a = tupletAbsoluteRange(left), b = tupletAbsoluteRange(right);
        return (b.end - b.start) - (a.end - a.start) || a.start - b.start;
      })[0];
      const members = [...new Set(cluster.flatMap((tuplet) => tuplet.memberChords()))];
      const memberEntries = members
        .map((member) => this.getEntry(member))
        .filter((entry): entry is NoteEntry => entry !== null)
        .sort((left, right) => {
          const leftX = left.group.pos(this.group).x + left.cx;
          const rightX = right.group.pos(this.group).x + right.cx;
          return leftX - rightX;
        });
      const start = memberEntries[0] ?? this.getEntry(t.first.chord);
      if (!start) {
        console.error("no begin entry for tuplet");
        continue;
      }
      const end = memberEntries[memberEntries.length - 1] ?? this.getEntry(t.last.chord);
      if (!end) {
        console.error("no end entry for tuplet");
        continue;
      }
      // The first/last Tuplet pointers can refer to empty members. Use every
      // rendered member for the visible span so a group with only its middle
      // attack still gets the correct width and vertical clearance.
      const leftEntry = memberEntries[0] ?? start;
      const rightEntry = memberEntries[memberEntries.length - 1] ?? end;
      const leftItem = leftEntry.entryItem()! as JpNumber;
      const rightItem = rightEntry.entryItem()! as JpNumber;
      const left = leftItem.pos(this.group).x + leftItem.cx;
      let right = rightItem.pos(this.group).x + rightItem.cx;
      // Three equal written cells can be merged into one dotted member.  It
      // is still a real 3:2 tuplet (and remains selectable/serializable), but
      // a bracket around one note is visual noise: engrave only the numeral
      // directly above that note.  Ordinary multi-member tuplets keep their
      // two hooks even when their anchors happen to be close together.
      const singleFilledMember = cluster.length === 1 && members.length === 1
        && t.first === t.last
        && !members[0].rest
        && members[0].dot > 0;
      // A legal tuplet may use one long dotted member or two unequal members
      // rather than three separate noteheads. In that case first===last (or
      // both anchors are very close), so use the exact rhythmic end of the
      // member as the bracket's right edge instead of drawing a zero-width 3.
      if (!singleFilledMember && (start === end || right - left < numberSize * 0.3)) {
        const endTick = rightEntry.chord.position
          .plus(rightEntry.chord.duration ?? new Fraction(0)).toFloat();
        const rhythmicEnd = rhythmicPositionX(
          rightEntry.chord.measure.index,
          endTick,
          this.rhythmGuideEntries(),
        );
        if (rhythmicEnd !== null) right = Math.max(right, rhythmicEnd);
      }
      if (end.beginOfSlurTied) right -= opt.numberSize / 14;
      const width = Math.max(0, right - left);
      const memberTop = memberEntries.length > 0
        ? Math.min(...memberEntries.map((entry) => entry.entryTop(opt)))
        : Math.min(start.entryTop(opt), end.entryTop(opt));
      // `entryTop` is the top of the musical glyph. The old group origin was
      // exactly that top, leaving the numeral/bracket in the glyph's bounds
      // whenever only the middle member carried visible content. Reserve a
      // full annotation tier above all members (including octave dots).
      const ypos = memberTop - numberSize * 0.62;
      const y = -numberSize * 0.25;
      const tupGrp = new Group();
      tupGrp.data = t;
      tupGrp.selectable = true;
      tupGrp.classes.add("tuplet-mark");
      tupGrp.x = left;
      tupGrp.y = ypos;
      const path = new GraphicPath();
      path.classes.add("tuplet-bracket");
      path.strokeWidth = opt.musicLength(1);
      path.fill = false;
      path.stroke = true;
      path.strokeColor = opt.color;
      path.moveTo(0, 0);
      path.lineTo(0, y);
      path.lineTo(width / 2 - numberSize / 3, y);
      path.moveTo(width, 0);
      path.lineTo(width, y);
      path.lineTo(width / 2 + numberSize / 3, y);
      const txt = new SmuflText(opt);
      txt.classes.add("tuplet-number");
      txt.color = opt.color;
      txt.text = String(t.ratioNumerator).replace(/\d/g,
        digit => String.fromCharCode(GlyphCodes.tuplet0.charCodeAt(0) + Number(digit)));
      const w = txt.measureText();
      txt.x = width / 2 - w / 2;
      txt.y = -numberSize * 0.05;
      if (!singleFilledMember) tupGrp.add(path);
      tupGrp.add(txt);
      this.group.add(tupGrp);
    }
  }

  addBeams(opt: LayoutOptions): void {
    const groups = new Set<S.BeamGroup>();
    for (const e of this.entries) {
      if (!(e instanceof NoteEntry)) continue;
      const grp = e.chord.beamGroup;
      if (!grp) continue;
      groups.add(grp);
    }
    let maxLev = 0;
    for (const g of groups) {
      let level = 1;
      for (;;) {
        const pairs = new Map<NoteEntry, NoteEntry>();
        let start: NoteEntry | null = null;
        for (const ch of g.chords) {
          if (ch.beams < level) {
            start = null;
            continue;
          }
          if (start === null) start = this.getEntry(ch);
          if (start === null || this.getEntry(ch) === null) continue;
          pairs.set(start, this.getEntry(ch)!);
        }
        if (pairs.size === 0) break;
        maxLev = Math.max(maxLev, level);
        for (const [k, v] of pairs) {
          const l = new BeamLine(level, k, v, opt);
          this.beams.push(l);
          this.group.add(l);
        }
        level++;
      }
    }
    this.maxBeamLevel = maxLev;
  }

  updateLyricY(opt: LayoutOptions): void {
    const lyricEntries = this.entries.filter((e): e is NoteEntry =>
      e instanceof NoteEntry && e.lrc !== null);
    if (lyricEntries.length === 0) return;

    // Lyrics keep their independent text size. The historical offset was
    // measured only in number-size units, so a smaller music font let the
    // much taller CJK glyphs rise into the note band. Place the actual lyric
    // top below the bottom of this row's music, then let Group.update() carry
    // that occupied height into paired-row spacing and pagination.
    let musicBottom = 0;
    for (const e of this.entries) {
      if (!(e instanceof NoteEntry || e instanceof Barline)) continue;
      for (const child of e.group.children) {
        if (e instanceof NoteEntry && child === e.lrc) continue;
        const bound = child instanceof Group ? child.childrenBound : child.bound;
        musicBottom = Math.max(musicBottom, e.group.y + child.y + bound.bottom);
      }
    }
    for (const beam of this.beams) {
      musicBottom = Math.max(musicBottom,
        beam.y + Math.max(beam.p0.y, beam.p1.y) + beam.strokeWidth / 2);
    }
    const lyricTop = Math.min(...lyricEntries.map((e) => e.lrc!.bound.top));
    const gap = Math.max(opt.numberSize * 0.2, opt.lrcFont.size * 0.08);
    const lyricBaseline = musicBottom + gap - lyricTop;
    for (const e of lyricEntries) {
      e.lrc!.y = lyricBaseline - e.group.y;
    }
  }

  connectTextFrames(): void {
    const lrcs: Lyric[] = [];
    const numbers: TextFrame[] = [];
    for (const it of this.entries) {
      if (it instanceof Barline) {
        const tf = it.group.children[0];
        if (tf instanceof TextFrame) numbers.push(tf);
      }
      if (!(it instanceof NoteEntry)) continue;
      if (it.lrc) lrcs.push(it.lrc);
      if (it.number) numbers.push(it.number);
    }
    lrcs.forEach((it, idx) => {
      it.previous = getOrNull(lrcs, idx - 1);
      it.next = getOrNull(lrcs, idx + 1);
    });
    numbers.forEach((it, idx) => {
      it.previous = getOrNull(numbers, idx - 1);
      it.next = getOrNull(numbers, idx + 1);
    });
  }

  load(
    m: S.Measure,
    lrc: number,
    options: LayoutOptions,
    final: boolean,
    syncMeasure = m.index,
    sourcePartIndex = 0,
    keyMarks: readonly S.KeyMark[] = [],
    textMarks: readonly S.ScoreTextMark[] = [],
  ): void {
    const mark = (e: Entry, tick: Fraction, order: number): void => {
      e.syncMeasure = syncMeasure;
      e.syncSourceMeasure = m.index;
      e.syncTick = tick;
      e.syncOrder = order;
      e.syncBeats = m.time.beats;
      e.syncBeatType = m.time.beatType;
      e.syncPickup = m.pickup;
      e.syncDisplayNumber = m.displayNumber;
      e.sourcePartIndex = sourcePartIndex;
      e.group.classes.add(`measure-${syncMeasure}`);
      if (order === 3) e.group.classes.add("measure-barline");
    };
    if (m.timeChange && m.index !== 0) {
      const ts = TimeSig.fromTime(m.time, options);
      ts.sourceMeasureIndex = m.index;
      mark(ts, new Fraction(0), 1);
      this.entries.push(ts);
    }
    if (m.keyChange && m.index !== 0 && sourcePartIndex === 0) {
      const key = new KeySig(m.key, options);
      key.sourceMeasureIndex = m.index;
      mark(key, new Fraction(0), 0);
      const first = m.entries[0];
      if (first instanceof S.Chord) {
        if (first.slurStart) key.group.y -= options.numberSize / 4;
      }
      this.entries.push(key);
    }
    // Precise mid-measure key marks are rendered only on the first part of a
    // synchronized system, avoiding duplicate labels in piano/ensemble rows.
    if (sourcePartIndex === 0) {
      for (const keyMark of keyMarks) {
        if (keyMark.measure !== m.index || keyMark.offset.equals(new Fraction(0))) continue;
        const key = new S.Key();
        key.fifths = keyMark.fifths;
        const keyEntry = new KeySig(key, options);
        keyEntry.sourceMeasureIndex = keyMark.measure;
        mark(keyEntry, keyMark.offset, 0);
        this.entries.push(keyEntry);
      }
    }
    for (const textMark of textMarks) {
      if (textMark.partIndex !== sourcePartIndex || textMark.measure !== m.index) continue;
      const textEntry = new ScoreTextEntry(textMark, options);
      mark(textEntry, textMark.offset, 0);
      this.entries.push(textEntry);
    }
    let hasBarline = false;
    for (const ch of m.entries) {
      if (ch instanceof S.LineBreak) {
        const ignore = ch.pass !== null && ch.pass !== lrc;
        if (!ignore) {
          const br = new LineBreak();
          br.newPage = ch.newPage;
          mark(br, ch.position, 4);
          this.entries.push(br);
        }
        continue;
      } else if (ch instanceof S.Chord) {
        const begin = this.entries.length;
        NoteEntry.fromChord(this.entries, ch, lrc, options);
        for (let i = begin; i < this.entries.length; i++) {
          mark(this.entries[i], ch.position.plus(new Fraction(i - begin)), 2);
        }
      } else if (ch instanceof S.BarlineEntry) {
        const ent = new Barline(final, options);
        ent.update();
        mark(ent, ch.position, 3);
        this.entries.push(ent);
        hasBarline = true;
      }
    }
    if (!hasBarline) {
      const ent = new Barline(final, options);
      ent.update();
      mark(ent, m.duration, 3);
      if (this.entries[this.entries.length - 1] instanceof LineBreak) {
        this.entries.splice(this.entries.length - 1, 0, ent);
      } else {
        this.entries.push(ent);
      }
    }
  }

  /** Add beams/slurs/lyrics after piano code has assigned shared x positions. */
  finishPiano(options: LayoutOptions, suppressedTuplets: ReadonlySet<S.Tuplet> = new Set()): void {
    this.connectTextFrames();
    this.addBeams(options);
    this.addTuplet(options, suppressedTuplets);
    this.addTie(options);
    this.addSlur(options);
    this.updateLyricY(options);
    this.positionKeySignatures(options);
    this.positionScoreTexts(options);
    this.positionAnnotationCollisions(options);
    this.group.normalizeY();
    this.group.update();
  }
}

// ---------------- options / CJK util ----------------

export class CJKUtil {
  static readonly halfPunctMap: Record<string, string> = {
    "。": "｡", "，": ",", "、": "､", "？": "?", "！": "!", "：": ":", "；": ";",
  };
  static toHalfWidth(s: string): string {
    let res = "";
    for (const c of s) res += CJKUtil.halfPunctMap[c] ?? c;
    return res;
  }
}

export class LayoutOptions {
  static charBound(font: Font, ch: string): Rect {
    return font.charBound(ch);
  }

  color = Colors.black;
  lrcFont: Font;
  numberFont: Font;
  smuflFont: Font;
  smuflMeta = new MetaData();
  titleSize = 48;
  creditSize = 36;

  smuflAsPath = false;
  halfWidthPunct = true;
  ignoreVerseNumber = true;
  slurTieThickness = 3.2;
  staffDist = 0;
  marginTop: number;
  marginBottom: number;
  marginLeft = 50;
  maxLineDist: number;
  maxHorizontalScale = 2.0;
  jpBeamDist: number;
  engravingStyle: EngravingStyle = normalizeEngravingStyle();

  constructor(public fontSize: number) {
    // Original used 苹方-简 / Microsoft YaHei; in the webview we rely on the
    // system CJK font via a CSS stack.
    const cjk = "PingFang SC, Microsoft YaHei, Microsoft YaHei UI, 微软雅黑, Source Han Sans SC, Noto Sans CJK SC, Yu Gothic UI, Meiryo, Malgun Gothic, Arial Unicode MS, SimSun, sans-serif";
    this.lrcFont = new Font(cjk, fontSize);
    this.numberFont = new Font(cjk, fontSize);
    this.smuflFont = new Font("Bravura", fontSize);
    this.marginTop = fontSize * 1.5;
    this.marginBottom = fontSize * 3;
    this.maxLineDist = fontSize * 0.75;
    this.jpBeamDist = fontSize / 8;
    this.applyEngravingStyle(this.engravingStyle);
  }

  get lrcSize(): number {
    return this.lrcFont.size;
  }
  set lrcSize(v: number) {
    this.lrcFont = this.lrcFont.makeWithSize(v);
  }
  get numberSize(): number {
    return this.numberFont.size;
  }
  set numberSize(v: number) {
    this.numberFont = this.numberFont.makeWithSize(v);
  }

  applyEngravingStyle(style: Partial<EngravingStyle>): void {
    this.engravingStyle = normalizeEngravingStyle(style);
    this.lrcFont = new Font(this.lrcFont.family, this.fontSize * this.engravingStyle.contentScale);
    this.numberFont = new Font(
      this.lrcFont.family,
      this.fontSize * this.engravingStyle.numberScale * this.musicLength(1),
      this.engravingStyle.numberBold,
    );
    this.smuflFont = new Font("Bravura", this.fontSize * this.musicLength(1));
    this.jpBeamDist = this.numberSize / 8;
    this.maxLineDist = this.fontSize * this.engravingStyle.contentScale * 0.75;
  }

  /** Former music size, retained for all publication-header typography. */
  get publicationUnit(): number {
    return this.fontSize * this.engravingStyle.contentScale * this.engravingStyle.numberScale;
  }

  /** Unscaled point sizes used when a document has no individual override. */
  headerTypographyDefaults(): HeaderTypography {
    const style = this.engravingStyle;
    const unit = this.fontSize * style.numberScale;
    const credit = unit * 0.52 * style.publicationCreditScale;
    return { title: Math.min(this.titleSize, unit * 1.25) * style.publicationTitleScale,
      subtitle: unit * 0.62 * style.publicationSubtitleScale,
      lyricist: credit, composer: credit, arranger: credit };
  }

  /** Convert a fixed music-space length at 100% into page units once. */
  musicLength(value: number): number {
    return value * this.engravingStyle.notationScale * this.engravingStyle.contentScale;
  }

  numberBound(ch: string): Rect {
    return LayoutOptions.charBound(this.numberFont, ch);
  }

  octaveDotDiameter(): number {
    return Math.max(this.musicLength(0.5), this.numberSize * 0.16 * this.engravingStyle.octaveDotScale);
  }

  octaveDotGap(): number {
    return Math.max(this.musicLength(0.35), this.numberSize * 0.055 * this.engravingStyle.octaveDotDistance);
  }

  /** Fixed blank space between notation systems; it also drives pagination. */
  systemGap(): number {
    return Math.max(this.staffDist, this.numberSize * 2 * this.engravingStyle.systemGapScale);
  }
}

interface PianoChunk {
  right: Entry[];
  left: Entry[];
  pickup: boolean;
  displayNumber: number | null;
  forceAfter: boolean;
  pageAfter: boolean;
  breakBefore: boolean;
  pageBefore: boolean;
}

interface PianoSystem {
  group: Group;
  pageAfter: boolean;
}

interface CachedPianoMeasure {
  key: readonly [string | undefined, string | undefined, string];
  chunk: PianoChunk;
  horizontal: HorizontalMeasureLayout<Entry> | null;
  rendered: boolean;
}

interface CachedPianoSystem {
  measures: CachedPianoMeasure[];
  positions: string;
  system: PianoSystem;
}

interface PianoSystemGeometry {
  systemLeftX: number;
  musicStart: number;
  braceWidth: number;
  braceLeft: number;
  instrumentFont: Font;
  instrumentX: number;
}

interface EnsembleChunk {
  rows: Entry[][];
  pickup: boolean;
  displayNumber: number | null;
  forceAfter: boolean;
  pageAfter: boolean;
  breakBefore: boolean;
  pageBefore: boolean;
}

interface EnsembleGroup {
  name: string;
  rows: number[];
}

interface EnsembleSystemGeometry {
  bracketLeft: number;
  labelX: number;
  braceLeft: number;
  braceWidth: number;
  systemLeftX: number;
  musicStart: number;
  instrumentFont: Font;
}

interface PianoSlot {
  measure: number;
  tick: Fraction;
  order: number;
  entries: Entry[];
  left: number;
  right: number;
  x: number;
}

function pianoEntryAnchor(e: Entry): number {
  const it = e.entryItem();
  if (it === null) return e.group.width / 2;
  if (e instanceof NoteEntry && e.number) return it.x + e.number.cx;
  return it.x + it.width / 2;
}

function pianoSlotKey(e: Entry): string {
  if (e instanceof Barline) return `${e.syncMeasure}|bar|${e.syncOrder}`;
  return `${e.syncMeasure}|${e.syncTick.toString()}|${e.syncOrder}`;
}

/** Assign one shared rhythmic x-axis to a right/left pair; returns used width. */
function alignPianoEntries(
  right: Entry[],
  left: Entry[],
  opt: LayoutOptions,
  targetWidth: number | null,
): number {
  const slotsByKey = new Map<string, PianoSlot>();
  for (const e of [...right, ...left].filter((entry) => !isFloatingAnnotation(entry))) {
    e.update();
    const key = pianoSlotKey(e);
    let slot = slotsByKey.get(key);
    if (!slot) {
      slot = {
        measure: e.syncMeasure,
        tick: e.syncTick,
        order: e.syncOrder,
        entries: [],
        left: 0,
        right: 0,
        x: 0,
      };
      slotsByKey.set(key, slot);
    } else if (e instanceof Barline && e.syncTick.compareTo(slot.tick) > 0) {
      slot.tick = e.syncTick;
    }
    slot.entries.push(e);
    const anchor = pianoEntryAnchor(e);
    const bounds = e.group.childrenBound;
    // A shared wave is drawn after row layout. Its reserved negative extent,
    // just like a local wave/accidental, must also count in legacy spacing.
    slot.left = Math.max(slot.left, anchor - bounds.left);
    slot.right = Math.max(slot.right, Math.max(0, bounds.right - anchor));
  }
  const slots = [...slotsByKey.values()].sort((a, b) =>
    a.measure - b.measure || a.tick.compareTo(b.tick) || a.order - b.order,
  );
  if (slots.length === 0) return 0;

  slots[0].x = slots[0].left;
  for (let i = 1; i < slots.length; i++) {
    const prev = slots[i - 1];
    const cur = slots[i];
    const nearBarline = prev.order === 3 || cur.order <= 1;
    const gap = opt.numberSize * (nearBarline ? 0.62 : 0.5) * opt.engravingStyle.noteGapScale;
    cur.x = prev.x + prev.right + gap + cur.left;
  }
  let used = slots[slots.length - 1].x + slots[slots.length - 1].right;
  if (targetWidth !== null && slots.length > 1 && targetWidth > used) {
    // Publication-style piano numbered notation aligns every system, including
    // sparse final systems, to the same right edge (the final double barline).
    const extra = targetWidth - used;
    for (let i = 1; i < slots.length; i++) slots[i].x += (extra * i) / (slots.length - 1);
    used += extra;
  }
  for (const slot of slots) {
    for (const e of slot.entries) e.group.x = slot.x - pianoEntryAnchor(e);
  }
  return used;
}

export class Layout {
  options: LayoutOptions;
  pages: Group[] = [];
  private _rhythmInputSpans: RhythmInputSpan[] = [];
  private pianoInputGeometry = new WeakMap<PageItem, {
    pageIndex: number; x: number; y: number; spans: RhythmInputSpan[];
  }>();
  private pianoMeasureCache: CachedPianoMeasure[] = [];
  private pianoSystemCache: CachedPianoSystem[] = [];
  private pianoSnapshot: ScoreLayoutSnapshot | null = null;
  private pianoCacheContext = "";
  private pianoCacheMeta: MetaData | null = null;
  private reusePianoMeasures = false;
  constructor(public fontSize: number) {
    this.options = new LayoutOptions(fontSize);
  }

  clearIncrementalCache(): void {
    this.pianoMeasureCache = [];
    this.pianoSystemCache = [];
    this.pianoSnapshot = null;
    this.pianoCacheContext = "";
  }

  /** Read-only hit regions for score input; these never become SVG objects. */
  get rhythmInputSpans(): readonly RhythmInputSpan[] {
    return this._rhythmInputSpans;
  }

  private rebuildRhythmInputSpans(): void {
    type Hit = { entry: Entry; page: Group; container: PageItem };
    const hits: Hit[] = [];
    const spans: RhythmInputSpan[] = [];
    const pageIndexes = new Map(this.pages.map((page, index) => [page, index]));
    const visit = (item: PageItem, page: Group): void => {
      // Piano layout reuses a complete system only when its music and packed
      // columns match. Hit geometry is also reusable at the same page origin.
      const cached = this.pianoInputGeometry.get(item);
      if (cached && cached.pageIndex === pageIndexes.get(page)) {
        const pos = item.pos(page);
        if (cached.x === page.x + pos.x && cached.y === page.y + pos.y) {
          for (const span of cached.spans) spans.push(span);
          return;
        }
      }
      if (item.data instanceof NoteEntry || item.data instanceof Barline) {
        const entry = item.data;
        let container: PageItem = entry.line.group;
        let parent = container.parent;
        while (parent) {
          if (parent.classes.has("piano-system") || parent.classes.has("ensemble-system")) {
            container = parent;
            break;
          }
          parent = parent.parent;
        }
        hits.push({ entry, page, container });
      }
      for (const child of item.children) visit(child, page);
    };
    this.pages.forEach((page) => visit(page, page));

    const grouped = new Map<PageItem, Map<number, Map<number, Hit[]>>>();
    for (const hit of hits) {
      if (hit.entry.syncMeasure < 0) continue;
      const byGroup = grouped.get(hit.container) ?? new Map<number, Map<number, Hit[]>>();
      const byMeasure = byGroup.get(hit.entry.sourceGroupIndex) ?? new Map<number, Hit[]>();
      const measure = byMeasure.get(hit.entry.syncMeasure) ?? [];
      measure.push(hit);
      byMeasure.set(hit.entry.syncMeasure, measure);
      byGroup.set(hit.entry.sourceGroupIndex, byMeasure);
      grouped.set(hit.container, byGroup);
    }
    for (const [container, byGroup] of grouped) {
      const firstSpan = spans.length;
      for (const byMeasure of byGroup.values()) {
        const firstHit = [...byMeasure.values()][0]?.[0];
        if (!firstHit) continue;
        const page = firstHit.page;
        // `PageItem.pos(page)` deliberately stops before the page root. The
        // rendered SVG still applies the page root's margin translation,
        // though, so input spans must add that transform back. Otherwise all
        // hit/grid coordinates sit one page margin left/up from the visible
        // rhythm ruler (about 60 px at the normal browser scale).
        const containerLocal = container.pos(page);
        const containerPos = new Point(
          page.x + containerLocal.x,
          page.y + containerLocal.y,
        );
        const content = container.childrenBound;
        const yTop = containerPos.y + content.top;
        const yBottom = containerPos.y + container.height
          + (this.options.engravingStyle.rhythmGuideEnabled ? 0 : this.options.numberSize * 0.46);
        for (const [measureIndex, measureHits] of byMeasure) {
        const anchors = measureHits.map(({ entry }) => ({
          entry,
          x: page.x + entry.group.pos(page).x + entryRhythmAnchor(entry),
        }));
        if (anchors.length === 0) continue;
        const nonBars = anchors.filter(({ entry }) => !(entry instanceof Barline));
        const geometry = buildRhythmGuideGrid(
          anchors.map(({ entry, x }) => ({ entry, x })),
          this.options.engravingStyle,
        );
        if (!geometry) continue;
        const start = geometry.gridAnchors[0]?.x
          ?? Math.min(...(nonBars.length > 0 ? nonBars : anchors).map((item) => item.x));
        const end = geometry.endX;
        const division = geometry.division;
          const anchorBuckets = new Map<number, { sum: number; count: number }>();
          for (const anchor of anchors) {
            const tick = anchor.entry.syncTick.toFloat();
            const key = [...anchorBuckets.keys()].find((item) => Math.abs(item - tick) < 1e-8)
              ?? tick;
            const bucket = anchorBuckets.get(key) ?? { sum: 0, count: 0 };
            bucket.sum += anchor.x;
            bucket.count++;
            anchorBuckets.set(key, bucket);
          }
          const exactAnchors = [...anchorBuckets.entries()].map(([tick, bucket]) => ({
            tick,
            x: bucket.sum / bucket.count,
          })).sort((a, b) => a.tick - b.tick);
          const xAtTick = (tick: number): number => {
            const exact = exactAnchors.find((anchor) => Math.abs(anchor.tick - tick) < 1e-8);
            if (exact) return exact.x;
            const rightIndex = exactAnchors.findIndex((anchor) => anchor.tick > tick);
            if (rightIndex <= 0) return exactAnchors[0]?.x ?? start;
            if (rightIndex < 0) return exactAnchors[exactAnchors.length - 1]?.x ?? end;
            const left = exactAnchors[rightIndex - 1], right = exactAnchors[rightIndex];
            const ratio = (tick - left.tick) / Math.max(1e-8, right.tick - left.tick);
            return left.x + (right.x - left.x) * ratio;
          };
          const tupletBuckets = new Map<S.Tuplet, {
            partIndex: number;
            entries: NoteEntry[];
          }>();
          for (const { entry } of measureHits) {
            if (!(entry instanceof NoteEntry)) continue;
            const tuplets = new Set(entry.chord.notes.flatMap((note) => note.tuplet ? [note.tuplet] : []));
            for (const tuplet of tuplets) {
              if (tuplet.ornamentProxy) continue;
              const bucket: { partIndex: number; entries: NoteEntry[] } = tupletBuckets.get(tuplet) ?? {
                partIndex: entry.sourcePartIndex,
                entries: [],
              };
              if (!bucket.entries.includes(entry)) bucket.entries.push(entry);
              tupletBuckets.set(tuplet, bucket);
            }
          }
          const tupletGroups = [...tupletBuckets.values()].flatMap(({ partIndex, entries }) => {
            entries.sort((left, right) => left.syncTick.compareTo(right.syncTick));
            const first = entries[0], last = entries[entries.length - 1];
            if (!first || !last) return [];
            const startTick = first.syncTick.toFloat();
            const endTick = last.syncTick.plus(last.chord.duration ?? new Fraction(0)).toFloat();
            if (endTick <= startTick + 1e-8) return [];
            const memberBuckets = new Map<number, { sum: number; count: number }>();
            for (const entry of entries) {
              const tick = entry.syncTick.toFloat();
              const key = [...memberBuckets.keys()].find((item) => Math.abs(item - tick) < 1e-8)
                ?? tick;
              const bucket = memberBuckets.get(key) ?? { sum: 0, count: 0 };
              bucket.sum += page.x + entry.group.pos(page).x + entryRhythmAnchor(entry);
              bucket.count++;
              memberBuckets.set(key, bucket);
            }
            return [{
              partIndex,
              startTick,
              endTick,
              startX: xAtTick(startTick),
              endX: xAtTick(endTick),
              anchors: [...memberBuckets.entries()].map(([tick, bucket]) => ({
                tick,
                x: bucket.sum / bucket.count,
              })).sort((left, right) => left.tick - right.tick),
            }];
          });
          const partRows = [...new Set(measureHits.map(({ entry }) => entry.sourcePartIndex))]
            .sort((a, b) => a - b)
            .map((partIndex) => {
              const entries = measureHits.filter(({ entry }) => entry.sourcePartIndex === partIndex);
              const boxes = entries.map(({ entry }) => {
                const line = entry.line;
                const pos = line.group.pos(page);
                return {
                  top: page.y + pos.y,
                  bottom: page.y + pos.y + line.group.height,
                };
              });
              return {
                partIndex,
                yTop: Math.min(...boxes.map((box) => box.top)),
                yBottom: Math.max(...boxes.map((box) => box.bottom)),
              };
            });
          spans.push({
          pageIndex: pageIndexes.get(page)!,
          partIndexes: [...new Set(measureHits.map(({ entry }) => entry.sourcePartIndex))].sort((a, b) => a - b),
          measureIndex,
          xStart: start,
          xEnd: Math.max(start, end),
          yTop,
          yBottom: Math.max(yTop, yBottom),
          division,
          anchors: exactAnchors,
          gridAnchors: geometry.gridAnchors,
          tupletGroups,
          partRows,
          owner: container,
          });
        }
      }
      if (container.classes.has("piano-system") && spans.length > firstSpan) {
        const pageIndex = spans[firstSpan].pageIndex;
        const page = this.pages[pageIndex];
        const pos = container.pos(page);
        this.pianoInputGeometry.set(container, { pageIndex, x: page.x + pos.x, y: page.y + pos.y,
          spans: spans.slice(firstSpan) });
      }
    }
    this._rhythmInputSpans = spans.sort((a, b) =>
      a.measureIndex - b.measureIndex || a.yTop - b.yTop || a.xStart - b.xStart);
  }

  private parseBreakDur(s: string): Map<string, number> {
    const pgs = s.replace(/\|/g, "\n").replace(/\./g, " ").split("\n");
    const res = new Map<string, number>();
    let last = new Fraction(0);
    for (const pg of pgs) {
      if (pg.length === 0) continue;
      const lines = pg.split(" ");
      for (const it of lines) {
        if (it.trim().length === 0) continue;
        let str = it.trim();
        let v = 1;
        if (str.includes("{")) {
          v = 0;
          str = str.replace(/\{/g, "").replace(/\}/g, "");
        }
        const dur = Fraction.fromString(str);
        last = last.plus(dur);
        res.set(last.toString(), v);
      }
      res.set(last.toString(), 2);
    }
    return res;
  }

  durationInfo(s: string, total: Fraction, pass: number | null): Map<string, number> {
    const durInfo = new Map<string, number>();
    const ss = substringAfter(s, "=").trim();
    if (s.includes("LinesPerPage")) {
      const arr = ss.split("|").map((x) => parseInt(x, 10));
      const lineCnt = arr.reduce((a, b) => a + b, 0);
      const dur = total.divInt(lineCnt);
      let pos = new Fraction(0);
      for (const it of arr) {
        for (let i = 0; i < it; i++) {
          const v = i === it - 1 ? 2 : 1;
          pos = pos.plus(dur);
          durInfo.set(pos.toString(), v);
        }
      }
    } else {
      for (const [k, v] of this.parseBreakDur(ss)) durInfo.set(k, v);
    }
    if (pass !== null) {
      const keys = [...durInfo.keys()];
      for (let i = 1; i < pass; i++) {
        for (const k of keys) {
          const t = Fraction.fromString(k).plus(total.timesInt(i));
          durInfo.set(t.toString(), durInfo.get(k)!);
        }
      }
    }
    return durInfo;
  }

  breakByDur(l: Line, s: string, total: Fraction, pass: number | null): void {
    const durInfo = this.durationInfo(s, total, pass);
    let tick = new Fraction(0);
    const newEnt: Entry[] = [];
    let lineBeg = 0;
    let lastChord: S.Chord | null = null;
    let lastTick: Fraction | null = null;
    for (const e of l.entries) {
      let isNote = false;
      let end = tick;
      if (e instanceof NoteEntry) {
        const ch = e.chord;
        if (ch !== lastChord) {
          isNote = true;
          end = end.plus(ch.duration!);
          lastChord = ch;
        }
      }
      let doBreak = durInfo.has(tick.toString());
      if (!(isNote || e instanceof KeySig)) doBreak = false;
      if (lastTick !== null && lastTick.equals(tick)) doBreak = false;
      if (doBreak) {
        if (durInfo.get(tick.toString()) === 0) {
          while (newEnt.length > lineBeg) newEnt.splice(lineBeg, 1);
        } else {
          const br = new LineBreak();
          br.newPage = durInfo.get(tick.toString()) === 2;
          newEnt.push(br);
          lineBeg = newEnt.length;
        }
        lastTick = tick;
      }
      newEnt.push(e);
      tick = end;
    }
    l.entries = newEnt;
  }

  private pianoChunks(scr: S.Score, rebuild: ReadonlySet<number> = new Set()): PianoChunk[] {
    const rightPart = scr.parts[0];
    const leftPart = scr.parts[1];
    const ranges = scr.playData.measures.length > 0
      ? scr.playData.measures
      : [{ mid: 0, end: Math.max(rightPart.measures.length, leftPart.measures.length), pass: 1, endOfPass: false }];
    const sequence: Array<{ mid: number; pass: number; pageAfter: boolean }> = [];
    for (const range of ranges) {
      for (let mid = range.mid; mid < range.end; mid++) {
        sequence.push({
          mid,
          pass: range.pass,
          pageAfter: Boolean(range.endOfPass && mid === range.end - 1),
        });
      }
    }

    const chunks: PianoChunk[] = [];
    for (let flow = 0; flow < sequence.length; flow++) {
      const item = sequence[flow];
      const cacheKey: CachedPianoMeasure["key"] = [
        this.pianoSnapshot?.measureKeys[0]?.[item.mid],
        this.pianoSnapshot?.measureKeys[1]?.[item.mid],
        JSON.stringify([flow, item, flow === sequence.length - 1]),
      ];
      const cached = this.pianoMeasureCache[flow];
      if (this.reusePianoMeasures && !rebuild.has(flow)
        && cached?.key.every((value, index) => value === cacheKey[index])) {
        rightPart.measures[item.mid]?.autoBeamGroup();
        leftPart.measures[item.mid]?.autoBeamGroup();
        chunks.push(cached.chunk);
        continue;
      }
      const rm = rightPart.measures[item.mid];
      const lm = leftPart.measures[item.mid];
      const final = flow === sequence.length - 1;
      const make = (m: S.Measure | undefined, fallback: S.Measure | undefined, sourcePartIndex: number): Entry[] => {
        if (m) {
          m.autoBeamGroup();
          const line = new Line();
          line.load(m, item.pass, this.options, final, flow, sourcePartIndex, scr.keyMarks, scr.textMarks);
          return line.entries;
        }
        // Keep a barline in a temporarily incomplete hand while the user is
        // typing, so the paired editor remains live instead of failing parse.
        const bar = new Barline(final, this.options);
        bar.update();
        bar.syncMeasure = flow;
        bar.syncSourceMeasure = item.mid;
        bar.syncTick = fallback?.duration ?? new Fraction(4);
        bar.syncOrder = 3;
        bar.syncBeats = fallback?.time.beats ?? 4;
        bar.syncBeatType = fallback?.time.beatType ?? 4;
        bar.syncPickup = fallback?.pickup ?? false;
        bar.syncDisplayNumber = fallback?.displayNumber ?? null;
        bar.sourcePartIndex = sourcePartIndex;
        return [bar];
      };
      const rentries = make(rm, lm, 0);
      const lentries = make(lm, rm, 1);
      const breaks = [...rentries, ...lentries].filter((e): e is LineBreak => e instanceof LineBreak);
      chunks.push({
        right: rentries.filter((e) => !(e instanceof LineBreak)),
        left: lentries.filter((e) => !(e instanceof LineBreak)),
        pickup: Boolean(rm?.pickup || lm?.pickup),
        displayNumber: (rm ?? lm)?.displayNumber ?? null,
        forceAfter: breaks.length > 0 || item.pageAfter,
        pageAfter: breaks.some((e) => e.newPage) || item.pageAfter,
        breakBefore: Boolean(rm?.newSystem || lm?.newSystem),
        pageBefore: Boolean(rm?.newPage || lm?.newPage),
      });
      if (this.reusePianoMeasures) {
        this.pianoMeasureCache[flow] = {
          key: cacheKey, chunk: chunks[chunks.length - 1], horizontal: null, rendered: false,
        };
      }
    }
    this.pianoMeasureCache.length = this.reusePianoMeasures ? sequence.length : 0;
    reserveCrossPartArpeggioSpace(
      chunks.flatMap((chunk) => [...chunk.right, ...chunk.left]),
      scr.crossPartArpeggios,
      this.options,
    );
    return chunks;
  }

  private ensembleGroups(scr: S.Score): EnsembleGroup[] {
    const groups: EnsembleGroup[] = [];
    const byName = new Map<string, EnsembleGroup>();
    scr.parts.forEach((part, row) => {
      const name = part.instrumentName.trim() || `乐器 ${row + 1}`;
      let group = byName.get(name);
      if (!group) {
        group = { name, rows: [] };
        byName.set(name, group);
        groups.push(group);
      }
      group.rows.push(row);
    });
    return groups;
  }

  private ensembleChunks(scr: S.Score): EnsembleChunk[] {
    const measureCount = Math.max(0, ...scr.parts.map((part) => part.measures.length));
    const ranges = scr.playData.measures.length > 0
      ? scr.playData.measures
      : [{ mid: 0, end: measureCount, pass: 1, endOfPass: false }];
    const sequence: Array<{ mid: number; pass: number; pageAfter: boolean }> = [];
    for (const range of ranges) {
      for (let mid = range.mid; mid < range.end; mid++) {
        sequence.push({
          mid,
          pass: range.pass,
          pageAfter: Boolean(range.endOfPass && mid === range.end - 1),
        });
      }
    }

    const chunks: EnsembleChunk[] = [];
    for (let flow = 0; flow < sequence.length; flow++) {
      const item = sequence[flow];
      const measures = scr.parts.map((part) => part.measures[item.mid]);
      const fallback = measures.find((measure) => measure !== undefined);
      const final = flow === sequence.length - 1;
      const make = (measure: S.Measure | undefined, sourcePartIndex: number): Entry[] => {
        if (measure) {
          measure.autoBeamGroup();
          const line = new Line();
          line.load(measure, item.pass, this.options, final, flow, sourcePartIndex, scr.keyMarks, scr.textMarks);
          return line.entries;
        }
        const bar = new Barline(final, this.options);
        bar.update();
        bar.syncMeasure = flow;
        bar.syncSourceMeasure = item.mid;
        bar.syncTick = fallback?.duration ?? new Fraction(4);
        bar.syncOrder = 3;
        bar.syncBeats = fallback?.time.beats ?? 4;
        bar.syncBeatType = fallback?.time.beatType ?? 4;
        bar.syncPickup = fallback?.pickup ?? false;
        bar.syncDisplayNumber = fallback?.displayNumber ?? null;
        bar.sourcePartIndex = sourcePartIndex;
        return [bar];
      };
      const loaded = measures.map((measure, partIndex) => make(measure, partIndex));
      const breaks = loaded.flat().filter((entry): entry is LineBreak => entry instanceof LineBreak);
      chunks.push({
        rows: loaded.map((entries) => entries.filter((entry) => !(entry instanceof LineBreak))),
        pickup: measures.some((measure) => measure?.pickup),
        displayNumber: fallback?.displayNumber ?? null,
        forceAfter: breaks.length > 0 || item.pageAfter,
        pageAfter: breaks.some((entry) => entry.newPage) || item.pageAfter,
        breakBefore: measures.some((measure) => measure?.newSystem),
        pageBefore: measures.some((measure) => measure?.newPage),
      });
    }
    reserveCrossPartArpeggioSpace(
      chunks.flatMap((chunk) => chunk.rows.flat()),
      scr.crossPartArpeggios,
      this.options,
    );
    return chunks;
  }

  private pianoSystemGeometry(instrumentName: string, continuationBraceLeft: number | null = null): PianoSystemGeometry {
    const style = this.options.engravingStyle;
    const numberSize = this.options.numberSize;
    const instrumentFont = this.options.lrcFont.scaled(0.56 / 1.5);
    // Width and weight are independent controls. The former 11-unit floor
    // swallowed most of the lower half of the width slider, while multiplying
    // weight into width made both controls change the same geometry.
    const braceWidth = Math.max(numberSize * 0.08, numberSize * 1.2 * style.braceWidthScale);
    const instrumentWidth = instrumentFont.measureText(instrumentName);
    const systemLeftX = continuationBraceLeft === null
      ? style.contentScale + instrumentWidth + numberSize * 0.25 + braceWidth + numberSize * 0.12
      : Math.max(style.contentScale, continuationBraceLeft) + braceWidth + numberSize * 0.12;
    const braceLeft = continuationBraceLeft === null
      ? systemLeftX - numberSize * 0.12 - braceWidth
      : Math.max(style.contentScale, continuationBraceLeft);
    const instrumentX = Math.max(style.contentScale, braceLeft - numberSize * 0.22 - instrumentWidth);
    return {
      systemLeftX,
      musicStart: systemLeftX + numberSize * 0.62,
      braceWidth,
      braceLeft,
      instrumentFont,
      instrumentX,
    };
  }

  private ensembleSystemGeometry(groups: EnsembleGroup[]): EnsembleSystemGeometry {
    const style = this.options.engravingStyle;
    const numberSize = this.options.numberSize;
    const instrumentFont = this.options.lrcFont.scaled(0.56 / 1.5);
    const bracketLeft = style.contentScale;
    const labelX = groups.length >= 2 ? bracketLeft + numberSize * 0.42 : bracketLeft;
    const labelWidth = Math.max(0, ...groups.map((group) => instrumentFont.measureText(group.name)));
    const braceWidth = Math.max(numberSize * 0.08, numberSize * 1.2 * style.braceWidthScale);
    const braceLeft = labelX + labelWidth + numberSize * 0.18;
    const hasMultiVoiceInstrument = groups.some((group) => group.rows.length >= 2);
    const systemLeftX = hasMultiVoiceInstrument
      ? braceLeft + braceWidth + numberSize * 0.12
      : labelX + labelWidth + numberSize * 0.38;
    return {
      bracketLeft,
      labelX,
      braceLeft,
      braceWidth,
      systemLeftX,
      musicStart: systemLeftX + numberSize * 0.62,
      instrumentFont,
    };
  }

  private addSystemLeftLines(
    system: Group,
    rows: readonly Line[],
    x: number,
    top: number,
    bottom: number,
    className: string,
  ): { top: number; bottom: number } {
    const style = this.options.engravingStyle;
    const addLine = (fromY: number, toY: number): { top: number; bottom: number } => {
      const line = new GraphicLine();
      line.classes.add(className);
      line.strokeColor = this.options.color;
      line.strokeWidth = this.options.musicLength(style.pianoLeftLineWidth);
      line.p0 = new Point(x, fromY);
      line.p1 = new Point(x, toY);
      system.add(line);
      return { top: fromY, bottom: toY };
    };
    if (style.connectBarlines) return addLine(top, bottom);
    // The system entrance stays connected even when interior barlines do
    // not. Its outer endpoints follow the first/last row's actual barlines,
    // without extending into tall chords, lyrics or annotations.
    const spans = rows.flatMap((row) => {
      const barline = row.entries.find((entry) => entry instanceof Barline)?.entryItem();
      if (!barline) return [];
      const y = barline.pos(system).y;
      return [{ top: y, bottom: y + barline.height }];
    });
    if (spans.length > 0) {
      return addLine(Math.min(...spans.map((span) => span.top)), Math.max(...spans.map((span) => span.bottom)));
    }
    return { top, bottom };
  }

  private makePianoSystem(
    chunks: PianoChunk[],
    width: number,
    pageAfter: boolean,
    instrumentName: string,
    showInstrument: boolean,
    geometry: PianoSystemGeometry,
    tempoMarks: readonly S.TempoMark[],
    horizontalMeasures: readonly HorizontalMeasureLayout<Entry>[] | null = null,
    crossPartArpeggios: readonly S.CrossPartArpeggio[] = [],
  ): PianoSystem {
    const rightEntries = chunks.flatMap((c) => c.right);
    const leftEntries = chunks.flatMap((c) => c.left);
    const right = new Line();
    const left = new Line();
    right.addEntries(rightEntries);
    left.addEntries(leftEntries);

    const style = this.options.engravingStyle;
    const { systemLeftX, musicStart, braceWidth, braceLeft, instrumentFont, instrumentX } = geometry;
    if (horizontalMeasures) {
      for (const measure of horizontalMeasures) {
        for (const column of measure.columns) {
          for (const entry of column.items) {
            entry.group.x = measure.x + column.x - entryRhythmAnchor(entry);
          }
        }
      }
    } else {
      const musicWidth = Math.max(this.options.numberSize * 4, width - musicStart);
      alignPianoEntries(rightEntries, leftEntries, this.options, musicWidth);
    }
    right.positionFloatingAnnotations();
    left.positionFloatingAnnotations();
    const suppressedTuplets = overlappingTupletSuppression([right, left]);
    right.finishPiano(this.options, suppressedTuplets);
    left.finishPiano(this.options, suppressedTuplets);

    const pair = new Group();
    pair.classes.add("piano-system");
    if (horizontalMeasures) pair.classes.add("rhythmic-system");
    const handGap = this.options.numberSize * style.pianoHandGap;
    right.group.x += musicStart;
    right.group.y = 0;
    left.group.x += musicStart;
    left.group.y = right.group.height + handGap;
    pair.add(right.group);
    pair.add(left.group);
    addCrossPartArpeggios(pair, crossPartArpeggios, [right, left], this.options);

    // Keep every system on the same left edge even though only the first one
    // prints the instrument name.
    const leftAnchor = new GraphicLine();
    leftAnchor.strokeColor = 0x00000000;
    leftAnchor.strokeWidth = 0;
    leftAnchor.p0 = new Point(0, 0);
    leftAnchor.p1 = new Point(1, 1);
    pair.add(leftAnchor);

    // Key/time/text annotations may extend above the row's normalized origin,
    // but full-height connected barlines start at the highest actual musical
    // glyph, not at the annotation tier. The brace uses the entrance span below.
    const y0 = (right.entries.length > 0 ? right : left).musicalContentTop();
    const y1 = left.group.y + left.group.height;
    // Tempo marks share the annotation tier with key changes.  Keep them
    // above the full system bounds (which include key/time/text entries),
    // rather than reusing the music-only y0.
    const annotationTop = Math.min(
      right.group.y + right.group.childrenBound.top,
      left.group.y + left.group.childrenBound.top,
    );
    const tempoEntries = (right.entries.length > 0 ? right.entries : left.entries)
      .map((entry) => ({
        entry,
        x: (right.entries.length > 0 ? right.group.x : left.group.x) +
          entry.group.x + pianoEntryAnchor(entry),
      }));
    addTempoAnnotations(
      pair,
      tempoMarks,
      tempoEntries,
      this.options,
      (mark, marker) => mark.kind === "tempo"
        // Keep the compact measure number above the music at the brace's x;
        // a tempo change on the first beat belongs in the next tier above it.
        ? annotationTop - marker.height - this.options.numberSize * 0.42
        : right.group.y + right.group.height + (handGap - marker.height) / 2,
    );
    stackFloatingAnnotationGroups(
      pair,
      [
        ...right.entries.filter(isFloatingAnnotation).map((entry) => entry.group),
        ...left.entries.filter(isFloatingAnnotation).map((entry) => entry.group),
        ...pair.children.filter((child): child is Group =>
          child instanceof Group && child.classes.has("tempo-annotation")),
      ],
      y0,
      this.options,
    );
    if (style.rhythmGuideEnabled) {
      const positioned = [
        ...right.rhythmGuideEntries(right.group.x),
        ...left.rhythmGuideEntries(left.group.x),
      ];
      // One shared ruler below the lower hand uses the already synchronized
      // piano x-axis. The brace and connecting barlines still end at the hand
      // rows; the ruler occupies its own additional row underneath.
      left.addRhythmGuide(
        this.options,
        positioned,
        pair,
        y1 + this.options.numberSize * 0.46,
        false,
      );
    }
    // The brace and its adjacent line share one measured vertical span.
    const entrance = this.addSystemLeftLines(pair, [right, left], systemLeftX, y0, y1, "piano-system-left");
    if (showInstrument && instrumentName.trim()) {
      const tf = new TextFrame();
      tf.text = instrumentName;
      tf.font = instrumentFont;
      tf.color = this.options.color;
      tf.update();
      tf.x = instrumentX;
      const metrics = instrumentFont.metrics;
      tf.y = (entrance.top + entrance.bottom) / 2 - (metrics.ascent + metrics.descent) / 2;
      pair.add(tf);
    }

    const braceGroup = new Group();
    braceGroup.classes.add("piano-brace");
    const brace = new GraphicPath();
    brace.classes.add("piano-brace-path");
    brace.segs = staffBraceSegments(braceWidth, entrance.bottom - entrance.top, this.options.musicLength(style.braceStrokeWidth));
    brace.fill = true;
    brace.fillColor = this.options.color;
    brace.x = braceLeft;
    brace.y = entrance.top;
    braceGroup.add(brace);
    pair.add(braceGroup);

    // Join only the space between matching barlines. Both hands keep their
    // own complete strokes when this engraving option is switched off.
    if (style.connectBarlines) {
      const leftBars = new Map<string, Barline>();
      for (const e of left.entries) if (e instanceof Barline) leftBars.set(pianoSlotKey(e), e);
      const extendBarline = (x: number, fromY: number, toY: number, strokeWidth: number): void => {
        if (toY - fromY <= 0.01) return;
        const extension = new GraphicLine();
        extension.classes.add("piano-barline-extension");
        extension.strokeColor = this.options.color;
        extension.strokeWidth = strokeWidth;
        extension.p0 = new Point(x, fromY);
        extension.p1 = new Point(x, toY);
        pair.add(extension);
      };
      for (const rb of right.entries) {
        if (!(rb instanceof Barline)) continue;
        const lb = leftBars.get(pianoSlotKey(rb));
        if (!lb) continue;
        const rlines = rb.group.children.filter((x): x is GraphicLine => x instanceof GraphicLine);
        const llines = lb.group.children.filter((x): x is GraphicLine => x instanceof GraphicLine);
        for (let i = 0; i < Math.min(rlines.length, llines.length); i++) {
          const ri = rlines[i], li = llines[i];
          const rp = ri.pos(pair);
          const lp = li.pos(pair);
          const connector = new GraphicLine();
          connector.classes.add("piano-barline-connector");
          connector.strokeColor = this.options.color;
          connector.strokeWidth = Math.max(ri.strokeWidth, li.strokeWidth) * style.pianoConnectorScale;
          connector.p0 = new Point(rp.x, rp.y + ri.height);
          connector.p1 = new Point(lp.x, lp.y);
          pair.add(connector);

          // The optional full-height line also reaches the brace's top and
          // bottom, while the gap segment retains its own weight control.
          extendBarline(rp.x, y0, rp.y, ri.strokeWidth);
          extendBarline(lp.x, lp.y + li.height, y1, li.strokeWidth);
        }
      }
    }
    if (horizontalMeasures) {
      const numberedMeasure = horizontalMeasures.find((measure) => measure.displayNumber !== null);
      if (numberedMeasure) {
        addSystemMeasureNumber(
          pair,
          braceLeft,
          numberedMeasure.displayNumber,
          this.options,
          y0,
        );
      }
    } else {
      const numberedEntry = [...rightEntries, ...leftEntries]
        .find((entry) => entry.syncDisplayNumber !== null);
      if (numberedEntry) {
        addSystemMeasureNumber(pair, braceLeft, numberedEntry.syncDisplayNumber, this.options, y0);
      }
    }
    pair.update();
    fitSystemToWidth(pair, width);
    return { group: pair, pageAfter };
  }

  private makeEnsembleSystem(
    chunks: EnsembleChunk[],
    width: number,
    pageAfter: boolean,
    groups: EnsembleGroup[],
    geometry: EnsembleSystemGeometry,
    tempoMarks: readonly S.TempoMark[],
    horizontalMeasures: readonly HorizontalMeasureLayout<Entry>[] | null = null,
    crossPartArpeggios: readonly S.CrossPartArpeggio[] = [],
  ): PianoSystem {
    const rowCount = chunks[0]?.rows.length ?? 0;
    const rowEntries = Array.from({ length: rowCount }, (_unused, row) =>
      chunks.flatMap((chunk) => chunk.rows[row] ?? []),
    );
    const lines = rowEntries.map((entries) => {
      const line = new Line();
      line.addEntries(entries);
      return line;
    });
    if (horizontalMeasures) {
      for (const measure of horizontalMeasures) {
        for (const column of measure.columns) {
          for (const entry of column.items) {
            entry.group.x = measure.x + column.x - entryRhythmAnchor(entry);
          }
        }
      }
    } else {
      const musicWidth = Math.max(this.options.numberSize * 4, width - geometry.musicStart);
      alignPianoEntries(rowEntries.flat(), [], this.options, musicWidth);
    }
    for (const line of lines) line.positionFloatingAnnotations();
    const suppressedTuplets = new Set<S.Tuplet>();
    // Merge only voices belonging to the same instrument. Independent
    // ensemble instruments may legitimately show simultaneous tuplets.
    for (const group of groups) {
      const groupLines = group.rows.map((row) => lines[row]).filter((line) => line !== undefined);
      for (const tuplet of overlappingTupletSuppression(groupLines)) suppressedTuplets.add(tuplet);
    }
    for (const line of lines) line.finishPiano(this.options, suppressedTuplets);

    const system = new Group();
    system.classes.add("ensemble-system");
    if (horizontalMeasures) system.classes.add("rhythmic-system");
    const rowToGroup = new Map<number, number>();
    groups.forEach((group, groupIndex) => group.rows.forEach((row) => rowToGroup.set(row, groupIndex)));
    const intraGroupGap = this.options.numberSize * this.options.engravingStyle.pianoHandGap;
    const interGroupGap = intraGroupGap + Math.max(this.options.numberSize * 1.1, intraGroupGap * 0.75);
    // A rhythm guide belongs to one complete instrument group.  Reserve its
    // baseline below the group's bottom voice before positioning the next
    // instrument, so guides never collide with the following staff group and
    // pagination sees their real height.
    const guideReserve = this.options.engravingStyle.rhythmGuideEnabled
      ? this.options.numberSize * 0.58
      : 0;
    const rowTops: number[] = [];
    const rowBottoms: number[] = [];
    let y = 0;
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row];
      line.group.x += geometry.musicStart;
      line.group.y = y;
      rowTops[row] = y;
      rowBottoms[row] = y + line.group.height;
      system.add(line.group);
      if (row + 1 < lines.length) {
        const sameInstrument = rowToGroup.get(row) === rowToGroup.get(row + 1);
        y = rowBottoms[row] + (sameInstrument ? intraGroupGap : interGroupGap + guideReserve);
      }
    }
    // Keep the ensemble bracket and cross-row barlines below the annotation
    // tier (for example a mid-score `1=Eb` above a tall first-row chord).
    const y0 = lines[0]?.musicalContentTop() ?? rowTops[0] ?? 0;
    const y1 = rowBottoms[rowBottoms.length - 1] ?? 0;
    const annotationTop = lines.length > 0
      ? Math.min(...lines.map((line) => line.group.y + line.group.childrenBound.top))
      : y0;
    addCrossPartArpeggios(system, crossPartArpeggios, lines, this.options);
    const tempoEntries = (lines[0]?.entries ?? []).map((entry) => ({
      entry,
      x: (lines[0]?.group.x ?? 0) + entry.group.x + pianoEntryAnchor(entry),
    }));
    addTempoAnnotations(
      system,
      tempoMarks,
      tempoEntries,
      this.options,
      (_mark, marker) => annotationTop - marker.height - this.options.numberSize * 0.18,
    );
    stackFloatingAnnotationGroups(
      system,
      [
        ...lines.flatMap((line) => line.entries.filter(isFloatingAnnotation)
          .map((entry) => entry.group)),
        ...system.children.filter((child): child is Group =>
          child instanceof Group && child.classes.has("tempo-annotation")),
      ],
      y0,
      this.options,
    );

    const style = this.options.engravingStyle;
    for (const group of groups) {
      const firstRow = group.rows[0];
      const lastRow = group.rows[group.rows.length - 1];
      const top = (rowTops[firstRow] ?? y0) +
        (lines[firstRow]?.musicalContentTop() ?? 0);
      const bottom = rowBottoms[lastRow] ?? top;

      // One guide per instrument: all of that instrument's voices contribute
      // their rhythmic anchors, while the guide is drawn below its bottom row.
      if (style.rhythmGuideEnabled) {
        const groupLines = group.rows.map((row) => lines[row]).filter((line) => line !== undefined);
        if (groupLines.length > 0) {
          const positioned = groupLines.flatMap((line) => line.rhythmGuideEntries(line.group.x));
          groupLines[groupLines.length - 1].addRhythmGuide(
            this.options,
            positioned,
            system,
            bottom + this.options.numberSize * 0.46,
            false,
          );
        }
      }

      const entrance = this.addSystemLeftLines(
        system,
        group.rows.map((row) => lines[row]),
        geometry.systemLeftX,
        top,
        bottom,
        "ensemble-group-line",
      );

      const label = new TextFrame();
      label.classes.add("ensemble-instrument-label");
      label.text = group.name;
      label.font = geometry.instrumentFont;
      label.color = this.options.color;
      label.update();
      label.x = geometry.labelX;
      const metrics = geometry.instrumentFont.metrics;
      label.y = (entrance.top + entrance.bottom) / 2 - (metrics.ascent + metrics.descent) / 2;
      system.add(label);

      if (group.rows.length >= 2) {
        const braceGroup = new Group();
        braceGroup.classes.add("ensemble-instrument-brace");
        const brace = new GraphicPath();
        brace.classes.add("ensemble-instrument-brace-path");
        brace.segs = staffBraceSegments(geometry.braceWidth, entrance.bottom - entrance.top, this.options.musicLength(style.braceStrokeWidth));
        brace.fill = true;
        brace.fillColor = this.options.color;
        brace.x = geometry.braceLeft;
        brace.y = entrance.top;
        braceGroup.add(brace);
        system.add(braceGroup);
      }

      if (style.connectBarlines) {
        for (let rowIndex = 0; rowIndex + 1 < group.rows.length; rowIndex++) {
          const upper = rowEntries[group.rows[rowIndex]] ?? [];
          const lower = rowEntries[group.rows[rowIndex + 1]] ?? [];
          const lowerBars = new Map<string, Barline>();
          for (const entry of lower) if (entry instanceof Barline) lowerBars.set(pianoSlotKey(entry), entry);
          for (const upperBar of upper) {
            if (!(upperBar instanceof Barline)) continue;
            const lowerBar = lowerBars.get(pianoSlotKey(upperBar));
            if (!lowerBar) continue;
            const upperLines = upperBar.group.children.filter((item): item is GraphicLine => item instanceof GraphicLine);
            const lowerLines = lowerBar.group.children.filter((item): item is GraphicLine => item instanceof GraphicLine);
            for (let i = 0; i < Math.min(upperLines.length, lowerLines.length); i++) {
              const upperLine = upperLines[i];
              const lowerLine = lowerLines[i];
              const upperPos = upperLine.pos(system);
              const lowerPos = lowerLine.pos(system);
              if (lowerPos.y <= upperPos.y + upperLine.height) continue;
              const connector = new GraphicLine();
              connector.classes.add("ensemble-barline-connector");
              connector.strokeColor = this.options.color;
              connector.strokeWidth = Math.max(upperLine.strokeWidth, lowerLine.strokeWidth) * style.pianoConnectorScale;
              connector.p0 = new Point(upperPos.x, upperPos.y + upperLine.height);
              connector.p1 = new Point(lowerPos.x, lowerPos.y);
              system.add(connector);
            }
          }
        }
      }
    }

    // A full-score bracket describes a relationship between instrument
    // groups.  One instrument (even with several internal voices) keeps its
    // own brace but must not receive a redundant outer square bracket.
    if (groups.length >= 2) {
      const bracketWidth = this.options.musicLength(Math.max(1.2, style.pianoLeftLineWidth));
      const hook = Math.max(this.options.musicLength(5), this.options.numberSize * 0.24);
      // GraphicLine coordinates run along the stroke centre.  Start the hooks at
      // the vertical stroke's outer-left edge so their visible left edges align
      // and the square 90-degree joint has no half-stroke-width step.
      const hookLeft = geometry.bracketLeft - bracketWidth / 2;
      const bracket = new GraphicLine();
      bracket.classes.add("ensemble-bracket");
      bracket.strokeColor = this.options.color;
      bracket.strokeWidth = bracketWidth;
      bracket.p0 = new Point(geometry.bracketLeft, y0);
      bracket.p1 = new Point(geometry.bracketLeft, y1);
      system.add(bracket);
      const topHook = new GraphicLine();
      topHook.classes.add("ensemble-bracket-hook");
      topHook.strokeColor = this.options.color;
      topHook.strokeWidth = bracketWidth;
      topHook.p0 = new Point(hookLeft, y0);
      topHook.p1 = new Point(geometry.bracketLeft + hook, y0);
      system.add(topHook);
      const bottomHook = new GraphicLine();
      bottomHook.classes.add("ensemble-bracket-hook");
      bottomHook.strokeColor = this.options.color;
      bottomHook.strokeWidth = bracketWidth;
      bottomHook.p0 = new Point(hookLeft, y1);
      bottomHook.p1 = new Point(geometry.bracketLeft + hook, y1);
      system.add(bottomHook);
    }

    if (horizontalMeasures) {
      const numberedMeasure = horizontalMeasures.find((measure) => measure.displayNumber !== null);
      if (numberedMeasure) {
        addSystemMeasureNumber(
          system,
          geometry.musicStart + numberedMeasure.x,
          numberedMeasure.displayNumber,
          this.options,
          y0,
        );
      }
    }
    system.update();
    fitSystemToWidth(system, width);
    return { group: system, pageAfter };
  }

  private pianoLineLimits(dur: string | null): number[] | null {
    if (!dur || !/LinesPerPage/i.test(dur)) return null;
    const rhs = substringAfter(dur, "=").trim();
    const values = rhs.split("|").map((s) => parseInt(s.trim(), 10)).filter((n) => n > 0);
    return values.length > 0 ? values : null;
  }

  private publicationHeaderReserve(scr: S.Score): number {
    const hasTitleText = Boolean(scr.title.trim() || scr.subtitle.trim());
    const hasTitleBlock = Boolean(scr.title.trim() || scr.subtitle.trim() || scr.composer.trim() || scr.arranger.trim() || scr.lyricist.trim());
    const style = this.options.engravingStyle;
    const textUnit = this.options.publicationUnit;
    const titleFontSize = Math.min(this.options.titleSize * style.contentScale, textUnit * 1.25)
      * style.publicationTitleScale;
    const titleShift = hasTitleText ? titleFontSize : 0;
    const baseReserve = textUnit * (hasTitleBlock ? 3.85 : 2.35)
      + titleShift
      + textUnit * 0.35;
    const defaults = this.options.headerTypographyDefaults();
    const growth = (field: HeaderTextField): number => Math.max(0,
      headerFontSize(field, scr.headerTypography, defaults[field]!, style.contentScale)
        - defaults[field]! * style.contentScale);
    const typographyReserve = growth("title") * 2.2 + growth("subtitle")
      + (scr.lyricist.trim() ? growth("lyricist") * 1.18 : 0)
      + (scr.composer.trim() ? growth("composer") * 1.18 : 0)
      + (scr.arranger.trim() ? growth("arranger") * 1.18 : 0);
    // Keep metadata vertical movement and the requested metadata→first-system
    // gap independent. Defaults reproduce the historical 0.88-number gap.
    return Math.max(
      textUnit * 0.5,
      baseReserve
        + typographyReserve
        + textUnit * style.publicationMetaYOffset
        + textUnit * (style.publicationFirstSystemGap - 0.88),
    );
  }

  private addPublicationHeader(page: Group, scr: S.Score, width: number, reserve: number): void {
    const opt = this.options;
    const style = opt.engravingStyle;
    const textUnit = opt.publicationUnit;
    // paginatePiano normalizes each page group and stores the first system's
    // absolute y in page.y. Move that offset back into the music children so
    // header items and systems share one page-local coordinate system.
    if (page.y !== 0) {
      for (const child of page.children) child.y += page.y;
      page.y = 0;
    }
    const addText = (
      text: string,
      font: Font,
      x: number,
      y: number,
      align: "left" | "center" | "right" = "left",
      className = "",
    ): void => {
      if (!text.trim()) return;
      const tf = new TextFrame();
      tf.text = text;
      tf.font = font;
      tf.color = opt.color;
      tf.classes.add("publication-header");
      for (const name of className.split(/\s+/).filter(Boolean)) tf.classes.add(name);
      const measured = tf.measureText();
      tf.x = align === "center" ? x - measured / 2 : align === "right" ? x - measured : x;
      tf.y = y;
      tf.update();
      page.add(tf);
    };

    const defaults = opt.headerTypographyDefaults();
    const fieldFont = (field: HeaderTextField): Font => opt.lrcFont.makeWithSize(
      headerFontSize(field, scr.headerTypography, defaults[field]!, style.contentScale));
    const titleFont = fieldFont("title");
    const subtitleFont = fieldFont("subtitle");
    const metaFont = opt.lrcFont.makeWithSize(
      textUnit * 0.87 * style.publicationMetaScale,
    );
    const creditFont = opt.lrcFont.makeWithSize(
      textUnit * 0.52 * style.publicationCreditScale,
    );
    // Use the title font's own ascent, not the number size, to keep larger
    // publication titles fully inside the page instead of clipping their top.
    const titleY = titleFont.size * 2.2
      + textUnit * (0.35 + style.publicationTitleYOffset);
    const subtitleY = titleY
      + textUnit * (0.9 + style.publicationSubtitleYOffset)
      + Math.max(0, subtitleFont.size - defaults.subtitle! * style.contentScale);
    addText(
      scr.title,
      titleFont,
      width * style.publicationTitleX,
      titleY,
      "center",
      "publication-title",
    );
    addText(
      scr.subtitle,
      subtitleFont,
      width * style.publicationSubtitleX,
      subtitleY,
      "center",
      "publication-subtitle",
    );

    const first = scr.parts[0]?.measures[0];
    const metaY = opt.marginTop + reserve
      - textUnit * style.publicationFirstSystemGap;
    if (first) {
      const rawKey = first.key.name;
      const displayKey = rawKey.startsWith("#") ? `${rawKey.slice(1)}♯` : rawKey.startsWith("b") ? `${rawKey.slice(1)}♭` : rawKey;
      const tempoSymbol = scr.tempoBeatUnit === "eighth"
        ? "♪"
        : scr.tempoBeatUnit === "dotted-quarter" ? "♩." : "♩";
      const displayTempo = S.tempoBpmForUnit(scr.tempoBpm, scr.tempoBeatUnit);
      const meta = `1=${displayKey}   ${first.time.beats}/${first.time.beatType}   ${tempoSymbol}=${S.formatTempoBpm(displayTempo)}`;
      addText(
        meta,
        metaFont,
        width * style.publicationMetaX,
        metaY,
        "left",
        "publication-meta",
      );
    }

    const explicitCredits = ([
      ["lyricist", "作词"], ["composer", "作曲"], ["arranger", "编曲"],
    ] as const).filter(([field]) => scr[field].trim())
      .map(([field, label]) => ({ text: `${label}：${scr[field].trim()}`, field }));
    const credits = explicitCredits.length > 0
      ? explicitCredits
      : scr.credit.filter((x) => x.type !== "title").flatMap((x) => x.text.split("\n").map((s) => s.trim()).filter(Boolean))
        .map(text => ({ text, field: undefined }));
    const creditBottom = metaY + textUnit * style.publicationCreditYOffset;
    const creditFonts = credits.map(credit => credit.field ? fieldFont(credit.field) : creditFont);
    let creditY = creditBottom;
    const baselines = new Array<number>(credits.length);
    for (let index = credits.length - 1; index >= 0; index--) {
      baselines[index] = creditY;
      if (index > 0) creditY -= Math.max(creditFonts[index].size, creditFonts[index - 1].size) * 1.18;
    }
    credits.forEach((credit, index) => {
      addText(
        credit.text,
        creditFonts[index],
        width * style.publicationCreditX,
        baselines[index],
        "right",
        credit.field ? `publication-credit publication-${credit.field}` : "publication-credit",
      );
    });
  }

  private paginatePiano(systems: PianoSystem[], height: number, dur: string | null, firstHeaderReserve = 0): Group[] {
    const pages: PianoSystem[][] = [];
    const limits = this.pianoLineLimits(dur);
    const systemGap = this.options.systemGap();
    let forcePage = false;
    for (const sys of systems) {
      let page = pages[pages.length - 1];
      const pageIndex = Math.max(0, pages.length - 1);
      const headerReserve = pageIndex === 0 ? firstHeaderReserve : 0;
      const limit = limits?.[Math.min(pageIndex, limits.length - 1)] ?? Number.POSITIVE_INFINITY;
      const occupied = page?.reduce((sum, s) => sum + s.group.height, 0) ?? 0;
      const gaps = page ? page.length * systemGap : 0;
      const availableHeight = Math.max(0, height - headerReserve);
      const overflow = Boolean(page && occupied + gaps + sys.group.height > availableHeight);
      if (!page || forcePage || overflow || page.length >= limit) {
        page = [];
        pages.push(page);
        forcePage = false;
      }
      page.push(sys);
      if (sys.pageAfter) forcePage = true;
    }

    return pages.map((page, pageIndex) => {
      const grp = new Group();
      let y = this.options.marginTop + (pageIndex === 0 ? firstHeaderReserve : 0);
      for (const sys of page) {
        sys.group.x = 0;
        sys.group.y = y;
        grp.add(sys.group);
        y += sys.group.height + systemGap;
      }
      grp.update();
      return grp;
    });
  }

  private fromEnsembleScore(scr: S.Score, dur: string | null, width: number, height: number, showPublicationHeader: boolean): void {
    const cw = width - this.options.marginLeft * 2;
    const ch = height - this.options.marginTop - this.options.marginBottom;
    if (dur !== null) scr.clearSystemBreak();
    const chunks = this.ensembleChunks(scr);
    const groups = this.ensembleGroups(scr);
    const partToGroup = new Map<number, number>();
    groups.forEach((group, groupIndex) => group.rows.forEach((row) => partToGroup.set(row, groupIndex)));
    for (const chunk of chunks) {
      chunk.rows.forEach((entries, row) => {
        const groupIndex = partToGroup.get(row) ?? row;
        for (const entry of entries) entry.sourceGroupIndex = groupIndex;
      });
    }
    const geometry = this.ensembleSystemGeometry(groups);
    const systems: PianoSystem[] = [];
    if (this.options.engravingStyle.rhythmicSpacingEnabled) {
      const measureOptions = horizontalMeasureOptions(this.options);
      const measureLayouts = chunks.map((chunk, index) => {
        const entries = chunk.rows.flat();
        const barDuration = entries
          .filter((entry): entry is Barline => entry instanceof Barline)
          .reduce((duration, entry) => Math.max(duration, entry.syncTick.toFloat()), 0);
        const first = entries.find((entry) => !isFloatingAnnotation(entry));
        const meterDuration = first ? first.syncBeats * 4 / first.syncBeatType : 4;
        const duration = chunk.pickup && barDuration > 1e-8
          ? barDuration
          : Math.max(barDuration, meterDuration);
        return buildMeasureLayout(
          index,
          duration,
          entries.filter((entry) => !isFloatingAnnotation(entry)).map(measuredRhythmItem),
          measureOptions,
          {
            ...chunk,
            widthWeight: chunk.pickup ? Math.max(0.12, duration / Math.max(duration, meterDuration)) : 1,
            countInTarget: !chunk.pickup,
          },
        );
      });
      const packed = packMeasureSystems(
        measureLayouts,
        Math.max(this.options.numberSize * 4, cw - geometry.musicStart),
        this.options.engravingStyle.measuresPerSystem,
        this.options.engravingStyle.justifyLastSystem,
      );
      for (const packedSystem of packed) {
        const systemChunks = packedSystem.measures.map((measure) => chunks[measure.index]);
        systems.push(this.makeEnsembleSystem(
          systemChunks,
          cw,
          packedSystem.pageAfter,
          groups,
          geometry,
          scr.tempoMarks,
          packedSystem.measures,
          scr.crossPartArpeggios,
        ));
      }
    } else {
      let current: EnsembleChunk[] = [];
      let currentPageAfter = false;
      const flush = (): void => {
        if (current.length === 0) return;
        systems.push(this.makeEnsembleSystem(
          current,
          cw,
          currentPageAfter,
          groups,
          geometry,
          scr.tempoMarks,
          null,
          scr.crossPartArpeggios,
        ));
        current = [];
        currentPageAfter = false;
      };
      for (const chunk of chunks) {
        if (chunk.breakBefore && current.length > 0) {
          currentPageAfter = chunk.pageBefore;
          flush();
        }
        const candidate = [...current, chunk];
        const entries = candidate.flatMap((item) => item.rows.flat());
        const natural = alignPianoEntries(entries, [], this.options, null) + geometry.musicStart;
        if (natural > cw && current.length > 0) flush();
        current.push(chunk);
        if (chunk.forceAfter) {
          currentPageAfter = chunk.pageAfter;
          flush();
        }
      }
      flush();
    }
    const headerReserve = showPublicationHeader ? this.publicationHeaderReserve(scr) : 0;
    const pages = this.paginatePiano(systems, ch, dur, headerReserve);
    if (showPublicationHeader && pages[0]) this.addPublicationHeader(pages[0], scr, cw, headerReserve);
    this.pages.push(...pages);
    this.titleAndPageNumber("", width, height, cw);
  }

  /** Cached geometry must refer to the new parse's model for selection and
   * playback. Layout-owned entries/lines retain identity; model-owned marks,
   * chords, grace notes and tuplet hit targets are rebound by structural path. */
  private rebindPianoSystem(group: Group, previous: ScoreLayoutSnapshot, current: ScoreLayoutSnapshot): void {
    const rebind = <T>(value: T): T => {
      if (value === null || typeof value !== "object") return value;
      const key = previous.modelKeys.get(value);
      return key === undefined ? value : (current.models.get(key) as T) ?? value;
    };
    const lines = new Set<Line>();
    const entries = new Set<NoteEntry>();
    const visit = (item: PageItem): void => {
      if (item.data instanceof NoteEntry && !entries.has(item.data)) {
        const entry = item.data;
        entries.add(entry);
        entry.chord = rebind(entry.chord);
        entry.graceItems = new Map([...entry.graceItems].map(([note, rendered]) => [rebind(note), rendered]));
        lines.add(entry.line);
      }
      item.data = rebind(item.data);
      for (const child of item.children) visit(child);
    };
    visit(group);
    for (const line of lines) {
      line.chordEntry = new Map([...line.chordEntry].map(([chord, entry]) => [rebind(chord), entry]));
    }
  }

  private fromPianoScore(scr: S.Score, dur: string | null, width: number, height: number, showPublicationHeader: boolean): void {
    const cw = width - this.options.marginLeft * 2;
    const ch = height - this.options.marginTop - this.options.marginBottom;
    // Reuse a completed system only when both its musical inputs and its
    // packed horizontal plan match. Pagination/header are always recomputed,
    // so a taller edited system can still push all following pages down.
    this.reusePianoMeasures = this.options.engravingStyle.rhythmicSpacingEnabled
      && scr.crossPartArpeggios.length === 0;
    const previousSnapshot = this.pianoSnapshot;
    const context = JSON.stringify({
      options: { ...this.options, smuflMeta: undefined }, width, dur,
      instrument: scr.instrumentName, tempo: scr.tempoMarks,
      key: scr.keyMarks, text: scr.textMarks,
    });
    if (!this.reusePianoMeasures || context !== this.pianoCacheContext
      || this.pianoCacheMeta !== this.options.smuflMeta) {
      this.pianoMeasureCache = [];
      this.pianoSystemCache = [];
    }
    this.pianoCacheContext = context;
    this.pianoCacheMeta = this.options.smuflMeta;
    this.pianoSnapshot = this.reusePianoMeasures ? buildScoreLayoutSnapshot(scr) : null;
    if (previousSnapshot?.globalKey !== this.pianoSnapshot?.globalKey) {
      this.pianoMeasureCache = [];
      this.pianoSystemCache = [];
    }
    let chunks = this.pianoChunks(scr);
    const systems: PianoSystem[] = [];
    const instrumentName = scr.instrumentName.trim() || "钢琴";
    const firstGeometry = this.pianoSystemGeometry(instrumentName);
    const continuationGeometry = this.pianoSystemGeometry(instrumentName, firstGeometry.instrumentX);
    if (this.options.engravingStyle.rhythmicSpacingEnabled) {
      const measureOptions = horizontalMeasureOptions(this.options);
      const horizontal = (chunk: PianoChunk, index: number): HorizontalMeasureLayout<Entry> => {
        const cached = this.reusePianoMeasures ? this.pianoMeasureCache[index] : undefined;
        if (cached?.horizontal) return cached.horizontal;
        const entries = [...chunk.right, ...chunk.left];
        const barDuration = entries
          .filter((entry): entry is Barline => entry instanceof Barline)
          .reduce((duration, entry) => Math.max(duration, entry.syncTick.toFloat()), 0);
        const first = entries.find((entry) => !isFloatingAnnotation(entry));
        const meterDuration = first ? first.syncBeats * 4 / first.syncBeatType : 4;
        const duration = chunk.pickup && barDuration > 1e-8
          ? barDuration
          : Math.max(barDuration, meterDuration);
        const result = buildMeasureLayout(
          index,
          duration,
          entries.filter((entry) => !isFloatingAnnotation(entry)).map(measuredRhythmItem),
          measureOptions,
          {
            ...chunk,
            widthWeight: chunk.pickup ? Math.max(0.12, duration / Math.max(duration, meterDuration)) : 1,
            countInTarget: !chunk.pickup,
          },
        );
        if (cached) cached.horizontal = result;
        return result;
      };
      const measureLayouts = chunks.map(horizontal);
      const packed = packMeasureSystems(
        measureLayouts,
        (systemIndex) => {
          const geometry = systemIndex === 0 ? firstGeometry : continuationGeometry;
          return Math.max(this.options.numberSize * 4, cw - geometry.musicStart);
        },
        this.options.engravingStyle.measuresPerSystem,
        this.options.engravingStyle.justifyLastSystem,
      );
      const positions = packed.map((system) => JSON.stringify([
        system.pageAfter,
        system.measures.map((measure) => [measure.index, measure.x, measure.width,
          measure.columns.map((column) => column.x)]),
      ]));
      const reusable = packed.map((system, index) => {
        const cached = this.pianoSystemCache[index];
        return this.reusePianoMeasures && cached?.positions === positions[index]
          && cached.measures.length === system.measures.length
          && system.measures.every((measure, i) =>
            cached.measures[i] === this.pianoMeasureCache[measure.index]);
      });
      // Entries inside a completed system have normalized coordinates and
      // attached beams/lyrics. If repacking changes that system, recreate all
      // its measure entries before layout, including unchanged neighbours.
      const rebuild = new Set<number>();
      packed.forEach((system, index) => {
        if (!reusable[index]) for (const measure of system.measures) {
          if (this.pianoMeasureCache[measure.index]?.rendered) rebuild.add(measure.index);
        }
      });
      if (rebuild.size > 0) chunks = this.pianoChunks(scr, rebuild);
      const nextSystems: CachedPianoSystem[] = [];
      for (const [systemIndex, system] of packed.entries()) {
        if (reusable[systemIndex]) {
          const cached = this.pianoSystemCache[systemIndex];
          this.rebindPianoSystem(cached.system.group, previousSnapshot!, this.pianoSnapshot!);
          cached.system.group.retainGeometry();
          systems.push(cached.system);
          nextSystems.push(cached);
          continue;
        }
        // Keep the already packed coordinates, while replacing candidate
        // entries with pristine objects when an old measure was recreated.
        system.measures = system.measures.map((measure) => {
          if (!rebuild.has(measure.index)) return measure;
          const fresh = horizontal(chunks[measure.index], measure.index);
          fresh.x = measure.x;
          fresh.width = measure.width;
          fresh.columns.forEach((column, i) => { column.x = measure.columns[i].x; });
          return fresh;
        });
        const firstSystem = systems.length === 0;
        const geometry = firstSystem ? firstGeometry : continuationGeometry;
        const systemChunks = system.measures.map((measure) => chunks[measure.index]);
        const rendered = this.makePianoSystem(
          systemChunks,
          cw,
          system.pageAfter,
          instrumentName,
          firstSystem,
          geometry,
          scr.tempoMarks,
          system.measures,
          scr.crossPartArpeggios,
        );
        systems.push(rendered);
        if (this.reusePianoMeasures) {
          const measures = system.measures.map((measure) => this.pianoMeasureCache[measure.index]);
          for (const measure of measures) measure.rendered = true;
          nextSystems.push({ measures, positions: positions[systemIndex], system: rendered });
        }
      }
      this.pianoSystemCache = nextSystems;
    } else {
      let current: PianoChunk[] = [];
      let currentPageAfter = false;
      const flush = (): void => {
        if (current.length === 0) return;
        const firstSystem = systems.length === 0;
        const geometry = firstSystem ? firstGeometry : continuationGeometry;
        systems.push(this.makePianoSystem(
          current,
          cw,
          currentPageAfter,
          instrumentName,
          firstSystem,
          geometry,
          scr.tempoMarks,
          null,
          scr.crossPartArpeggios,
        ));
        current = [];
        currentPageAfter = false;
      };
      for (const chunk of chunks) {
        if (chunk.breakBefore && current.length > 0) {
          currentPageAfter = chunk.pageBefore;
          flush();
        }
        const candidate = [...current, chunk];
        const r = candidate.flatMap((c) => c.right);
        const l = candidate.flatMap((c) => c.left);
        const geometry = systems.length === 0 ? firstGeometry : continuationGeometry;
        const natural = alignPianoEntries(r, l, this.options, null) + geometry.musicStart;
        if (natural > cw && current.length > 0) flush();
        current.push(chunk);
        if (chunk.forceAfter) {
          currentPageAfter = chunk.pageAfter;
          flush();
        }
      }
      flush();
    }
    const headerReserve = showPublicationHeader ? this.publicationHeaderReserve(scr) : 0;
    const pages = this.paginatePiano(systems, ch, dur, headerReserve);
    if (showPublicationHeader && pages[0]) this.addPublicationHeader(pages[0], scr, cw, headerReserve);
    this.pages.push(...pages);
    this.titleAndPageNumber("", width, height, cw);
  }

  fromScore(scr: S.Score, dur: string | null, width: number, height: number, showPublicationHeader = true): void {
    S.normalizeOpeningPickup(scr);
    for (const mark of scr.tempoMarks) mark.beatUnit = scr.tempoBeatUnit;
    this.pages = [];
    if (!scr.piano || scr.ensemble || scr.parts.length < 2) {
      this.clearIncrementalCache();
    }
    if (scr.ensemble && scr.parts.length > 0) {
      this.fromEnsembleScore(scr, dur, width, height, showPublicationHeader);
      this.rebuildRhythmInputSpans();
      return;
    }
    if (scr.piano && scr.parts.length >= 2) {
      try {
        this.fromPianoScore(scr, dur, width, height, showPublicationHeader);
        this.rebuildRhythmInputSpans();
      } catch (error) {
        // A failed build may have touched measure records before finishing
        // their system. Never reuse a partly normalized tree on recovery.
        this.clearIncrementalCache();
        throw error;
      }
      return;
    }
    const cw = width - this.options.marginLeft * 2;
    const ch = height - this.options.marginTop - this.options.marginBottom;
    const p = scr.parts[0];
    if (dur !== null) scr.clearSystemBreak();
    const l = new Line();
    const repMeasures = scr.playData.measures;
    let flowMeasure = 0;
    repMeasures.forEach((it, idx) => {
      for (let mid = it.mid; mid < it.end; mid++) {
        const m = p.measures[mid];
        const pass = it.pass;
        if (m.newSystem && l.entries.length > 0) {
          const last = l.entries[l.entries.length - 1];
          if (last instanceof LineBreak) {
            if (m.newPage) last.newPage = true;
          } else {
            const br = new LineBreak();
            br.newPage = m.newPage;
            l.entries.push(br);
          }
        }
        m.autoBeamGroup();
        const final = mid === it.end - 1 && idx === repMeasures.length - 1;
        l.load(m, pass, this.options, final, flowMeasure++, 0, scr.keyMarks, scr.textMarks);
      }
      if (it.endOfPass && dur === null) {
        const lst = l.entries[l.entries.length - 1];
        if (!(lst instanceof LineBreak)) l.entries.push(new LineBreak());
        (l.entries[l.entries.length - 1] as LineBreak).newPage = true;
      }
    });
    if (dur !== null) {
      const part = scr.parts[0];
      const mea = part.measures[part.measures.length - 1];
      const total = mea.position.plus(mea.duration);
      let pass: number | null = null;
      if (scr.playData.isSimpple) pass = scr.playData.measures.length;
      this.breakByDur(l, dur, total, pass);
    }
    l.connectTextFrames();
    const headerReserve = showPublicationHeader ? this.publicationHeaderReserve(scr) : 0;
    for (const g of l.layout(cw, ch, this.options, headerReserve, scr.tempoMarks)) this.pages.push(g);
    if (showPublicationHeader && this.pages[0]) this.addPublicationHeader(this.pages[0], scr, cw, headerReserve);
    this.titleAndPageNumber("", width, height, cw);
    this.rebuildRhythmInputSpans();
  }

  titleAndPageNumber(title: string, _width: number, height: number, cw: number): void {
    this.pages.forEach((pg, idx) => {
      pg.x += this.options.marginLeft;
      const tf = new TextFrame();
      tf.classes.add("publication-footer");
      tf.font = this.options.lrcFont.scaled(0.8);
      tf.text = title.split("\n")[0];
      tf.color = this.options.color;
      tf.x = (cw - tf.measureText()) / 2;
      tf.y = height - this.options.marginBottom * 0.5 - pg.y;
      tf.update();
      const tf1 = new TextFrame();
      tf1.classes.add("publication-footer");
      tf1.text = `${idx + 1}/${this.pages.length}`;
      tf1.color = this.options.color;
      tf1.y = tf.y;
      tf1.font = this.options.lrcFont.scaled(0.8 / 3);
      tf1.update();
      tf1.x = cw - tf1.width;
      pg.add(tf);
      pg.add(tf1);
    });
  }
}

function substringAfter(s: string, delim: string): string {
  const i = s.indexOf(delim);
  return i < 0 ? s : s.substring(i + delim.length);
}
