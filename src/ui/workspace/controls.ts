/** Click a workspace control if it exists, is visible and enabled. */
export function press(id: string): boolean {
  const element = document.getElementById(id);
  if (!(element instanceof HTMLElement) || !isAvailable(id)) return false;
  element.click();
  return true;
}

export function isAvailable(id: string): boolean {
  const element = document.getElementById(id);
  if (!element) return false;
  if (element.hidden || element.closest("[hidden]")?.id === id) return false;
  return !(element as HTMLButtonElement).disabled;
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? "⌘" : "Ctrl";
