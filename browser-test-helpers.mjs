/** Import regressions intentionally replace their prior fixture. Exercise the
 * real discard button instead of bypassing the document-protection service. */
export async function acceptFixtureImport(page, button) {
  const dirty = await page.evaluate(() => window.__app.hasUnsavedChanges());
  await button.click();
  if (dirty) await page.getByRole("button", { name: "不保存", exact: true }).click();
}

/** Input clicks audition notes. Supply only the default piano bank locally so
 * the real sampler can decode and schedule a note during offline UI checks. */
export async function installOfflinePianoSample(page) {
  const url = "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/acoustic_grand_piano-ogg.js";
  const wav = "UklGRkQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
  const body = `MIDI.Soundfont.acoustic_grand_piano = {"C4":"data:audio/wav;base64,${wav}",};`;
  await page.addInitScript(({ url, body }) => {
    const fetchResource = window.fetch.bind(window);
    window.fetch = (input, init) => (input instanceof Request ? input.url : String(input)) === url
      ? Promise.resolve(new Response(body, { headers: { "content-type": "application/javascript" } }))
      : fetchResource(input, init);
  }, { url, body });
}
