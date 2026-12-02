/**
 * 整理“乐谱”“排版”两个浮动面板：把原版的折叠分节改成分页，并把放错位置的
 * 项目挪到它所属的分组里。控件只是被移动（必要时改短标签），原版的监听、
 * 实时预览和“应用 / 取消”逻辑都不变；认不出的项目放进“其他”分组，不会丢。
 *
 * 另外两件事：
 * - 连接跨行小节线从“设置”移到“排版 › 线条”。它和原来一样即时生效；面板打开期间，
 *   排版的预览与应用会沿用它的当前值，而不是打开面板时记下的旧值。
 * - JPW 简谱没有“乐谱”面板，点“乐谱”时给出说明和格式转换（原来在“设置”里）。
 */
import type { App } from "../../editor/app";
import { hasInspectorDraft, requestCloseInspector } from "../inspector";
import { buildTabs, group, syncGroupVisibility, watchAttention, type TabSet } from "./tabs";

const rowLabel = (row: Element): string => (row.querySelector(":scope > span")?.textContent ?? "").trim();

function note(text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = "o-note";
  element.textContent = text;
  return element;
}

/** Shorten a row's visible label inside a titled group; the full name stays for assistive tech. */
function relabel(row: Element | null | undefined, text: string): void {
  const span = row?.querySelector(":scope > span");
  if (!row || !span) return;
  const full = (span.textContent ?? "").trim();
  span.textContent = text;
  row.querySelector("input, select")?.setAttribute("aria-label", full);
}

// ---------------------------------------------------------------------------
// 乐谱（键盘谱 / 数字谱）

function enhanceScore(app: App, body: HTMLElement): void {
  if (body.classList.contains("o-enhanced")) return;
  body.classList.add("o-enhanced", "o-score-body");
  const sections = Array.from(body.querySelectorAll<HTMLDetailsElement>(":scope > details"));
  const info = body.querySelector<HTMLElement>(":scope > .midi-import-info");
  const error = body.querySelector<HTMLElement>(":scope > [data-slash-import='error']");
  const used = new Set<Element>();

  // 把所有分节（含嵌套的“时值符号对应”）里的行按标签收集起来。
  const rows = new Map<string, Element>();
  const pieces: Element[] = [];
  const collect = (container: Element): void => {
    for (const child of Array.from(container.children)) {
      if (child.tagName === "SUMMARY") continue;
      if (child instanceof HTMLDetailsElement) { collect(child); continue; }
      pieces.push(child);
      if (child.matches("label.modal-row")) {
        const label = rowLabel(child);
        if (label && !rows.has(label)) rows.set(label, child);
      }
    }
  };
  for (const section of sections) collect(section);
  const row = (label: string | RegExp): Element | null => {
    for (const [text, element] of rows) {
      if (typeof label === "string" ? text === label : label.test(text)) { used.add(element); return element; }
    }
    return null;
  };
  const piece = (match: (element: Element) => boolean): Element | null => {
    const found = pieces.find((element) => !used.has(element) && match(element)) ?? null;
    if (found) used.add(found);
    return found;
  };
  const after = (anchor: Element | null, match: (element: Element) => boolean): Element | null => {
    if (!anchor) return null;
    const next = pieces[pieces.indexOf(anchor) + 1];
    if (!next || used.has(next) || !match(next)) return null;
    used.add(next);
    return next;
  };
  const before = (anchor: Element | null, match: (element: Element) => boolean): Element | null => {
    if (!anchor) return null;
    const previous = pieces[pieces.indexOf(anchor) - 1];
    if (!previous || used.has(previous) || !match(previous)) return null;
    used.add(previous);
    return previous;
  };
  const isHint = (element: Element): boolean => element.classList.contains("modal-hint");

  // 基本：调号、拍号、速度；标题与署名
  const basics = document.createElement("div");
  const key = row("调号");
  const meter = row(/^拍号/);
  const tempo = row(/^速度（BPM）/);
  const tempoUnit = row("速度音符");
  const meterHint = piece((element) => element.classList.contains("slash-meter-hint"));
  basics.append(group("调号、拍号与速度", key, meter, tempo, tempoUnit, meterHint));
  const credits = ["标题", "副标题", "作曲", "编曲", "作词"].map((label) => row(label));
  basics.append(group("标题与署名", ...credits));

  // 谱型与声部
  const kinds = document.createElement("div");
  const kind = row("谱子类型");
  const kindHint = after(kind, isHint);
  const keyLabels = row("谱面显示键盘按键");
  const tieZero = row("延音用 0 替代");
  const hideTie = row("隐藏延音字母");
  kinds.append(group("谱子类型", kind, kindHint, keyLabels, tieZero, hideTie));
  const voiceCount = row(/^声部数量/);
  const instrument = row("多声部乐器名称");
  const voiceHint = after(instrument, isHint) ?? piece((element) => isHint(element) && /声部|谱表/.test(element.textContent ?? ""));
  kinds.append(group("声部", voiceCount, instrument, voiceHint));
  kinds.append(conversionGroup(app));

  // 书写规则：时值符号、和弦顺序、括号用途
  const rules = document.createElement("div");
  const multiple = row("使用多种符号");
  const symbolsHint = before(multiple, isHint);
  const grid = piece((element) => element.classList.contains("slash-symbol-grid"));
  const noteValue = row("音符自身时值");
  const spaceValue = row("空格时值");
  const emptyBeats = row(/^空拍使用/);
  const zeroRests = row(/^保留 0 休止符/);
  rules.append(group("时值符号", symbolsHint, multiple, grid, noteValue, spaceValue, emptyBeats, zeroRests));
  const ordering = row("和弦书写顺序");
  rules.append(group("和弦", ordering));
  const bracketWarning = piece((element) => element.classList.contains("slash-bracket-warning"));
  const brackets = ["花括号 {}", "方括号 []", "竖线括号 | |", "尖括号 <>", "圆括号 ()"].map((label) => row(label));
  const unmapped = piece((element) => element.classList.contains("midi-import-warning"));
  rules.append(group("括号用途", bracketWarning, ...brackets, unmapped));

  // 认不出的项目放进“其他”，不会丢。
  const leftovers = pieces.filter((element) => !used.has(element));
  if (leftovers.length) rules.append(group("其他", ...leftovers));

  const tabs = buildTabs({
    label: "乐谱设置分类",
    storageKey: "score",
    tabs: [
      { id: "basics", label: "基本", panel: basics },
      { id: "kind", label: "谱型与声部", panel: kinds },
      { id: "rules", label: "书写规则", panel: rules },
    ],
  });
  watchAttention(tabs, "rules", [bracketWarning as HTMLElement | null, unmapped as HTMLElement | null]);
  body.replaceChildren(...[info, tabs.root, error].filter((element): element is HTMLElement => !!element));
  // 应用失败时，切到出错项所在的分页。
  if (error) {
    new MutationObserver(() => {
      if (error.hidden || !error.textContent) return;
      tabs.select(/拍号/.test(error.textContent) ? "basics" : /符号|括号|时值/.test(error.textContent) ? "rules" : tabs.current());
    }).observe(error, { attributes: true, attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true });
  }
  focusTabs(tabs);
}

/** 把“设置”里的“当前谱子类型”挪到这里：文本谱可以转换成另一种文本谱或 JPW 简谱。 */
function conversionGroup(app: App): HTMLElement {
  const current = app.documentFormat === "number" ? "number" : "keyboard";
  const names: Record<App["documentFormat"], string> = { keyboard: "键盘谱", number: "数字谱", jpw: "JPW 简谱" };
  const message = note("转换会改写文本谱的内容；如果文本里已经同时写了键盘谱和数字谱，只切换识别方式，不改写。");
  const actions = document.createElement("span");
  actions.className = "o-row__actions";
  const buttons: HTMLButtonElement[] = [];
  for (const target of [current === "keyboard" ? "number" : "keyboard", "jpw"] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "o-inline-action";
    button.textContent = target === "jpw" ? "转换为 JPW 简谱" : `转换为${names[target]}`;
    button.addEventListener("click", async () => {
      if (hasInspectorDraft()) {
        message.textContent = "请先应用或取消上面的修改，再转换格式。";
        message.dataset.tone = "warn";
        return;
      }
      const sameDocument = app.beginDocumentRead();
      for (const item of buttons) item.disabled = true;
      try {
        if (await requestCloseInspector() && sameDocument()) await app.changeDocumentFormat(target);
      } finally {
        for (const item of buttons) item.disabled = false;
      }
    });
    buttons.push(button);
    actions.append(button);
  }
  const line = document.createElement("div");
  line.className = "modal-row o-row--action";
  const label = document.createElement("span");
  label.textContent = `当前：${names[current]} TXT`;
  line.append(label, actions);
  return group("格式转换", line, message);
}

// ---------------------------------------------------------------------------
// 排版

function enhanceLayout(app: App, body: HTMLElement): void {
  if (body.classList.contains("o-enhanced")) return;
  const controls = body.querySelector<HTMLElement>(".engraving-controls");
  if (!controls) return;
  body.classList.add("o-enhanced", "o-layout-body");
  const sections = Array.from(controls.querySelectorAll<HTMLDetailsElement>(":scope > details"));
  const pieces: Element[] = [];
  for (const section of sections) {
    for (const child of Array.from(section.children)) if (child.tagName !== "SUMMARY") pieces.push(child);
  }
  const used = new Set<Element>();
  /** A row by the name of its control (range rows and labelled rows alike). */
  const byName = (name: string): Element | null => {
    const found = pieces.find((element) => !used.has(element)
      && element.querySelector(`:scope > input[name="${name}"], :scope > select[name="${name}"]`)) ?? null;
    if (found) used.add(found);
    return found;
  };
  const hintAfter = (anchor: Element | null): Element | null => {
    if (!anchor) return null;
    const next = pieces[pieces.indexOf(anchor) + 1];
    if (!next || used.has(next) || !next.classList.contains("modal-hint")) return null;
    used.add(next);
    return next;
  };

  // 页面
  const page = document.createElement("div");
  const preset = byName("pagePreset");
  const direction = byName("pageDirection");
  const pageSize = hintAfter(direction);
  const ink = byName("inkColor");
  page.append(group("纸张", preset, direction, pageSize, ink));
  const content = byName("contentScale");
  const contentHint = hintAfter(content);
  const notation = byName("notationScale");
  const notationHint = hintAfter(notation);
  const baseFont = byName("fontSize");
  page.append(group("尺寸", content, contentHint, notation, notationHint, baseFont));
  const measures = byName("measuresPerSystem");
  const lines = byName("linesPerPage");
  const systemGap = byName("systemGapScale");
  const justify = byName("justifyLastSystem");
  const systemHint = pieces.find((element) => !used.has(element) && element.classList.contains("modal-hint")
    && /自动分页/.test(element.textContent ?? "")) ?? null;
  if (systemHint) used.add(systemHint);
  page.append(group("谱行与分页", measures, lines, systemGap, systemHint, justify));

  // 音符
  const notes = document.createElement("div");
  notes.append(group("数字", byName("numberScale"), byName("numberBold"), byName("tieContinuationGray")));
  notes.append(group("间距", byName("noteGapScale"), byName("rhythmicSpacingEnabled"), byName("rhythmicSpacingExponent"), byName("chordRowGap")));
  const dotScale = byName("octaveDotScale");
  const dotDistance = byName("octaveDotDistance");
  const dotClearance = byName("octaveDotClearance");
  relabel(dotScale, "大小");
  relabel(dotDistance, "贴音距离");
  relabel(dotClearance, "与相邻音留白");
  notes.append(group("八度点", dotScale, dotDistance, dotClearance));
  const accidental = byName("accidentalScale");
  const accidentalGap = byName("accidentalGapScale");
  relabel(accidental, "大小");
  relabel(accidentalGap, "与数字间距");
  notes.append(group("升降号", accidental, accidentalGap));

  // 谱首
  const header = document.createElement("div");
  const titleCap = byName("titleSize");
  const creditSize = byName("creditSize");
  const field = (prefix: string, vertical: string, ...extra: Array<Element | null>): Element[] => {
    const rows = [byName(`${prefix}Scale`), byName(`${prefix}X`), byName(`${prefix}YOffset`)];
    relabel(rows[0], "字号缩放");
    relabel(rows[1], "水平位置");
    relabel(rows[2], vertical);
    return [...rows, ...extra].filter((row): row is Element => !!row);
  };
  relabel(titleCap, "字号上限");
  const titleRows = field("publicationTitle", "垂直微调", titleCap);
  header.append(group("标题", ...titleRows,
    titleCap ? note("标题先按页面自动定字号，再受“字号上限”限制；平时调大小用“字号缩放”。") : null));
  header.append(group("副标题", ...field("publicationSubtitle", "垂直微调")));
  const metaRows = field("publicationMeta", "垂直位置");
  const firstGap = byName("publicationFirstSystemGap");
  relabel(firstGap, "与第一谱行距离");
  header.append(group("调号、拍号与速度", ...metaRows, firstGap));
  header.append(group("作词作曲", ...field("publicationCredit", "垂直微调")));
  // “署名字号”只作用于帮助里的标题页样例，谱面的作词作曲字号由上面的“字号缩放”决定，所以不再显示。
  if (creditSize) {
    const holder = document.createElement("div");
    holder.hidden = true;
    holder.className = "o-layout__unused";
    holder.append(creditSize);
    header.append(holder);
  }

  // 线条：小节线、钢琴双手
  const strokes = document.createElement("div");
  const barline = byName("barlineWidth");
  const finalWidth = byName("finalBarlineWidth");
  const finalGap = byName("finalBarlineGap");
  relabel(barline, "普通小节线粗细");
  relabel(finalWidth, "终止线粗细");
  relabel(finalGap, "终止线间距");
  const hideNumbers = byName("hideBarNumber");
  const connect = barlineConnectionRow(app, body);
  strokes.append(group("小节线", barline, finalWidth, finalGap, connect, hideNumbers));
  const instrumentRow = byName("instrumentName");
  // 文本谱的乐器名称在“乐谱 › 谱型与声部”里设置；这里只给 JPW 简谱保留。
  if (instrumentRow && app && app.documentFormat !== "jpw") (instrumentRow as HTMLElement).hidden = true;
  const piano = ["pianoHandGap", "braceWidthScale", "braceStrokeWidth", "pianoLeftLineWidth", "pianoConnectorScale"].map(byName);
  strokes.append(group("钢琴双手（仅双行谱）", instrumentRow, ...piano));

  // 刻度
  const ruler = document.createElement("div");
  const rulerRows = [byName("rhythmGuideEnabled"), byName("rhythmGuideMode"), byName("rhythmGuideDivision"), byName("rhythmGuideDotted")];
  relabel(rulerRows[0], "显示节奏刻度线");
  const rulerHint = pieces.find((element) => !used.has(element) && element.classList.contains("modal-hint")) ?? null;
  if (rulerHint) used.add(rulerHint);
  ruler.append(group("节奏刻度线", ...rulerRows, rulerHint));

  const leftovers = pieces.filter((element) => !used.has(element));
  if (leftovers.length) ruler.append(group("其他", ...leftovers));

  const tabs = buildTabs({
    label: "排版分类",
    storageKey: "layout",
    tabs: [
      { id: "page", label: "页面", panel: page },
      { id: "notes", label: "音符", panel: notes },
      { id: "header", label: "谱首", panel: header },
      { id: "strokes", label: "线条", panel: strokes },
      { id: "ruler", label: "刻度", panel: ruler },
    ],
  });
  controls.hidden = true;
  controls.before(tabs.root);
  for (const panel of [page, notes, header, strokes, ruler]) syncGroupVisibility(panel);
  const hint = body.querySelector(":scope > .engraving-hint");
  if (hint) hint.classList.add("o-note");
  focusTabs(tabs);
}

/** 连接跨行小节线：即时生效；面板打开期间让排版的预览和应用都沿用它的当前值。 */
function barlineConnectionRow(app: App, body: HTMLElement): HTMLElement {
  const row = document.createElement("label");
  row.className = "modal-row o-row--live";
  const text = document.createElement("span");
  text.textContent = "连接跨行小节线";
  const tag = document.createElement("small");
  tag.className = "o-live-tag";
  tag.textContent = "即时生效";
  text.append(tag);
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = app.engravingStyle.connectBarlines;
  input.setAttribute("aria-description", "修改后立即应用，不需要点“应用”。");
  row.append(text, input);
  input.addEventListener("change", (event) => {
    event.stopPropagation();
    app.setBarlineConnectionsEnabled(input.checked);
    // 让面板里尚未应用的其他修改重新预览（预览会沿用刚才的新值）。
    body.querySelector<HTMLInputElement>('input[name="numberBold"]')?.dispatchEvent(new Event("change"));
  });
  input.addEventListener("input", (event) => event.stopPropagation());
  return row;
}

function focusTabs(tabs: TabSet): void {
  // 原版会把焦点放在第一个输入框；分页后它可能在别的分页里，改为聚焦当前分页标签。
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest(".o-tabs__panel:not([hidden])")) return;
  tabs.tab(tabs.current())?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// JPW 简谱点“乐谱”

let popover: HTMLElement | null = null;

function closePopover(restore = true): void {
  if (!popover) return;
  popover.remove();
  popover = null;
  document.getElementById("btn-score-settings")?.setAttribute("aria-expanded", "false");
  if (restore) document.getElementById("btn-score-settings")?.focus({ preventScroll: true });
}

function openJpwPopover(app: App, anchor: HTMLElement): void {
  closePopover(false);
  const box = document.createElement("div");
  box.className = "o-popover";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "乐谱");
  const title = document.createElement("div");
  title.className = "o-popover__title";
  title.textContent = "乐谱 · JPW 简谱";
  const lede = note("JPW 简谱的标题、调号、拍号和速度写在文本谱里；进入「打谱」后，也可以直接点击谱面上的标题、调号或拍号修改。");
  const actions = document.createElement("div");
  actions.className = "o-popover__actions";
  const convert = (target: App["documentFormat"], label: string): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      closePopover();
      void app.changeDocumentFormat(target);
    });
    return button;
  };
  actions.append(convert("keyboard", "转换为键盘谱"), convert("number", "转换为数字谱"));
  const caution = note("转换会改写文本谱的内容。");
  box.append(title, lede, actions, caution);
  document.body.append(box);
  const rect = anchor.getBoundingClientRect();
  const width = box.offsetWidth;
  box.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  box.style.top = `${rect.bottom + 8}px`;
  anchor.setAttribute("aria-expanded", "true");
  popover = box;
  box.querySelector<HTMLButtonElement>("button")?.focus();
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closePopover(); }
  });
}

export function toggleJpwScorePopover(app: App): void {
  const button = document.getElementById("btn-score-settings");
  if (!button) return;
  if (popover) closePopover();
  else openJpwPopover(app, button);
}

function dismissPopoverOutside(): void {
  document.addEventListener("pointerdown", (event) => {
    if (!popover) return;
    const target = event.target as Node;
    if (popover.contains(target) || document.getElementById("btn-score-settings")?.contains(target)) return;
    closePopover(false);
  });
  document.addEventListener("editor:document-replaced", () => closePopover(false));
}

// ---------------------------------------------------------------------------

export function setupInspectorEnhancements(app: App): void {
  const pane = document.getElementById("inspector-pane");
  if (pane) {
    const run = (): void => {
      if (pane.hidden) return;
      const score = pane.querySelector<HTMLElement>(".inspector-content > .slash-settings-body");
      if (pane.dataset.inspectorId === "score" && score) enhanceScore(app, score);
      const layout = pane.querySelector<HTMLElement>(".inspector-content > .engraving-dialog-body");
      if (pane.dataset.inspectorId === "layout" && layout) enhanceLayout(app, layout);
    };
    new MutationObserver(run).observe(pane, { childList: true, attributes: true, attributeFilter: ["hidden", "data-inspector-id"] });
    run();
  }
  dismissPopoverOutside();
}
