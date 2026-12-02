import type { App } from "../../editor/app";
import { buildCommands, type Command } from "./commands";
import { isMac } from "./controls";

interface Ranked { command: Command; score: number; start: number }

function rank(command: Command, query: string): Ranked | null {
  if (!query) return { command, score: 1, start: -1 };
  const label = command.label.toLowerCase();
  const hint = (command.hint ?? "").toLowerCase();
  const keywords = (command.keywords ?? "").toLowerCase();
  const at = label.indexOf(query);
  if (at === 0) return { command, score: 120, start: at };
  if (at > 0) return { command, score: 100 - at, start: at };
  const words = keywords.split(/\s+/);
  if (words.some((word) => word.startsWith(query))) return { command, score: 70, start: -1 };
  if (keywords.includes(query)) return { command, score: 55, start: -1 };
  if (hint.includes(query)) return { command, score: 40, start: -1 };
  // Loose subsequence on the label (e.g. "导出" typed as "导 出").
  let from = 0;
  for (const char of query.replace(/\s+/g, "")) {
    from = label.indexOf(char, from);
    if (from < 0) return null;
    from++;
  }
  return { command, score: 20, start: -1 };
}

/** Ctrl/⌘ K (or Ctrl Shift P) opens a searchable list of every editor command. */
export function setupPalette(app: App): { open: () => void } {
  let layer: HTMLDivElement | null = null;
  let input!: HTMLInputElement;
  let list!: HTMLUListElement;
  let results: Ranked[] = [];
  let active = 0;
  let returnFocus: HTMLElement | null = null;
  let commands: Command[] = [];

  const close = (restore = true): void => {
    if (!layer) return;
    layer.remove();
    layer = null;
    if (restore && returnFocus && document.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  };

  const run = (index: number): void => {
    const entry = results[index];
    if (!entry || (entry.command.available && !entry.command.available())) return;
    close(true);
    // Let the palette's own key events finish before the command opens its UI.
    window.setTimeout(() => void entry.command.run(), 0);
  };

  const setActive = (index: number, scroll = true): void => {
    if (!results.length) return;
    active = (index + results.length) % results.length;
    list.querySelectorAll<HTMLElement>(".o-palette__item").forEach((item) => {
      const on = Number(item.dataset.index) === active;
      item.classList.toggle("is-active", on);
      item.setAttribute("aria-selected", String(on));
      if (on) {
        input.setAttribute("aria-activedescendant", item.id);
        if (scroll) item.scrollIntoView({ block: "nearest" });
      }
    });
  };

  const render = (): void => {
    const query = input.value.trim().toLowerCase();
    results = commands
      .map((command) => rank(command, query))
      .filter((entry): entry is Ranked => entry !== null)
      .filter((entry) => !query || !entry.command.available || entry.command.available() || entry.score >= 70);
    if (query) results.sort((a, b) => b.score - a.score);
    list.replaceChildren();
    if (!results.length) {
      const empty = document.createElement("li");
      empty.className = "o-palette__empty";
      empty.textContent = "没有找到匹配的命令。试试“导出”“播放”或“daochu”。";
      list.append(empty);
      input.removeAttribute("aria-activedescendant");
      return;
    }
    let group = "";
    results.forEach((entry, index) => {
      const { command } = entry;
      if (!query && command.group !== group) {
        group = command.group;
        const heading = document.createElement("li");
        heading.className = "o-palette__group";
        heading.setAttribute("role", "presentation");
        heading.textContent = group;
        list.append(heading);
      }
      const item = document.createElement("li");
      item.className = "o-palette__item";
      item.id = `palette-command-${command.id}`;
      item.dataset.index = String(index);
      item.setAttribute("role", "option");
      const enabled = !command.available || command.available();
      if (!enabled) item.setAttribute("aria-disabled", "true");
      const icon = document.createElement("span");
      icon.className = "o-ic";
      icon.setAttribute("aria-hidden", "true");
      if (command.icon) icon.style.setProperty("--o-icon", `var(--oi-${command.icon})`);
      const text = document.createElement("span");
      text.className = "o-palette__text";
      const label = document.createElement("span");
      label.className = "o-palette__label";
      if (entry.start >= 0 && query) {
        const before = command.label.slice(0, entry.start);
        const match = command.label.slice(entry.start, entry.start + query.length);
        const mark = document.createElement("mark");
        mark.textContent = match;
        label.append(before, mark, command.label.slice(entry.start + query.length));
      } else label.textContent = command.label;
      text.append(label);
      if (command.hint || !enabled) {
        const hint = document.createElement("span");
        hint.className = "o-palette__hint";
        hint.textContent = enabled ? command.hint ?? "" : "当前不可用";
        text.append(hint);
      }
      const keys = document.createElement("span");
      keys.className = "o-palette__keys";
      for (const key of command.keys ?? []) {
        const kbd = document.createElement("kbd");
        kbd.textContent = key;
        keys.append(kbd);
      }
      item.append(icon, text, keys);
      item.addEventListener("pointermove", () => { if (active !== index) setActive(index, false); });
      item.addEventListener("click", () => run(index));
      list.append(item);
    });
    setActive(0);
  };

  const open = (): void => {
    if (layer) { input.focus(); input.select(); return; }
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    commands = buildCommands(app);
    layer = document.createElement("div");
    layer.className = "o-palette-layer";
    layer.addEventListener("pointerdown", (event) => { if (event.target === layer) close(true); });
    const dialog = document.createElement("div");
    dialog.className = "o-palette";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "命令");
    const field = document.createElement("div");
    field.className = "o-palette__field";
    const icon = document.createElement("span");
    icon.className = "o-ic";
    icon.setAttribute("aria-hidden", "true");
    input = document.createElement("input");
    input.className = "o-palette__input";
    input.type = "text";
    input.placeholder = "输入命令，例如“导出”“五线谱”或拼音“bf”";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", "palette-command-list");
    input.setAttribute("aria-autocomplete", "list");
    input.spellcheck = false;
    input.autocomplete = "off";
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "o-palette__close";
    dismiss.setAttribute("aria-label", "关闭命令面板");
    dismiss.title = "关闭（Esc）";
    dismiss.addEventListener("click", () => close(true));
    field.append(icon, input, dismiss);
    list = document.createElement("ul");
    list.className = "o-palette__list";
    list.id = "palette-command-list";
    list.setAttribute("role", "listbox");
    const foot = document.createElement("div");
    foot.className = "o-palette__foot";
    foot.innerHTML = "<span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 执行</span><span><kbd>Esc</kbd> 关闭</span>";
    dialog.append(field, list, foot);
    layer.append(dialog);
    document.body.append(layer);
    input.addEventListener("input", render);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown") { event.preventDefault(); setActive(active + 1); }
      else if (event.key === "ArrowUp") { event.preventDefault(); setActive(active - 1); }
      else if (event.key === "Home" && !input.value) { event.preventDefault(); setActive(0); }
      else if (event.key === "End" && !input.value) { event.preventDefault(); setActive(results.length - 1); }
      else if (event.key === "Enter") { event.preventDefault(); run(active); }
      else if (event.key === "Escape") { event.preventDefault(); close(true); }
      else if (event.key === "Tab") event.preventDefault();
      event.stopPropagation();
    });
    render();
    input.focus();
  };

  window.addEventListener("keydown", (event) => {
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const combo = (mod && !event.shiftKey && !event.altKey && event.code === "KeyK")
      || (event.ctrlKey && event.shiftKey && !event.altKey && event.code === "KeyP");
    if (!combo || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (layer) close(true); else open();
  }, true);

  document.getElementById("btn-command-palette")?.addEventListener("click", open);
  return { open };
}
