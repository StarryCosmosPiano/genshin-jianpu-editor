/**
 * 运行时整理原版编辑器创建的对话框：
 * - 导出：给每种格式加标记和一句说明；
 * - 设置：按“界面 / 启动与保存 / 声部 / 播放”分页，挪走不属于这里的项目；
 * - 由 modal() 创建的对话框支持 Esc 关闭（行为与点击遮罩相同，有改动时照常询问）。
 * 控件本身只是被移动，原版的监听和“确定”逻辑完全不变；认不出的项目原样保留。
 */
import { buildTabs, group, type TabSpec } from "./tabs";

const EXPORT_FORMATS: Array<{ match: RegExp; mark: string; kind?: "print"; desc: string }> = [
  { match: /^PNG/, mark: "PNG", kind: "print", desc: "每页一张图片，方便发到群里" },
  { match: /^混排 PDF/, mark: "PDF", kind: "print", desc: "简谱与五线谱混排的整份乐谱" },
  { match: /^PDF/, mark: "PDF", kind: "print", desc: "整份乐谱，适合打印和存档" },
  { match: /^PPTX/, mark: "PPT", desc: "矢量幻灯片，放大也清晰" },
  { match: /^MIDI/, mark: "MIDI", desc: "按当前速度与声部导出音符" },
  { match: /^MusicXML/, mark: "XML", desc: "在五线谱软件里继续编辑" },
  { match: /^键盘谱/, mark: "TXT", desc: "原琴键位文本谱" },
  { match: /^数字谱/, mark: "TXT", desc: "1–7 数字文本谱" },
  { match: /^JPW/, mark: "JPW", desc: "JP-Word 简谱源文件" },
];

function decorateExport(box: HTMLElement): void {
  const title = box.querySelector(".modal-title");
  if (title?.textContent?.trim() !== "导出" || box.classList.contains("o-export-box")) return;
  const list = title.nextElementSibling;
  if (!(list instanceof HTMLElement)) return;
  box.classList.add("o-export-box");
  list.classList.add("o-export-list");
  for (const button of Array.from(list.querySelectorAll<HTMLButtonElement>(":scope > button"))) {
    const text = button.textContent?.trim() ?? "";
    const format = EXPORT_FORMATS.find((entry) => entry.match.test(text));
    if (!format) continue;
    const mark = document.createElement("span");
    mark.className = "o-export__mark";
    mark.textContent = format.mark;
    if (format.kind) mark.dataset.kind = format.kind;
    mark.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "o-export__label";
    label.textContent = text;
    const desc = document.createElement("span");
    desc.className = "o-export__desc";
    desc.textContent = format.desc;
    button.replaceChildren(mark, label, desc);
    button.setAttribute("aria-label", text);
    button.setAttribute("aria-description", format.desc);
  }
}

// ---------------------------------------------------------------------------
// 设置

const labelOf = (element: Element): string =>
  (element.querySelector(":scope > span")?.textContent ?? "").trim();

const summaryOf = (details: HTMLDetailsElement): string =>
  (details.querySelector(":scope > summary")?.textContent ?? "").trim();

/** Children of a details element without its summary, in order. */
const contentsOf = (details: HTMLDetailsElement): Element[] =>
  Array.from(details.children).filter((child) => child.tagName !== "SUMMARY");

function percentOutput(range: HTMLInputElement): HTMLOutputElement {
  const output = document.createElement("output");
  output.className = "o-range-value";
  const sync = (): void => { output.textContent = `${range.value}%`; };
  range.addEventListener("input", sync);
  sync();
  return output;
}

function note(text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = "o-note";
  element.textContent = text;
  return element;
}

function enhanceSettings(box: HTMLElement): void {
  const title = box.querySelector(":scope > .modal-title");
  if (title?.textContent?.trim() !== "设置" || !box.classList.contains("options-box")) return;
  if (box.classList.contains("o-settings")) return;
  const body = title.nextElementSibling;
  const footer = box.querySelector(":scope > .modal-footer");
  if (!(body instanceof HTMLElement) || !footer || body === footer) return;

  const children = Array.from(body.children);
  const rows = new Map<string, HTMLElement>();
  const details = new Map<string, HTMLDetailsElement>();
  for (const child of children) {
    if (child instanceof HTMLDetailsElement) details.set(summaryOf(child), child);
    else if (child instanceof HTMLElement && child.matches("label.modal-row")) rows.set(labelOf(child), child);
  }
  const used = new Set<Element>();
  const take = (row: Element | null | undefined): Element | null => {
    if (!row) return null;
    used.add(row);
    return row;
  };
  const moved = document.createElement("div");
  moved.className = "o-settings__moved";
  moved.hidden = true;

  // 不属于“应用设置”的项目：谱子类型与声部数量属于当前乐谱，连接跨行小节线属于排版。
  const pointers: string[] = [];
  const format = rows.get("当前谱子类型");
  if (format) {
    moved.append(format);
    used.add(format);
    pointers.push("谱子类型");
  }
  const barlines = rows.get("连接跨行小节线");
  if (barlines) {
    moved.append(barlines);
    used.add(barlines);
  }

  // 界面
  const ui = document.createElement("div");
  const uiRows = ["外观", "文本编辑器位置", "拍数位置显示", "快捷键"].map((label) => take(rows.get(label)));
  ui.append(group(null, ...uiRows));
  if (barlines && !used.has(barlines)) ui.append(group("谱面", take(barlines)));
  if (format && !used.has(format)) ui.append(group("当前乐谱", take(format)));

  // 启动与保存
  const startup = document.createElement("div");
  const startupDetails = details.get("启动");
  if (startupDetails) { used.add(startupDetails); startup.append(group("启动时", ...contentsOf(startupDetails))); }
  const backup = details.get("自动保存与恢复历史");
  if (backup) { used.add(backup); startup.append(group("自动保存与恢复历史", ...contentsOf(backup))); }

  // 声部（仅文本谱）
  let voices: HTMLElement | null = null;
  const multi = details.get("多声部 TXT");
  if (multi) {
    used.add(multi);
    voices = document.createElement("div");
    const parts = contentsOf(multi);
    const countRow = parts.find((part) => labelOf(part).startsWith("声部数量"));
    const debugRow = parts.find((part) => labelOf(part).startsWith("显示隐形标记"));
    if (countRow) {
      moved.append(countRow);
      pointers.push("声部数量");
      const count = countRow.querySelector("input")?.value ?? "";
      voices.append(note(`当前有 ${count} 个声部；声部数量在「乐谱」中修改。`));
    }
    const colors = parts.filter((part) => part !== countRow && part !== debugRow);
    voices.append(group("声部颜色", ...colors));
    if (debugRow) voices.append(group("调试", debugRow));
  }

  // 播放：音源与声部音量
  const playback = document.createElement("div");
  const sound = children.find((child): child is HTMLDetailsElement =>
    child instanceof HTMLDetailsElement && child.classList.contains("soundfont-options"));
  if (sound) {
    used.add(sound);
    sound.classList.add("o-settings__sound");
    playback.append(group("播放音源", sound));
  }
  const volumeTitle = children.find((child) => !used.has(child) && child.tagName === "DIV"
    && (child.textContent ?? "").includes("声部音量"));
  if (volumeTitle) {
    used.add(volumeTitle);
    const index = children.indexOf(volumeTitle);
    const sliders: Element[] = [];
    for (const child of children.slice(index + 1)) {
      const range = child.querySelector<HTMLInputElement>(":scope > input[type=range]");
      if (!child.matches("label.modal-row") || !range) break;
      used.add(child);
      child.classList.add("o-row--range");
      child.append(percentOutput(range));
      sliders.push(child);
    }
    const box = group("声部音量", ...sliders);
    box.append(note("播放和导出 MIDI 时按这里的音量写入；修改后重新播放生效。"));
    playback.append(box);
    volumeTitle.remove();
  }

  // 认不出的项目留在“界面”里，什么都不会丢。
  const leftovers = children.filter((child) => !used.has(child) && child !== moved);
  if (leftovers.length) ui.append(group("其他", ...leftovers));
  const destinations: string[] = [];
  if (pointers.length) destinations.push(`${pointers.join("和")}在「乐谱」中设置`);
  if (barlines && barlines.parentElement === moved) destinations.push("连接跨行小节线在「排版 › 线条」中");
  if (destinations.length) ui.append(note(`${destinations.join("；")}。`));

  const tabs: TabSpec[] = [
    { id: "ui", label: "界面", icon: "display", panel: ui },
    { id: "startup", label: "启动与保存", icon: "history", panel: startup },
  ];
  if (voices) tabs.push({ id: "voices", label: "声部", icon: "voices", panel: voices });
  tabs.push({
    id: "playback", label: "播放", icon: "speaker", panel: playback,
    // 音源列表按需加载：打开“播放”页时再展开（原版是展开这一节时加载）。
    onShow: () => { if (sound && !sound.open) sound.open = true; },
  });

  box.classList.add("o-settings");
  // 右上角的关闭按钮：与点遮罩、按 Esc 相同，有未保存的修改时由原版询问。
  const close = document.createElement("button");
  close.type = "button";
  close.className = "o-dialog-close";
  close.setAttribute("aria-label", "关闭设置");
  close.title = "关闭（Esc）";
  close.addEventListener("click", () => (box.parentElement as HTMLElement | null)?.click());
  title.append(close);
  const set = buildTabs({ label: "设置分类", tabs, orientation: "vertical", storageKey: "settings" });
  body.classList.add("o-settings__body");
  body.replaceChildren(set.root, moved);
  set.tab(set.current())?.focus();
}

// ---------------------------------------------------------------------------
// Esc 关闭对话框：能点遮罩关闭的，与点击遮罩完全相同（有未应用的修改时由原版询问）；
// 否则等同于点“取消”或“关闭”。两者都没有的对话框保持原样。

function closeOnEscape(overlay: HTMLElement): void {
  overlay.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !overlay.isConnected) return;
    if (typeof overlay.onclick === "function") {
      event.preventDefault();
      event.stopPropagation();
      overlay.click();
      return;
    }
    const footer = overlay.querySelector(".modal-box > .modal-footer");
    const cancel = Array.from(footer?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => !button.disabled && ["取消", "关闭"].includes((button.textContent ?? "").trim()));
    if (!cancel) return;
    event.preventDefault();
    event.stopPropagation();
    cancel.click();
  });
}

export function setupDialogEnhancements(): void {
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof HTMLElement) || !node.classList.contains("modal-overlay")) continue;
        const box = node.querySelector<HTMLElement>(".modal-box");
        if (!box) continue;
        decorateExport(box);
        enhanceSettings(box);
        closeOnEscape(node);
      }
    }
  }).observe(document.body, { childList: true });
}
