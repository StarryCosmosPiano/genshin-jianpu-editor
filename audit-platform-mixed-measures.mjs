import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startServer } from "./delivery/portable-server.mjs";
import { launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

function musicXml(lengths, explicitBreak) {
  function part(count, index) {
    const measures = Array.from({ length: count }, (_, i) => {
      const setup = i === 0 ? "<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>" : "";
      const print = explicitBreak && i === 1 ? '<print new-system="yes"/>' : "";
      const step = ["C", "E", "G"][i];
      return `<measure number="${i + 1}">${print}${setup}<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration><type>whole</type><lyric><text>p${index}m${i + 1}</text></lyric></note></measure>`;
    });
    return `<part id="P${index}">${measures.join("")}</part>`;
  }
  return `<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Solo</part-name></score-part><score-part id="P2"><part-name>Bass</part-name></score-part></part-list>${part(lengths[0], 1)}${part(lengths[1], 2)}</score-partwise>`;
}

const server = await startServer({ root: resolve(process.argv[2] ?? "dist"), port: 0 });
let browser;
try {
  browser = await launchSaveCheckBrowser();
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.goto(server.url);
  await page.waitForFunction(() => Boolean(window.__mixedPainter));
  const failures = [];
  for (const [lengths, forceBreak] of [[[2, 2], false], [[1, 3], false], [[1, 3], true], [[3, 1], true]]) {
    const result = await page.evaluate(async xml => {
      try {
        const painter = window.__mixedPainter;
        await painter.load(xml);
        const rows = painter.score.parts.map(part => part.measures.map(m => m.chords.length));
        const pages = Array.from({ length: painter.pageCount }, (_, i) => painter.renderPage(i).textContent).join(" ");
        return { measures: painter.score.measures.length, systems: painter.score.systems.length, rows, pages };
      } catch (error) { return { error: error.message }; }
    }, musicXml(lengths, forceBreak));
    const label = `parts ${lengths.join("/")} forcedBreak=${forceBreak}`;
    console.log(label, JSON.stringify(result));
    try {
      assert.ifError(result.error);
      assert.equal(result.measures, Math.max(...lengths));
      if (forceBreak) assert.ok(result.systems >= 2);
      lengths.forEach((count, partIndex) => {
        assert.equal(result.rows[partIndex].filter(Boolean).length, count);
        for (let m = 0; m < count; m++) assert.ok(result.pages.includes(`p${partIndex + 1}m${m + 1}`), label);
      });
    } catch (error) { failures.push(`${label}: ${error.message}`); }
  }
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await new Promise(resolve => server.server.close(resolve));
}
