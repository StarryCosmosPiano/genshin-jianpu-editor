import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";

// A sustained, non-silent sample exercises the default Soundfont decoder offline.
function pianoFixture() {
  const rate = 8000, samples = rate * 2;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(12000 * Math.sin(i * 2 * Math.PI * 260 / rate)), 44 + 2 * i);
  return `MIDI.Soundfont.acoustic_grand_piano = {"C4":"data:audio/wav;base64,${wav.toString("base64")}",};`;
}

const server = await preview({
  preview: { host: "127.0.0.1", port: 0, open: false }, logLevel: "error",
});
let browser;
let releasePiano;
const pianoAvailable = new Promise(resolve => { releasePiano = resolve; });
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/acoustic_grand_piano-ogg.js", async route => {
    await pianoAvailable;
    await route.fulfill({
      contentType: "application/javascript", headers: { "Access-Control-Allow-Origin": "*" }, body: pianoFixture(),
    });
  });
  await page.route("**/acoustic_grand_piano-loop.json", route => route.fulfill({
    contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: "{}",
  }));
  await page.addInitScript(() => {
    // Measure the final mixed signal going to the real device, including
    // voices dispatched before Stop. The player, scheduler and samples are real.
    window.AudioContext = class extends AudioContext {
      constructor(...args) {
        super(...args);
        const meter = this.createAnalyser();
        meter.fftSize = 512;
        meter.connect(this.destination);
        Object.defineProperty(this, "destination", { value: meter });
        const frame = new Float32Array(meter.fftSize);
        window.outputPeak = () => {
          meter.getFloatTimeDomainData(frame);
          return frame.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
        };
      }
    };
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.__app?.getScoreEditorState().ready);
  const play = page.locator("#btn-play");
  const waitForSound = () => page.waitForFunction(() => window.outputPeak?.() > 0.0001, null, { timeout: 10000 });
  const peakAfterStop = (ms) => page.evaluate(async ms => {
    // Allow the last already-rendered output buffer to leave the device.
    await new Promise(resolve => setTimeout(resolve, 60));
    let peak = 0;
    const until = performance.now() + ms;
    while (performance.now() < until) {
      peak = Math.max(peak, window.outputPeak());
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return peak;
  }, ms);
  for (const source of ["sf2", "default"]) {
    await page.evaluate(async source => {
      const app = window.__app;
      await app.ensureSoundfonts();
      const entry = app.soundfontCatalog.find(entry => entry.instruments.length);
      if (!entry) throw new Error("Missing bundled SF2");
      app.setPlaybackSoundSettings(source, entry.id, {});
      app.loadText(".Title\nKeyAndMeters = {1=C,4/4}\nTempo = {120}\n.Voice\n0 [13]- 2 | 1 4 5 6 |]", "停止播放.jpwabc");
    }, source);
    if (source === "default") {
      const requested = page.waitForRequest("**/acoustic_grand_piano-ogg.js");
      await play.click();
      await requested;
      await play.click();
      releasePiano();
      await page.evaluate(() => window.__app._player.bank.ready);
      assert.equal(await play.getAttribute("aria-pressed"), "false");
      assert.ok(await peakAfterStop(850) < 0.00001, "cancelled loading must stay silent after the samples arrive");
    }
    await play.click();
    await waitForSound();
    await play.click();
    assert.equal(await play.getAttribute("aria-pressed"), "false");
    // The first note is held for 1 s. The second and third start 1 and 1.5 s later.
    const stoppedPeak = await peakAfterStop(1650);
    assert.ok(stoppedPeak < 0.00001, `${source}: audio after Stop (peak ${stoppedPeak})`);

    await play.click();
    await waitForSound();
    await play.evaluate(button => { button.click(); button.click(); });
    // The new play starts with a half-second rest. No old voice may fill it.
    const replayPeak = await peakAfterStop(200);
    assert.ok(replayPeak < 0.00001, `${source}: previous play leaked into replay (peak ${replayPeak})`);
    await waitForSound();
    await play.click();
    console.log(`${source}: stop peak ${stoppedPeak}, replay rest peak ${replayPeak}, new notes audible`);
  }
  assert.deepEqual(errors, []);
} finally {
  releasePiano();
  await browser?.close();
  await server.close();
}
