import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { acceptFixtureImport, installOfflinePianoSample } from "./browser-test-helpers.mjs";
import { installSavePickerTestBridge, launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.TUPLET_EDITOR_ROOT ?? here);
const output = resolve(process.env.TUPLET_UI_OUTPUT ?? join(here, "artifacts/tuplet-text-ui"));
const report = [];
const errors = [];
const counterexamples = [];
const server = await createServer({ root, server: { host: "127.0.0.1", port: 0, hmr: false }, clearScreen: false });
await mkdir(output, { recursive: true });
await server.listen();
const browser = await launchSaveCheckBrowser();

const tick = value => Math.round(value * 1e8);
function rational(numerator, denominator) {
  let a = numerator, b = denominator;
  while (b) [a, b] = [b, a % b];
  return denominator === a ? String(numerator / a) : `${numerator / a}/${denominator / a}`;
}
const ready = page => page.waitForFunction(() => window.__app?.getScoreEditorState().ready);
const command = (page, value) => page.evaluate(cmd => window.__app.executeScoreCommand(cmd), value);
const fixture = kind => readFile(join(here, "fixtures", "tuplet-text-round2", kind === "number" ? "数字谱.txt" : "键盘谱.txt"));

async function openBytes(page, bytes, name, format) {
  // Await the real file chooser confirmation and its import promise. A title
  // check alone would already be true when reopening the same saved document.
  await page.evaluate(({ bytes, name }) => {
    window.__fixtureImport = window.__app.importBytes(Uint8Array.from(bytes), name);
  }, { bytes: [...bytes], name });
  const confirm = page.locator(".slash-import-box .modal-footer").getByRole("button", { name: /^导入为/ });
  await acceptFixtureImport(page, confirm);
  await page.evaluate(() => window.__fixtureImport);
  await ready(page);
  assert.equal(await page.evaluate(() => window.__app.documentFormat), format);
}

async function snapshot(page, bar) {
  return page.evaluate(async bar => {
    const app = window.__app, score = app.painter.score;
    const { buildTimeline } = await import("/src/score/timeline.ts");
    const timeline = buildTimeline(score, { writtenOrder: true });
    const lower = score.parts[1].measures[bar];
    const allGroups = new Set(lower.entries.flatMap(e => (e.notes ?? []).flatMap(n => n.tuplet ? [n.tuplet] : [])));
    const number = (n, grace = false) => ({
      rest: n.rest, pitch: n.pitch, number: n.number, octave: n.jpOctave, alter: n.jpAlter,
      ...(grace ? {} : { prev: n.tiePrev?.absoluteTick.toString() ?? null, next: n.tieNext?.absoluteTick.toString() ?? null,
        tuplet: n.tuplet ? [n.tuplet.ratioNumerator, n.tuplet.ratioDenominator] : null }),
    });
    const spell = m => m.entries.filter(e => e.notes).map(c => ({
      at: c.position.toString(), duration: c.duration.toString(), rest: c.rest,
      beats: c.beats, beams: c.beams, dot: c.dot, notes: c.notes.map(n => number(n)), grace: c.graceNotes.map(n => number(n, true)),
    }));
    const t = value => Math.round(value * 1e8);
    const events = timeline.notes.map(n => ({ part: n.part, bar: n.sourceNote.chord.measure.index, pitch: n.pitch,
      start: t(n.t0), end: t(n.t1) })).sort((a,b) => a.part-b.part || a.start-b.start || a.pitch-b.pitch || a.end-b.end);
    const groups = [...allGroups].map(g => ({ count: g.ratioNumerator, normal: g.ratioDenominator,
      start: g.actualStart.toString(), end: g.actualEnd.toString(), scope: g.scope,
      members: g.memberChords().map(chord => ({ at: chord.position.toString(), duration: chord.duration.toString(),
        tones: chord.notes.filter(n => !n.rest).map(n => Number(n.number)),
        glyphs: chord.notes.filter(n => app.painter.noteGroupEls(chord, n).length).length })) }));
    const text = app.getText();
    const slash = await import("/src/slashscore/index.ts");
    const body = slash.stripSlashScoreOptions(text);
    const readable = slash.parseSlashScore(body, slash.defaultSlashScoreOptions(app.documentFormat,slash.analyzeSlashScore(body)));
    const readableBar = readable.score.parts[0].measures[bar];
    const rows = text.split(/\r?\n/).map((content, index) => ({ content, line: index + 1 })).filter(row => /\/\s*$/.test(row.content));
    const { GlyphCodes } = await import("/src/smufl/smufl.ts");
    return {
      text, row: rows[bar], bar, start: lower.position.toFloat(),
      bodyErrors: readable.summary.diagnostics.filter(d=>d.severity==="error").map(d=>d.message),
      readableClock: {at:readableBar.position.toString(),duration:readableBar.duration.toString(),next:readable.score.parts[0].measures[bar+1]?.position.toString()},
      clock: t(timeline.duration), bars: score.parts.map(part => part.measures.map(m => [m.position.toString(), m.duration.toString()])),
      upper: score.parts[0].measures.map(spell), lower: spell(lower),
      otherLower: score.parts[1].measures.filter(m => m.index !== bar).map(spell), events, groups,
      brackets: document.querySelectorAll("#score-pane .tuplet-bracket").length,
      labels: Array.from(document.querySelectorAll("#score-pane .tuplet-number"), el => el.textContent.charCodeAt(0)-GlyphCodes.tuplet0.charCodeAt(0)),
      diagnostics: (app._slashTimingDiagnostics ?? []).filter(d => d.severity === "error").map(d => ({ message: d.message, locations: d.beatLocations })),
      highlighted: document.querySelectorAll("#score-pane .slash-measure-diagnostics rect").length,
      cursor: app.getScoreEditorState().cursor, status: document.getElementById("status").textContent,
    };
  }, bar);
}

async function glyph(page, bar, member = null) {
  const at = await page.evaluate(({bar, member}) => {
    const app = window.__app;
    const m = app.painter.score.parts[1].measures[bar];
    const chord = member === null ? m.entries.find(c => c.notes?.length && c.position.equals(0))
      : m.entries.flatMap(c => c.notes ?? []).find(n => n.tuplet)?.tuplet.memberChords()[member];
    const note = chord?.notes[0];
    const el = note ? app.painter.noteGroupEls(chord, note)[0]?.element : null;
    if (!el) return null;
    const id = `r2-${bar}-${member}`;
    el.setAttribute("data-ui-tuplet-target", id);
    return { id, offset: chord.position.toString() };
  }, {bar, member});
  assert.ok(at, `rendered bar ${bar + 1}, cell ${member === null ? "initial" : member + 1}`);
  return { locator: page.locator(`[data-ui-tuplet-target="${at.id}"]`).first(), offset: at.offset };
}

async function evidence(page, dir, stage, state) {
  await writeFile(join(dir, stage + ".txt"), state.text);
  // Real SVG and CodeMirror DOM. Restrict the crops to the affected bar/line.
  const barBox = await page.evaluate(bar => {
    const pane = document.querySelector("#score-pane");
    const first = pane.querySelector(`.measure-${bar}`);
    if (!first) return null;
    first.scrollIntoView({block:"center", inline:"nearest"});
    const parent = first.closest(".rhythmic-system, .piano-system, .ensemble-system") ?? pane;
    const boxes = [...parent.querySelectorAll(`.measure-${bar}`)].map(el => el.getBoundingClientRect())
      .filter(r => r.width || r.height);
    const frame = pane.getBoundingClientRect();
    const x = Math.max(frame.left, 0, Math.min(...boxes.map(r => r.left)) - 20);
    const y = Math.max(frame.top, 0, Math.min(...boxes.map(r => r.top)) - 35);
    return { x, y, width: Math.min(frame.right, innerWidth, Math.max(...boxes.map(r => r.right)) + 22)-x,
      height: Math.min(frame.bottom, innerHeight, Math.max(...boxes.map(r => r.bottom)) + 28)-y };
  }, state.bar);
  assert.ok(barBox?.width > 10 && barBox.height > 10, "rendered score crop");
  await page.screenshot({path: join(dir, stage + "-score.png"), clip: barBox});
  const codeBox = await page.evaluate(async line => {
    const app = window.__app, view = app.view;
    if (app.codePaneCollapsed) app.toggleCodePane();
    const from = view.state.doc.line(line).from;
    view.scrollDOM.scrollTop = Math.max(0, view.lineBlockAt(from).top - view.scrollDOM.clientHeight / 3);
    await new Promise(requestAnimationFrame);
    const node = view.domAtPos(from).node;
    const lineEl = (node instanceof Element ? node : node.parentElement)?.closest(".cm-line");
    if (!lineEl) return null;
    const row = lineEl.getBoundingClientRect(), panel = document.getElementById("code-workspace").getBoundingClientRect();
    const x = Math.max(0, panel.left), y = Math.max(0, panel.top, row.top - 10);
    return {x,y,width: Math.min(panel.right, innerWidth)-x,height: Math.min(innerHeight, panel.bottom, row.bottom+10)-y};
  }, state.row.line);
  assert.ok(codeBox?.width > 10 && codeBox.height > 10, "rendered code crop");
  await page.screenshot({path: join(dir, stage + "-code.png"), clip:codeBox});
}

function compare(stage, state, before, count, filled) {
  const checks = [];
  function check(name, test) {
    try { test(); }
    catch (error) { checks.push({ assertion: name, reason: String(error.message).slice(0, 550) }); }
  }
  const upper = s => s.events.filter(n => n.part === 0);
  const outside = s => s.events.filter(n => n.part === 1 && n.bar !== s.bar);
  const group = state.groups[0];
  check("upper 17 attacks in edited bar", () => assert.equal(upper(state).filter(n => n.bar === state.bar).length, 17));
  check("upper attacks/releases/repetitions, all bars", () => assert.deepEqual(upper(state), upper(before)));
  check("upper rests, notation, grace, ties, all bars", () => assert.deepEqual(state.upper, before.upper));
  check("lower ordinary events outside group", () => assert.deepEqual(outside(state), outside(before)));
  check("lower written notation outside group", () => assert.deepEqual(state.otherLower, before.otherLower));
  check("bar boundaries and play clock", () => { assert.deepEqual(state.bars, before.bars); assert.equal(state.clock, before.clock); });
  check("no timing errors", () => assert.deepEqual(state.diagnostics, []));
  check("bare-text clock and timing diagnostics", () => {
    assert.deepEqual(state.bodyErrors,[]);
    assert.deepEqual(state.readableClock,{at:before.bars[0][state.bar][0],duration:"4",next:before.bars[0][state.bar+1]?.[0]});
  });
  check("no SVG error rectangles", () => assert.equal(state.highlighted, 0));
  if (filled === null) {
    check("whole source note and original spelling restored", () => {
      assert.deepEqual(state.lower, before.lower); assert.deepEqual(state.events, before.events); assert.deepEqual(state.groups, []);
    });
  } else {
    check("readable text, no generated ratios or colon duration", () => {
      assert.doesNotMatch(state.text, /\[@\d+:\d+|^\s*:\s*=/m); assert.doesNotMatch(state.row.content, /:/);
    });
    check("real bracket and printed number", () => { assert.ok(state.brackets > 0); assert.ok(state.labels.includes(count)); });
    check("one lower-hand group, correct ratio and bounds", () => {
      assert.equal(state.groups.length, 1); assert.equal(group.count, count); assert.equal(group.normal, count === 9 ? 8 : 4);
      assert.equal(group.scope, "voice"); assert.equal(group.start, "0"); assert.equal(group.end, "4");
    });
    check("all and only N editable cells, exact contents/positions/ends", () => {
      assert.equal(state.lower.length, count); assert.equal(group.members.length, count);
      for (const [i,m] of group.members.entries()) {
        assert.equal(m.at, rational(4*i,count)); assert.equal(m.duration, rational(4,count));
        assert.deepEqual(m.tones, filled.has(i) ? [filled.get(i)] : []); assert.equal(m.glyphs, 1);
      }
    });
    check("lower attacks and releases, independent clock", () => {
      const actual = state.events.filter(n => n.part === 1 && n.bar === state.bar);
      const first = before.events.find(n => n.part === 1 && n.bar === state.bar);
      assert.equal(actual.length, filled.size);
      for (const [index, degree] of filled) {
        const start = tick(before.start + 4*index/count), end = tick(before.start + 4*(index+1)/count);
        const note = actual.find(n => n.start === start); assert.ok(note); assert.equal(note.end, end);
        if (!index) assert.equal(note.pitch, first.pitch);
        else assert.equal(note.pitch % 12, [0,2,4,5,7,9,11][degree-1]);
      }
    });
  }
  return { stage, otherAttacks: upper(state).filter(n => n.bar === state.bar).length,
    measure: state.bar+1, line: state.row.line, row: state.row.content, clock: state.clock/1e8,
    nextMeasureStart: state.bars[1][state.bar+1]?.[0] ?? null,
    group: group ?? null, lowerChords: state.lower.length,
    lowerAttacks: state.events.filter(n => n.part === 1 && n.bar === state.bar),
    diagnostics: state.diagnostics, bareTextErrors:state.bodyErrors, bareTextClock:state.readableClock, errorRectangles: state.highlighted, status: state.status, failures: checks };
}

async function history(page, direction, previousText) {
  assert.equal(await command(page, {type:direction}), true);
  await page.waitForFunction(text => window.__app.getText() !== text, previousText, {timeout:4000}).catch(() => {});
  await ready(page);
}

async function preparePage(page, name) {
  page.on("pageerror", error => errors.push(`${name}: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") errors.push(`${name}: ${message.text()}`); });
  await installOfflinePianoSample(page);
  await page.addInitScript(() => localStorage.setItem("jpeditor:workspace-mode:v1", "desktop"));
}

async function run(source, kind, count) {
  const name = `${source}-${kind}-${count}`, dir = join(output, name);
  await mkdir(dir, {recursive: true});
  const page = await browser.newPage({viewport:{width:1536,height:960}, deviceScaleFactor:1.5});
  const tests = {name, source, kind, count, stages:[], saved:[], interactions:[]};
  report.push(tests);
  try {
    await preparePage(page, name);
    const picker = await installSavePickerTestBridge(page);
    await page.goto(server.resolvedUrls.local[0], {waitUntil:"networkidle"});
    await ready(page);
    if (source === "fixture") await openBytes(page, await fixture(kind), kind === "number" ? "数字谱.txt" : "键盘谱.txt", kind);
    const bar = source === "fixture" ? 0 : 1;
    const before = await snapshot(page, bar);
    const stages = new Map(), seed = new Map([[0,6]]);
    const record = async (stage, filled, screenshot = false) => {
      const state = await snapshot(page, bar);
      const result = compare(stage, state, before, count, filled);
      tests.stages.push(result);
      stages.set(stage, {filled: filled ? new Map(filled) : null, text: state.text});
      if (screenshot) await evidence(page, dir, stage, state);
      return state;
    };
    await record("01-before", null, true);
    assert.equal(await command(page, {type:"start-input",at:"start"}), true);
    assert.equal(await command(page, {type:"set-auto-advance",enabled:false}), true);
    const initial = await glyph(page, bar);
    await initial.locator.click();
    await initial.locator.click({button:"right"});
    await page.getByRole("menuitem", {name:`在光标处创建${count === 6 ? "六" : "九"}连音`,exact:true}).click();
    await ready(page);
    let last = await record("02-created", seed, true);
    tests.interactions.push({action:"right-click lower six and choose tuplet",changed:last.text !== before.text});
    if (count === 9) for (const [member,degree] of [[2,3],[3,4]]) {
      const previous = last.text;
      const target = await glyph(page, bar, member);
      await target.locator.click();
      const cursor = await page.evaluate(() => window.__app.getScoreEditorState().cursor);
      await page.keyboard.press(String(degree));
      await page.waitForFunction(text => window.__app.getText() !== text, previous, {timeout:4000}).catch(() => {});
      await ready(page);
      seed.set(member, degree);
      last = await record(member === 2 ? "03-cell3" : "04-cell4", seed, true);
      tests.interactions.push({action:"click SVG member and type", cell:member+1, degree, modelOffset:target.offset,
        clickedOffset:cursor?.offset, expectedOffset:rational(4*member,count),changed:last.text !== previous});
    }
    // Undo every creation/input individually and redo in their original order.
    const changes = [...stages.keys()];
    for (const [direction, labels] of [["undo", changes.slice(0,-1).reverse()], ["redo", changes.slice(1)]]) {
      for (const label of labels) {
        const expected = stages.get(label);
        await history(page, direction, last.text);
        last = await record(`${direction}-${label}`, expected.filled);
        if (last.text !== expected.text) tests.stages.at(-1).failures.push({assertion:"exact undo/redo text",reason:`expected ${label}`});
      }
    }
    for (let round=1; round<=2; round++) {
      const [saved] = await Promise.all([picker.next(10000),page.locator("#btn-save").click()]);
      const bytes = await readFile(await saved.path());
      assert.equal(bytes.toString("utf8"), last.text, "real saved bytes");
      await writeFile(join(dir,`save-${round}.txt`), bytes);
      await openBytes(page, bytes, saved.suggestedFilename(), kind);
      last = await record(`reopen-${round}`, seed);
      const exactBytes = last.text === bytes.toString("utf8");
      if (!exactBytes) tests.stages.at(-1).failures.push({assertion:"saved bytes equal reopened document",
        reason:"the import path rewrote the saved source"});
      tests.saved.push({round,bytes:bytes.length,exactBytes});
    }
    picker.assertNoDownloads();
  } catch (e) { tests.exception = String(e.stack ?? e); }
  finally { await page.close(); }
  tests.failures = (tests.exception ? 1 : 0) + tests.stages.reduce((n,s)=>n+s.failures.length,0)
    + tests.interactions.filter(i => !i.changed || i.cell && (i.clickedOffset!==i.expectedOffset || i.modelOffset!==i.expectedOffset)).length;
  console.log(`${name}: ${tests.stages.length} stages, ${tests.failures} failures${tests.exception ? " "+tests.exception.split("\n")[0] : ""}`);
}

async function rejections(kind) {
  const page=await browser.newPage({viewport:{width:1400,height:900}});
  const row={kind,passed:false, checks:[]}; counterexamples.push(row);
  try {
    await preparePage(page, kind + " rejection");
    await page.goto(server.resolvedUrls.local[0],{waitUntil:"networkidle"});await ready(page);
    await openBytes(page,await fixture(kind),kind==="number"?"数字谱.txt":"键盘谱.txt",kind);
    const original=await snapshot(page,0);
    assert.equal(await command(page,{type:"start-input",at:"start"}),true);
    const put=(partIndex,offset)=>command(page,{type:"set-position",position:{partIndex,measureIndex:0,offset}});
    const create=()=>command(page,{type:"add-mark",kind:"triplet",count:9});
    assert.ok(await put(1,"0"));assert.ok(await create());await ready(page);
    const valid=await snapshot(page,0);
    for(const [name,partIndex,offset,division,reason] of [
      ["cross-measure",0,"7/2",1,/超出本小节/],
      ["covered same-voice attack",0,"1/8",4,/覆盖了更细的起音/],
      ["existing tuplet",1,"0",4,/已包含连音组/],
    ]) {
      // For the first case use a position inside the final rest/chord, so the
      // chosen whole-note duration cannot be overridden by a shorter attack.
      const at=name==="cross-measure"?"31/8":offset;
      assert.ok(await put(partIndex,at));
      assert.ok(await command(page,{type:"set-duration",division,target:"pending"}));
      const dirty=await page.evaluate(()=>window.__app.hasUnsavedChanges());
      assert.equal(await create(),false,`${name} refused`);
      const rejected=await snapshot(page,0);
      assert.match(rejected.status,reason);
      assert.equal(rejected.text,valid.text);assert.deepEqual(rejected.events,valid.events);
      assert.deepEqual(rejected.upper,valid.upper);assert.deepEqual(rejected.lower,valid.lower);
      assert.equal(await page.evaluate(()=>window.__app.hasUnsavedChanges()),dirty);
      await history(page,"undo",valid.text);
      const undone=await snapshot(page,0);
      assert.equal(undone.text,original.text);assert.deepEqual(undone.events,original.events);
      await history(page,"redo",original.text);
      assert.equal((await snapshot(page,0)).text,valid.text);
      row.checks.push({name,reason:rejected.status,scoreUnchanged:true,unchangedUndoDepth:true});
    }
    row.passed=true;
  } catch(e) {row.failure=String(e.stack??e);}
  finally {await page.close();}
}

try {
  for (const [source,kind] of [["fixture","keyboard"],["fixture","number"],["Avid","keyboard"]]) {
    for (const count of [6,9]) await run(source,kind,count);
  }
  for(const kind of ["keyboard","number"]) await rejections(kind);
  const result = { browser: browser.version(), counterexamples, passed:report.filter(r=>!r.failures).length,
    failed:report.filter(r=>r.failures).length, skipped:0, errors, cases:report };
  await writeFile(join(output,"report.json"),JSON.stringify(result,null,2));
  assert.equal(result.failed,0,"TXT browser acceptance failed; inspect report.json");
  assert.deepEqual(errors,[]);
  assert.ok(counterexamples.every(row=>row.passed),"rejected edits must preserve document and history");
} finally { await browser.close(); await server.close(); }
