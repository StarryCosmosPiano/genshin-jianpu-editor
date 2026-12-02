/**
 * 整理谱面右键菜单：原版是三十来个按钮排成的一长列，这里按用途分成
 * “时值 / 连音 / 装饰与连线 / 标记 / 小节”几组，时值和连音做成紧凑的小按钮。
 * 按钮本身只是被移动并换上更短的文字（完整名称保留给读屏和悬停提示），
 * 点击后执行的仍是原版命令。认不出的按钮放进“其他”，不会丢。
 * 另外：方向键可以在按钮之间移动，菜单始终完整显示在窗口里。
 */

interface Rule {
  group: GroupId;
  match: RegExp;
  label?: string;
  glyph?: string;
  danger?: boolean;
}

type GroupId = "duration" | "tuplet" | "ornament" | "mark" | "measure" | "other";

const GROUPS: Array<{ id: GroupId; title: string }> = [
  { id: "duration", title: "时值" },
  { id: "tuplet", title: "连音" },
  { id: "ornament", title: "装饰与连线" },
  { id: "mark", title: "标记" },
  { id: "measure", title: "小节" },
  { id: "other", title: "其他" },
];

// 音符字形与工具栏的时值按钮相同（Bravura 字体）。
const RULES: Rule[] = [
  { group: "duration", match: /^全音符$/, label: "全", glyph: "\u{1D15D}" },
  { group: "duration", match: /^2\s*分音符$/, label: "2", glyph: "\u{1D15E}" },
  { group: "duration", match: /^4\s*分音符$/, label: "4", glyph: "\u{1D15F}" },
  { group: "duration", match: /^8\s*分音符$/, label: "8", glyph: "\u{1D160}" },
  { group: "duration", match: /^16\s*分音符$/, label: "16", glyph: "\u{1D161}" },
  { group: "duration", match: /^32\s*分音符$/, label: "32", glyph: "\u{1D162}" },
  { group: "duration", match: /^64\s*分音符$/, label: "64", glyph: "\u{1D163}" },
  { group: "duration", match: /^切换附点$/, label: "附点" },
  { group: "tuplet", match: /^在光标处创建(.+连音)$/ },
  { group: "ornament", match: /^连接选中的两个音$/, label: "连接选中的音" },
  { group: "ornament", match: /^琶音$/ },
  { group: "ornament", match: /^跨谱行琶音$/ },
  { group: "ornament", match: /^上波音$/ },
  { group: "ornament", match: /^下波音$/ },
  { group: "ornament", match: /^Tr\s*颤音$/, label: "颤音" },
  { group: "ornament", match: /^倚音/, label: "倚音…" },
  { group: "ornament", match: /^延长号$/ },
  { group: "mark", match: /^设置当前位置速度/, label: "速度…" },
  { group: "mark", match: /^渐快到/, label: "渐快…" },
  { group: "mark", match: /^渐慢到/, label: "渐慢…" },
  { group: "mark", match: /^从这里换调/, label: "换调…" },
  { group: "mark", match: /^从本小节更换拍号/, label: "换拍号…" },
  { group: "mark", match: /^添加文本/, label: "文本…" },
  { group: "measure", match: /^在当前小节前插入小节$/, label: "在前面插入" },
  { group: "measure", match: /^在当前小节后插入小节$/, label: "在后面插入" },
  { group: "measure", match: /^删除当前\/选中音符所在小节$/, label: "删除小节", danger: true },
];

let lastPointer: { x: number; y: number } | null = null;

function enhance(menu: HTMLElement): void {
  if (menu.classList.contains("o-ctx")) return;
  const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>(":scope > button"));
  if (!buttons.length) return;
  const title = menu.querySelector<HTMLElement>(":scope > .score-input-context-title");
  const hadFocus = menu.contains(document.activeElement);
  const groups = new Map<GroupId, HTMLButtonElement[]>();

  for (const button of buttons) {
    const full = (button.textContent ?? "").trim();
    const rule = RULES.find((entry) => entry.match.test(full));
    const id: GroupId = rule?.group ?? "other";
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(button);
    if (!rule) continue;
    const short = rule.label ?? (rule.group === "tuplet" ? full.replace(rule.match, "$1") : full);
    button.setAttribute("aria-label", full);
    // 不可用的按钮保留原版的原因说明，可用的按钮悬停显示完整名称。
    if (!button.disabled || !button.title) button.title = full;
    if (rule.danger) button.dataset.tone = "danger";
    if (rule.glyph) {
      const glyph = document.createElement("span");
      glyph.className = "o-ctx__glyph";
      glyph.dataset.division = rule.label;
      glyph.textContent = rule.glyph;
      glyph.setAttribute("aria-hidden", "true");
      const caption = document.createElement("span");
      caption.className = "o-ctx__caption";
      caption.textContent = rule.label ?? "";
      caption.setAttribute("aria-hidden", "true");
      button.replaceChildren(glyph, caption);
      button.classList.add("o-ctx__note");
    } else {
      button.textContent = short;
    }
  }

  menu.classList.add("o-ctx");
  const sections: HTMLElement[] = [];
  for (const { id, title: name } of GROUPS) {
    const members = groups.get(id);
    if (!members?.length) continue;
    const section = document.createElement("div");
    section.className = `o-ctx__group o-ctx__group--${id}`;
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", name);
    const heading = document.createElement("div");
    heading.className = "o-ctx__label";
    heading.textContent = name;
    heading.setAttribute("aria-hidden", "true");
    const grid = document.createElement("div");
    grid.className = "o-ctx__grid";
    grid.append(...members);
    section.append(heading, grid);
    sections.push(section);
  }
  menu.replaceChildren(...[title, ...sections].filter((node): node is HTMLElement => !!node));
  place(menu);
  if (hadFocus || document.activeElement === document.body) {
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }
  menu.addEventListener("keydown", (event) => navigate(menu, event));
}

/** Keep the whole menu inside the window, preferring the spot that was clicked. */
function place(menu: HTMLElement): void {
  const margin = 8;
  const rect = menu.getBoundingClientRect();
  const width = rect.width;
  const height = Math.min(rect.height, window.innerHeight - margin * 2);
  const x = lastPointer?.x ?? rect.left;
  const y = lastPointer?.y ?? rect.top;
  let left = x;
  if (left + width > window.innerWidth - margin) left = Math.max(margin, x - width);
  let top = y;
  if (top + height > window.innerHeight - margin) top = Math.max(margin, y - height);
  if (top + height > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - margin - height);
  menu.style.left = `${Math.round(Math.max(margin, Math.min(left, window.innerWidth - margin - width)))}px`;
  menu.style.top = `${Math.round(top)}px`;
}

/** Arrow keys move between enabled buttons; up/down jump to the nearest button in the next row. */
function navigate(menu: HTMLElement, event: KeyboardEvent): void {
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  let next = current;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = items.length - 1;
  else if (current < 0) next = 0;
  else if (event.key === "ArrowRight") next = (current + 1) % items.length;
  else if (event.key === "ArrowLeft") next = (current - 1 + items.length) % items.length;
  else {
    const from = items[current].getBoundingClientRect();
    const down = event.key === "ArrowDown";
    const centre = from.left + from.width / 2;
    let best = -1;
    let bestScore = Infinity;
    items.forEach((item, index) => {
      if (index === current) return;
      const rect = item.getBoundingClientRect();
      const ahead = down ? rect.top >= from.bottom - 2 : rect.bottom <= from.top + 2;
      if (!ahead) return;
      const score = Math.abs(down ? rect.top - from.bottom : from.top - rect.bottom) * 4
        + Math.abs(rect.left + rect.width / 2 - centre);
      if (score < bestScore) { bestScore = score; best = index; }
    });
    next = best >= 0 ? best : down ? 0 : items.length - 1;
  }
  items[next]?.focus();
}

export function setupContextMenuEnhancements(): void {
  document.addEventListener("contextmenu", (event) => {
    lastPointer = { x: event.clientX, y: event.clientY };
  }, true);
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof HTMLElement && node.classList.contains("score-input-context-menu")) enhance(node);
      }
    }
  }).observe(document.body, { childList: true });
}
