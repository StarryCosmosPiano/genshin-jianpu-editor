import { getResolvedTheme, setThemePreference } from "../theme";
import type { App } from "../../editor/app";
import { setupContextMenuEnhancements } from "./context-menu";
import { setupDialogEnhancements } from "./dialog-enhance";
import { setupInspectorEnhancements } from "./inspector-enhance";
import { setupPalette } from "./palette";
import { setupStatusPulse } from "./status";
import { setupViewSwitch } from "./view-switch";

const THEME_COLORS = { light: "#FFFBFF", dark: "#18171D" } as const;

function setupThemeToggle(): void {
  const toggle = document.getElementById("btn-theme-toggle");
  const sync = (): void => {
    const theme = getResolvedTheme();
    const next = theme === "dark" ? "浅色" : "深色";
    toggle?.setAttribute("aria-label", `切换到${next}外观`);
    toggle?.setAttribute("title", `切换到${next}外观`);
    // The original theme module writes its own meta colour first; follow with the surface colour.
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
  };
  toggle?.addEventListener("click", () => setThemePreference(getResolvedTheme() === "dark" ? "light" : "dark"));
  document.addEventListener("themechange", sync);
  sync();
}

/** Keep the window title in step with the open document. */
function setupDocumentTitle(app: App): void {
  const base = "原琴助手编辑器";
  const sync = (): void => {
    const title = `${app.documentName} - ${base}`;
    if (document.title !== title) document.title = title;
  };
  document.addEventListener("editor:workspace-change", sync);
  sync();
}

export function setupWorkspaceControls(app: App): void {
  setupThemeToggle();
  setupViewSwitch();
  setupStatusPulse();
  setupDialogEnhancements();
  setupInspectorEnhancements(app);
  setupContextMenuEnhancements();
  setupDocumentTitle(app);
  setupPalette(app);
}
