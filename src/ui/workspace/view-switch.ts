/**
 * Segmented 简谱 / 五线谱 / 对照 control. The original <select id="staff-view-select">
 * stays in the DOM as the source of truth (the staff controller writes its value,
 * disables options and explains why in #staff-view-reason); this control mirrors it
 * and asks for changes through the controller's own "workspace:score-view" event.
 */
export function setupViewSwitch(): void {
  const group = document.getElementById("score-view-switch");
  const select = document.getElementById("staff-view-select") as HTMLSelectElement | null;
  const surfaces = document.getElementById("score-surfaces");
  const reason = document.getElementById("staff-view-reason");
  if (!group || !select || !surfaces) return;
  const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>("button[data-view]"));

  const current = (): string => surfaces.dataset.staffView || select.value || "jianpu";
  const sync = (): void => {
    const view = current();
    const why = reason?.textContent?.trim() || select.title || "";
    for (const button of buttons) {
      const option = select.querySelector<HTMLOptionElement>(`option[value="${button.dataset.view}"]`);
      const checked = button.dataset.view === view;
      button.setAttribute("aria-checked", String(checked));
      button.tabIndex = checked ? 0 : -1;
      button.disabled = !!option?.disabled;
      button.title = button.disabled ? (select.title || why) : why;
    }
  };
  const choose = (view: string | undefined): void => {
    if (!view) return;
    document.dispatchEvent(new CustomEvent("workspace:score-view", { detail: view }));
    requestAnimationFrame(sync);
  };

  group.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-view]");
    if (button && !button.disabled) choose(button.dataset.view);
  });
  group.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const enabled = buttons.filter((button) => !button.disabled);
    const index = enabled.findIndex((button) => button.dataset.view === current());
    const next = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1
      : (index + (event.key === "ArrowRight" ? 1 : -1) + enabled.length) % enabled.length;
    enabled[next]?.focus();
    choose(enabled[next]?.dataset.view);
  });

  new MutationObserver(sync).observe(surfaces, { attributes: true, attributeFilter: ["data-staff-view"] });
  new MutationObserver(sync).observe(select, { attributes: true, subtree: true, attributeFilter: ["disabled", "title"] });
  if (reason) new MutationObserver(sync).observe(reason, { childList: true, characterData: true, subtree: true });
  select.addEventListener("change", sync);
  document.addEventListener("editor:workspace-change", sync);
  sync();
}
