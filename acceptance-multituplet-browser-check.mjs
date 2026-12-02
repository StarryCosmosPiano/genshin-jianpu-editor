import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createServer } from "vite";
import { launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

// Current-source integration acceptance. Only an explicit executable override
// changes the browser; the score model, renderer, command path and history are real.
const output = resolve(process.env.TUPLET_BROWSER_OUTPUT ?? "artifacts/acceptance-multituplet-browser");
await mkdir(output, { recursive: true });
const server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false }, clearScreen: false });
await server.listen();
const browser = await launchSaveCheckBrowser();
const errors = [];
const results = [];
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
page.on("pageerror", error => errors.push(error.message));
const ready = () => page.waitForFunction(() => window.__app?.getScoreEditorState().ready);
const command = async cmd => {
  const result = await page.evaluate(value => window.__app.executeScoreCommand(value), cmd);
  await ready(); return result;
};
const fingerprint = () => page.evaluate(async () => {
  const { buildTimeline } = await import("/src/score/timeline.ts");
  const score = window.__app.painter.score;
  const timeline = buildTimeline(score, { writtenOrder: true });
  return {
    duration: timeline.duration,
    notes: timeline.notes.map(note => [note.part, note.pitch, Math.round(note.t0 * 1e8), Math.round(note.t1 * 1e8)]).sort(),
  };
});
const select = async (offset, pitch) => {
  const ref = await page.evaluate(({ offset, pitch }) => window.__app.getStaffPreviewSnapshot().registry.targets
    .find(item => !item.grace && !item.note.rest && item.partIndex === 0
      && item.note.chord.position.toString() === offset && item.note.pitch === pitch)?.ref, { offset, pitch });
  assert.ok(ref, `visible note at ${offset}/${pitch}`);
  return command({ type: "select-notes", refs: [ref] });
};
try {
  await page.addInitScript(() => localStorage.setItem("jpeditor:workspace-mode:v1", "desktop"));
  await page.goto(server.resolvedUrls.local[0], { waitUntil: "networkidle" });
  await ready();
  for (const count of [3, 5, 6, 7, 9]) {
    const source = `.Title\nTitle = {${count}连音命令验收}\nInstrument={钢琴}\nKeyAndMeters={1=C,4/4}\n.Voice.RH\n1 2 3 4 |]\n.Voice.LH\n1,--- |]\n`;
    await command({ type: "set-mode", mode: "view" });
    await page.evaluate(text => window.__app.loadText(text, null), source);
    await ready();
    const before = await fingerprint();
    await command({ type: "set-auto-advance", enabled: false });
    await command({ type: "start-input", at: "start" });
    await command({ type: "set-duration", division: 4 });
    assert.equal(await command({ type: "add-mark", kind: "triplet", count }), true, `${count}: public create command`);
    const actual = await page.evaluate(() => {
      const app = window.__app;
      const groups = new Set();
      for (const entry of app.painter.score.parts[0].measures[0].entries)
        for (const note of entry.notes ?? []) if (note.tuplet) groups.add(note.tuplet);
      return {
        text: app.getText(),
        tuplets: [...groups].map(t => ({ numerator: t.ratioNumerator, denominator: t.ratioDenominator,
          members: t.memberChords().map(chord => ({ at: chord.position.toFloat(), duration: chord.duration.toFloat() })) })),
        labels: [...document.querySelectorAll("#score-pane .tuplet-number")].map(el => el.textContent),
        brackets: document.querySelectorAll("#score-pane .tuplet-bracket").length,
      };
    });
    assert.equal(actual.tuplets.length, 1, `${count}: exactly one semantic group`);
    assert.equal(actual.tuplets[0].numerator, count);
    assert.equal(actual.tuplets[0].denominator, count === 3 ? 2 : count === 9 ? 8 : 4);
    assert.equal(actual.tuplets[0].members.length, count, `${count}: visible editable cells`);
    actual.tuplets[0].members.forEach((member, index) => {
      assert.ok(Math.abs(member.at - index / count) < 1e-10);
      assert.ok(Math.abs(member.duration - 1 / count) < 1e-10);
    });
    const tuplet0 = await page.evaluate(async () => (await import("/src/smufl/smufl.ts")).GlyphCodes.tuplet0.charCodeAt(0));
    assert.ok(actual.labels.includes(String.fromCharCode(tuplet0 + count)), `${count}: actual rendered numeral`);
    assert.ok(actual.brackets > 0, `${count}: rendered bracket`);
    const created = await fingerprint();
    assert.equal(created.duration, 4, `${count}: no clock expansion`);
    assert.deepEqual(created.notes.filter(note => note[0] === 1), before.notes.filter(note => note[0] === 1), `${count}: other hand remains intact`);
    await command({ type: "undo" });
    assert.deepEqual(await fingerprint(), before, `${count}: undo restores previous music`);
    await command({ type: "redo" });
    assert.deepEqual(await fingerprint(), created, `${count}: redo restores new group`);
    await page.evaluate(text => window.__app.loadText(text, null), actual.text);
    await ready();
    assert.deepEqual(await fingerprint(), created, `${count}: saved native text opens identically`);
    await page.screenshot({ path: join(output, `${count}-tuplet.png`), fullPage: true });
    results.push({ count, ratio: [actual.tuplets[0].numerator, actual.tuplets[0].denominator],
      memberCount: actual.tuplets[0].members.length, createdByPublicCommand: true,
      actualSvgNumeral: true, undo: true, redo: true, reopened: true });
  }
  const boundaryResults = [];
  for (const count of [3, 5, 6, 7, 9]) {
    const suffix = count === 3 ? "_" : count === 9 ? "___" : "__";
    // One rest cell at entry; the subsequent D/E/F/G attacks belong to the
    // same hand and must survive while the outside C is held across them.
    const members = Array.from({ length: count }, (_, index) => `${index === 0 ? 0 : index % 7 + 1}${suffix}`).join(" ");
    const source = `.Title\nTitle={${count}连音双向延音界面验收}\nKeyAndMeters={1=C,4/4}\n.Voice.RH\n1 {(${count}}${members}) 0 6 |]\n.Voice.LH\n1,--- |]\n`;
    await command({ type: "set-mode", mode: "view" });
    await page.evaluate(text => window.__app.loadText(text, null), source);
    await ready();
    const initial = await fingerprint();
    await command({ type: "start-input", at: "start" });
    await command({ type: "set-duration", division: 4, target: "pending" });
    await select("0", 60);
    await command({ type: "resize-note", delta: 1 });
    const entered = structuredClone(initial);
    entered.notes.find(note => note[0] === 0 && note[1] === 60 && note[2] === 0)[3] = Math.round((1 + 1 / count) * 1e8);
    assert.deepEqual(await fingerprint(), entered, `${count}: ordinary C enters the first tuplet cell`);
    await command({ type: "resize-note", delta: 1 });
    const held = structuredClone(initial);
    held.notes.find(note => note[0] === 0 && note[1] === 60 && note[2] === 0)[3] = Math.round((1 + 2 / count) * 1e8);
    assert.deepEqual(await fingerprint(), held, `${count}: ordinary C sustains while a different tuplet pitch attacks`);
    const heldText = await page.evaluate(() => window.__app.getText());
    await page.evaluate(text => window.__app.loadText(text, null), heldText);
    await ready();
    assert.deepEqual(await fingerprint(), held, `${count}: entering tie reopens exactly`);
    const lastOffset = `${2 * count - 1}/${count}`;
    const lastPitch = 60 + [0, 2, 4, 5, 7, 9, 11][(count - 1) % 7];
    await command({ type: "start-input", at: "start" });
    await command({ type: "set-duration", division: 4, target: "pending" });
    await select(lastOffset, lastPitch);
    await command({ type: "resize-note", delta: 1 });
    const exited = structuredClone(held);
    exited.notes.find(note => note[0] === 0 && note[1] === lastPitch
      && note[2] === Math.round((2 - 1 / count) * 1e8))[3] = 3e8;
    assert.deepEqual(await fingerprint(), exited, `${count}: tuplet tail extends to ordinary beat 3`);
    await command({ type: "undo" });
    assert.deepEqual(await fingerprint(), held, `${count}: undo outside tail`);
    await command({ type: "redo" });
    assert.deepEqual(await fingerprint(), exited, `${count}: redo outside tail`);
    const tailText = await page.evaluate(() => window.__app.getText());
    await page.evaluate(text => window.__app.loadText(text, null), tailText);
    await ready();
    assert.deepEqual(await fingerprint(), exited, `${count}: both boundaries reopen exactly`);
    await page.screenshot({ path: join(output, `${count}-boundary-ties.png`), fullPage: true });
    boundaryResults.push({ count, entering: true, overlappingAttackPreserved: true, leaving: true, undo: true, redo: true, reopened: true });
  }
  assert.deepEqual(errors, [], "unexpected browser runtime errors");
  await writeFile(join(output, "results.json"), JSON.stringify({ passed: true, browser: browser.version(), results, boundaryResults, errors }, null, 2));
  console.log(`Multituplet browser acceptance: ${results.length}/5 public-command/SVG/history/reopen cases; ${boundaryResults.length}/5 two-way boundary edits passed.`);
} catch (error) {
  await writeFile(join(output, "results.json"), JSON.stringify({ passed: false, browser: browser.version(), results, errors, failure: String(error.stack ?? error) }, null, 2));
  throw error;
} finally {
  await browser.close();
  await server.close();
}
