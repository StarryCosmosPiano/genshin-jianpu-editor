import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:17863";
const windsong = process.argv.includes("--windsong");
const fixture = (await readFile(new URL("../../examples/piano-demo.jpwabc", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const title = "离线钢琴练习";
const edited = fixture.replace("钢琴双手简谱示例", title);

for (const channel of ["chrome", "msedge"]) {
  const browser = await chromium.launch({ channel, headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
    const external = [], errors = [], soundfontRequests = [];
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith(".sf2")) soundfontRequests.push(url.pathname);
      if (url.origin === origin || ["blob:", "data:"].includes(url.protocol)) return route.continue();
      external.push(url.href);
      return route.abort();
    });
    const page = await context.newPage();
    if (windsong) await page.addInitScript(() => {
      localStorage.setItem("jpeditor-render-settings", JSON.stringify({ playbackSoundSource: "default" }));
    });
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") console.error(message.text()); });
    await page.addInitScript(usePicker => {
      // Replace the native chooser with a real browser filesystem handle. The
      // second browser exercises the actual user-confirmed download fallback.
      window.showSaveFilePicker = usePicker ? async ({ suggestedName }) => {
        if (!navigator.userActivation.isActive) throw new Error("Save lost the user gesture");
        const directory = await navigator.storage.getDirectory();
        return directory.getFileHandle(suggestedName, { create: true });
      } : undefined;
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
    }, channel === "chrome");

    const response = await page.goto(origin);
    assert.equal(response.status(), 200);
    await page.waitForFunction(() => window.__app?.getScoreEditorState().ready);
    assert.ok(await page.evaluate(() => crossOriginIsolated && !window.__omr));
    assert.equal(await page.locator("#btn-recognize").isVisible(), false);
    await page.evaluate(text => {
      const drop = new DataTransfer();
      drop.items.add(new File([text], "双手.jpwabc", { type: "text/plain" }));
      document.documentElement.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: drop }));
    }, fixture);
    await page.waitForFunction(text => window.__app.getText() === text, fixture);
    await page.evaluate(newTitle => {
      const app = window.__app;
      const old = "钢琴双手简谱示例";
      const from = app.getText().indexOf(old);
      app.view.dispatch({ changes: { from, to: from + old.length, insert: newTitle } });
    }, title);
    await page.waitForFunction(name => window.__app.painter.score.title === name && window.__app.hasUnsavedChanges(), title);
    for (const [name, type] of [["图片.png", "image/png"], ["扫描件.pdf", "application/pdf"]]) {
      await page.evaluate(([name, type]) => {
        const drop = new DataTransfer();
        drop.items.add(new File(["unused"], name, { type }));
        document.documentElement.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: drop }));
      }, [name, type]);
      assert.match(await page.locator("#status").textContent(), /图片和 PDF 识谱请使用完整版/);
      assert.equal(await page.evaluate(() => window.__app.getText()), edited);
    }

    async function save(name, click) {
      await click();
      if (channel === "msedge") {
        const pending = page.waitForEvent("download");
        await page.getByRole("button", { name: "下载副本" }).click();
        const download = await pending;
        assert.equal(download.suggestedFilename(), name);
        return readFile(await download.path());
      }
      const encoded = await page.evaluate(async fileName => {
        const dir = await navigator.storage.getDirectory();
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          let file;
          try { file = await (await dir.getFileHandle(fileName)).getFile(); }
          catch (error) { if (error.name !== "NotFoundError") throw error; }
          if (file?.size) {
            const reader = new FileReader();
            return new Promise((resolve, reject) => {
              reader.onload = () => resolve(reader.result.split(",")[1]);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(file);
            });
          }
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw new Error("File was not written: " + fileName);
      }, name);
      return Buffer.from(encoded, "base64");
    }
    const score = await save(title + ".jpwabc", () => page.locator("#btn-save").click());
    assert.equal(score.readUInt16LE(0), 0xfeff);
    assert.equal(score.subarray(2).toString("utf16le"), edited);
    assert.equal(await page.evaluate(() => window.__app.hasUnsavedChanges()), channel === "msedge");

    const play = page.locator("#btn-play");
    if (windsong) {
      assert.deepEqual(soundfontRequests, [], "opening and editing a score should not load the sound bank");
      let resume;
      const gate = new Promise(resolve => { resume = resolve; });
      const fontUrl = "**/soundfonts/Windsong-Lyre.sf2";
      await page.route(fontUrl, async route => { await gate; await route.fallback(); });
      try {
        const request = page.waitForRequest(fontUrl);
        await play.click();
        await request;
        await play.click();
      } finally { resume(); }
      await page.waitForFunction(() => window.__app.soundfontsLoaded);
      assert.equal(await play.getAttribute("aria-pressed"), "false");
      assert.ok(await page.evaluate(() => window.outputPeak() < 0.00001), "cancelled first play stayed silent");
      await page.unroute(fontUrl);
    }
    await play.click();
    await page.waitForFunction(() => window.outputPeak?.() > 0.0001, null, { timeout: 12000 }).catch(async reason => {
      console.error("Playback", await page.locator("#status").textContent(), "external requests", external, errors);
      throw reason;
    });
    if (windsong) {
      const instrumentNames = await page.evaluate(() => {
        const app = window.__app;
        const bank = app._player.bank;
        const entry = app.soundfontCatalog.find(item => item.id === app.selectedSoundfontId);
        if (!entry || bank.bytes !== entry.bytes || app.playbackSoundSource !== "sf2") throw new Error("Expected the SF2 playback bank");
        return bank.byPart[0].instrumentNames;
      });
      assert.deepEqual(instrumentNames, ["Windsong Lyre"], "the playing sampler must use the bundled lyre preset");
    }
    await play.click();
    assert.equal(await play.getAttribute("aria-pressed"), "false");
    const tail = await page.evaluate(async () => {
      await new Promise(resolve => setTimeout(resolve, 90));
      let peak = 0;
      for (let i = 0; i < 50; i++) {
        peak = Math.max(peak, window.outputPeak());
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      return peak;
    });
    assert.ok(tail < 0.00001, `Audio after pause: ${tail}`);
    if (windsong) {
      await page.evaluate(() => window.__app.auditionNotes([{ pitch: 64, part: 0, durationSeconds: 0.3 }]));
      await page.waitForFunction(() => window.outputPeak() > 0.0001);
      await page.evaluate(() => window.__app.stopPlayback());
      assert.deepEqual(soundfontRequests, ["/soundfonts/Windsong-Lyre.sf2"]);
    }
    await page.locator("#score-view-switch [data-view=staff]").click();
    await page.waitForFunction(() => window.__app.getActiveScoreSurface() === "staff"
      && document.querySelector('#staff-pane[aria-busy="false"] [data-staff-glyph]'));
    await page.locator("#btn-export").click();
    await page.getByRole("button", { name: "PDF（全部页面）" }).click();
    const pdf = await save(title + ".pdf", () => page.locator(".watermark-dialog footer button.primary").click());
    assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
    assert.match(pdf.toString("latin1"), /\/MediaBox\s*\[0 0 [\d.]+ [\d.]+\]/);
    if (windsong) {
      const exportFile = (name, extension) => save(title + extension, async () => {
        await page.locator("#btn-export").click();
        await page.getByRole("button", { name, exact: true }).click();
      });
      const midi = await exportFile("MIDI", ".mid");
      const xml = await exportFile("MusicXML", ".musicxml");
      assert.equal(midi.subarray(0, 4).toString(), "MThd");
      assert.match(xml.toString("utf8"), /<score-partwise\b/);
      const abc = Buffer.from("X:1\nT:Lyre\nM:4/4\nL:1/4\nK:C\nC D E F |]\n");
      for (const [name, bytes] of [["reopen.mid", midi], ["reopen.musicxml", xml], ["lyre.abc", abc]]) {
        const imported = await context.newPage();
        try {
          await imported.goto(origin);
          await imported.waitForFunction(() => window.__app?.getScoreEditorState().ready);
          await imported.evaluate(([file, data]) => {
            window.__app.importBytes(Uint8Array.from(data), file, { skipMusicXmlDialog: true })
              .then(ok => { window.importSucceeded = ok; }, () => { window.importSucceeded = false; });
          }, [name, Array.from(bytes)]);
          if (name.endsWith(".mid")) await imported.getByRole("button", { name: "导入并转为简谱" }).click();
          await imported.waitForFunction(() => window.importSucceeded !== undefined, null, { timeout: 15000 });
          assert.ok(await imported.evaluate(() => window.importSucceeded && window.__app._sourceNotes.length > 0), name);
        } finally { await imported.close(); }
      }
    }
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log(`${channel}: offline edit/save, staff PDF, ${windsong ? "Windsong Lyre SF2 playback and audition" : "synthesized keyboard"}, pause (peak ${tail}), OCR exclusion passed`);
  } finally { await browser.close(); }
}
