/**
 * Small accessible tab set used to regroup the editor's settings windows.
 * Panels hold the editor's own controls (moved, not copied), so every
 * listener and the dialogs' apply logic keep working unchanged.
 */
export interface TabSpec {
  id: string;
  label: string;
  /** Name of an --oi-* icon, shown in vertical tab lists. */
  icon?: string;
  panel: HTMLElement;
  onShow?: () => void;
}

export interface TabSet {
  root: HTMLElement;
  list: HTMLElement;
  select(id: string, focus?: boolean): void;
  current(): string;
  tab(id: string): HTMLButtonElement | null;
}

let sequence = 0;

function remembered(key: string | undefined): string | null {
  if (!key) return null;
  try {
    const name = `jpeditor.ui.tab.${key}`;
    const saved = localStorage.getItem(name);
    if (saved !== null) return saved;
    const previous = `opus.tab.${key}`;
    const value = localStorage.getItem(previous);
    if (value !== null) {
      localStorage.setItem(name, value);
      localStorage.removeItem(previous);
    }
    return value;
  } catch { return null; }
}

function remember(key: string | undefined, id: string): void {
  if (!key) return;
  try { localStorage.setItem(`jpeditor.ui.tab.${key}`, id); } catch { /* storage unavailable */ }
}

export function buildTabs(options: {
  label: string;
  tabs: TabSpec[];
  orientation?: "horizontal" | "vertical";
  /** Remembers the last tab of this window between openings. */
  storageKey?: string;
  initial?: string;
  className?: string;
}): TabSet {
  const prefix = `o-tabs-${++sequence}`;
  const vertical = options.orientation === "vertical";
  const root = document.createElement("div");
  root.className = `o-tabs ${vertical ? "o-tabs--vertical" : "o-tabs--horizontal"}${options.className ? ` ${options.className}` : ""}`;
  const list = document.createElement("div");
  list.className = "o-tabs__list";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", options.label);
  list.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
  const panels = document.createElement("div");
  panels.className = "o-tabs__panels";
  const buttons = new Map<string, HTMLButtonElement>();
  let active = "";

  for (const spec of options.tabs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "o-tabs__tab";
    button.id = `${prefix}-tab-${spec.id}`;
    button.dataset.tab = spec.id;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `${prefix}-panel-${spec.id}`);
    if (spec.icon) {
      const icon = document.createElement("span");
      icon.className = "o-ic";
      icon.style.setProperty("--o-icon", `var(--oi-${spec.icon})`);
      icon.setAttribute("aria-hidden", "true");
      button.append(icon);
    }
    const text = document.createElement("span");
    text.className = "o-tabs__text";
    text.textContent = spec.label;
    button.append(text);
    button.addEventListener("click", () => select(spec.id, false));
    list.append(button);
    buttons.set(spec.id, button);

    spec.panel.classList.add("o-tabs__panel");
    spec.panel.id = `${prefix}-panel-${spec.id}`;
    spec.panel.setAttribute("role", "tabpanel");
    spec.panel.setAttribute("aria-labelledby", button.id);
    spec.panel.tabIndex = -1;
    panels.append(spec.panel);
  }

  const select = (id: string, focus = false): void => {
    const spec = options.tabs.find((entry) => entry.id === id) ?? options.tabs[0];
    if (!spec) return;
    active = spec.id;
    for (const entry of options.tabs) {
      const on = entry.id === spec.id;
      const button = buttons.get(entry.id)!;
      button.setAttribute("aria-selected", String(on));
      button.tabIndex = on ? 0 : -1;
      entry.panel.hidden = !on;
    }
    remember(options.storageKey, spec.id);
    spec.onShow?.();
    if (focus) buttons.get(spec.id)?.focus();
  };

  list.addEventListener("keydown", (event) => {
    const order = options.tabs.map((entry) => entry.id);
    const index = order.indexOf(active);
    const next = vertical ? "ArrowDown" : "ArrowRight";
    const previous = vertical ? "ArrowUp" : "ArrowLeft";
    let target: string | null = null;
    if (event.key === next) target = order[(index + 1) % order.length];
    else if (event.key === previous) target = order[(index - 1 + order.length) % order.length];
    else if (event.key === "Home") target = order[0];
    else if (event.key === "End") target = order[order.length - 1];
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    select(target, true);
  });

  root.append(list, panels);
  const initial = options.initial ?? remembered(options.storageKey) ?? options.tabs[0]?.id ?? "";
  select(options.tabs.some((entry) => entry.id === initial) ? initial : options.tabs[0]?.id ?? "");
  return {
    root,
    list,
    select,
    current: () => active,
    tab: (id) => buttons.get(id) ?? null,
  };
}

/** A titled group of rows inside a panel. */
export function group(title: string | null, ...children: Array<Node | null | undefined>): HTMLElement {
  const section = document.createElement("section");
  section.className = "o-group-box";
  if (title) {
    const heading = document.createElement("h3");
    heading.className = "o-group-box__title";
    heading.textContent = title;
    section.append(heading);
    section.setAttribute("aria-label", title);
  }
  for (const child of children) if (child) section.append(child);
  return section;
}

/** Hide a group whose rows are all hidden (for example piano options on a single staff). */
export function syncGroupVisibility(root: HTMLElement): void {
  for (const box of Array.from(root.querySelectorAll<HTMLElement>(".o-group-box"))) {
    const rows = Array.from(box.children).filter((child) => !child.classList.contains("o-group-box__title"));
    const visible = rows.some((row) => !(row as HTMLElement).hidden && (row as HTMLElement).style.display !== "none");
    box.hidden = !visible;
  }
}

/** Mark a tab when something inside its panel needs attention (a warning became visible). */
export function watchAttention(tabs: TabSet, id: string, targets: Array<HTMLElement | null | undefined>): void {
  const elements = targets.filter((target): target is HTMLElement => !!target);
  if (!elements.length) return;
  const sync = (): void => {
    const attention = elements.some((element) => !element.hidden && element.style.display !== "none"
      && (element.textContent ?? "").trim().length > 0);
    tabs.tab(id)?.toggleAttribute("data-attention", attention);
  };
  const observer = new MutationObserver(sync);
  for (const element of elements) observer.observe(element, { attributes: true, attributeFilter: ["hidden", "style"], childList: true, characterData: true, subtree: true });
  sync();
}
