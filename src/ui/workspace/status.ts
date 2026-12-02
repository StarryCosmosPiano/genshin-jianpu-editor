/** Gives each new status-bar message a brief gold pulse, and a red dot when it reports a failure. */
export function setupStatusPulse(): void {
  const bar = document.getElementById("statusbar");
  const status = document.getElementById("status");
  if (!bar || !status) return;
  let timer = 0;
  let last = status.textContent ?? "";
  const failure = /失败|错误|无法|不支持|异常|出错/;
  new MutationObserver(() => {
    const text = status.textContent?.trim() ?? "";
    if (text === last) return;
    last = text;
    bar.classList.toggle("o-status--error", failure.test(text));
    if (!text) return;
    bar.classList.remove("o-status--fresh");
    // Restart the animation for back-to-back messages.
    void bar.offsetWidth;
    bar.classList.add("o-status--fresh");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => bar.classList.remove("o-status--fresh"), 1600);
  }).observe(status, { childList: true, characterData: true, subtree: true });
}
