import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Current-source browser regression; no shared production bundles are replaced.
const output = resolve(process.argv[2] ?? 'artifacts/staff-horizontal-fit');
await mkdir(output, { recursive: true });
const sourceMasters = [];
for (const target of (process.env.STAFF_HORIZONTAL_MASTERS ?? '').split('|').filter(Boolean)) {
  const master = JSON.parse(await readFile(target, 'utf8'));
  sourceMasters.push({ name: target, text: master.scoreText });
}
let server, url = process.env.APP_TEST_URL;
if (!url) {
  server = await createServer({
    plugins: [{ name: 'isolated-horizontal-renderer', enforce: 'pre', async load(id) {
      if (process.env.STAFF_HORIZONTAL_BASELINE_RENDERER && id.replaceAll('\\', '/').split('?')[0].endsWith('/src/staff-preview/renderer.ts'))
        return readFile(process.env.STAFF_HORIZONTAL_BASELINE_RENDERER, 'utf8');
    } }],
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  });
  await server.listen(); url = server.resolvedUrls.local[0];
}
const browser = await chromium.launch({ ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : { channel: 'msedge' }), headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1050, height: 1300 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.waitForFunction(() => typeof window.__staffPreviewTest === 'function');
  const results = await page.evaluate(async masters => {
    const api = await window.__staffPreviewTest();
    const { Score, Part, Measure, Chord, Note, Tuplet, Fraction, createStaffNoteRegistry, prepareStaffPreview, buildStaffModel } = api;
    const { buildTimeline } = await import('/src/score/timeline.ts');
    const host = document.createElement('div'); host.id = 'horizontal-fit-review'; host.style.cssText = 'position:absolute;left:0;top:0;background:white;z-index:2147483647'; document.body.appendChild(host);
    const fingerprint = score => JSON.stringify(score.parts.map(part => part.measures.map(measure => measure.entries.map(chord =>
      [chord.position.toString(), chord.duration?.toString(), (chord.notes ?? []).map(note => [note.pitch, note.tieStart, note.tieEnd])]))));
    const fixture = () => {
      const score = new Score(); score.title = '混合三连音与三十二分音符横向边界'; score.piano = true; score.instrumentName = '风物之诗琴';
      score.parts = [new Part(), new Part()];
      score.parts.forEach((part, partIndex) => { part.hand = partIndex ? 'left' : 'right'; part.instrumentName = score.instrumentName; });
      for (let bar = 0; bar < 2; bar++) for (const [partIndex, part] of score.parts.entries()) {
        const measure = new Measure(bar); measure.time.beats = 4; measure.time.beatType = 4; measure.position = new Fraction(bar * 4); measure.newSystem = bar > 0; part.measures.push(measure);
        const add = (position, duration, pitches) => {
          const chord = new Chord(measure); chord.position = position; chord.duration = duration;
          for (const pitch of pitches) { const note = new Note(); note.pitch = pitch; chord.add(note); } measure.add(chord); return chord;
        };
        if (partIndex) for (let index = 0; index < 32; index++) add(new Fraction(index, 8), new Fraction(1, 8), [48 + [0, 5, 9, 0, 4, 7, 12, 0][index % 8]]);
        else {
          for (let beat = 0; beat < 2; beat++) {
            const chords = Array.from({ length: 3 }, (_, index) => add(new Fraction(beat * 3 + index, 3), new Fraction(1, 3), [[60, 72], [60, 67], [72, 79]][index]));
            const tuple = new Tuplet(chords[0].notes[0], chords[2].notes[0]);
            for (const chord of chords) for (const note of chord.notes) note.tuplet = tuple;
          }
          for (let index = 4; index < 8; index++) add(new Fraction(index, 2), new Fraction(1, 2), [72, 76]);
        }
      }
      return score;
    };
    const cases = [.5, 1, 1.5, 2].map(contentScale => ({ name: `mixed-tuplet-binary-${contentScale}`, score: fixture(), contentScale }));
    for (const master of masters) {
      const { JpwFile } = await import('/src/jpword/jpwfile.ts'); const { fromJpw } = await import('/src/score/jpwimport.ts');
      const { restorePersistedEngravingStyle } = await import('/src/layout/style.ts');
      cases.push({ name: master.name, score: fromJpw(JpwFile.fromString(master.text)), contentScale: 1,
        engravingStyle: { ...restorePersistedEngravingStyle(undefined, undefined).style, notationScale: Math.SQRT1_2 }, paper: { widthPt: 595, heightPt: 842 } });
    }
    const rows = [];
    for (const { name, score, contentScale, engravingStyle, paper } of cases) {
      const original = fingerprint(score), timelineBefore = buildTimeline(score, { writtenOrder: true });
      const registry = createStaffNoteRegistry(score, [], 1), snapshot = { score, sources: [], registry, revision: 1, current: true, engravingStyle: engravingStyle ?? { notationScale: 1, contentScale }, paper };
      const model = buildStaffModel(snapshot), doc = await prepareStaffPreview(snapshot), measures = [], marks = [], seen = new Set();
      let glyphs = 0;
      for (let index = 0; index < doc.pageCount; index++) {
        const rendered = doc.renderPage(index), svg = rendered.svg; host.replaceChildren(svg);
        const origin = svg.getBoundingClientRect();
        const box = node => { const value = node.getBoundingClientRect(); return { left: value.left - origin.left, right: value.right - origin.left, top: value.top - origin.top, bottom: value.bottom - origin.top }; };
        const staveNodes = [...svg.querySelectorAll('g.vf-stave')];
        const layouts = doc.layouts.filter(layout => layout.page === index);
        let staveIndex = 0;
        for (const layout of layouts) for (const measure of layout.measures) {
          const staves = model.staves.map((definition, staff) => {
            const node = staveNodes[staveIndex++];
            const lineBoxes = [...node.querySelectorAll('path')].map(box).filter(value => value.right - value.left > 60 * layout.musicScale * layout.scale && value.bottom - value.top < 2);
            const right = Math.max(...lineBoxes.map(value => value.right));
            const left = Math.min(...lineBoxes.map(value => value.left));
            const notes = rendered.notes.filter(note => { const target = registry.resolve(note.ref); return target?.measureIndex === measure && target.partIndex === definition.partIndex; });
            const noteBoxes = notes.map(note => box(note.element));
            const noteRight = Math.max(left, ...noteBoxes.map(value => value.right));
            const noteLeft = Math.min(right, ...noteBoxes.map(value => value.left));
            for (const note of notes) seen.add(note.ref.id);
            glyphs += notes.length;
            return { part: definition.partIndex, notes: notes.length, left, right, noteLeft, noteRight, overflow: noteRight - right };
          });
          measures.push({ page: index + 1, measure: measure + 1, scale: layout.scale, staves });
        }
        const pageMeasures = measures.filter(measure => measure.page === index + 1);
        for (const element of svg.querySelectorAll('g.vf-beam, g.vf-tuplet')) {
          const precedingStaves = staveNodes.filter(stave => stave.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).length;
          const owner = pageMeasures[Math.floor((precedingStaves - 1) / model.staves.length)];
          const bounds = box(element);
          marks.push({ page: index + 1, measure: owner?.measure, kind: element.classList.contains('vf-beam') ? 'beam' : 'tuplet', ...bounds,
            staveLeft: owner ? Math.min(...owner.staves.map(staff => staff.left)) : null,
            staveRight: owner ? Math.max(...owner.staves.map(staff => staff.right)) : null });
        }
        if (name.includes('mixed-tuplet-binary-1') && index === 0 || masters.length && name === masters[masters.length - 1].name && (index === 6 || index === doc.pageCount - 1)) {
          window.__horizontalLastReview = svg.cloneNode(true);
          window.__horizontalScreenshots ??= [];
          window.__horizontalScreenshots.push({ name, page: index + 1, svg: svg.outerHTML });
        }
      }
      rows.push({ name, contentScale, notationScale: snapshot.engravingStyle.notationScale, pageWidth: doc.pageWidth, pageCount: doc.pageCount, diagnostics: doc.diagnostics, glyphs,
        expectedRefs: model.measures.flatMap(measure => measure.rows.flatMap(row => row.events.flatMap(event => [...event.notes, ...event.grace].flatMap(pitch => pitch.ref ? [pitch.ref.id] : [])))),
        seen: [...seen], sourceUnchanged: original === fingerprint(score), sourceNotes: timelineBefore.notes.length, sourceDuration: timelineBefore.duration, measures, marks });
      doc.dispose();
    }
    host.replaceChildren(window.__horizontalLastReview); return rows;
  }, sourceMasters);
  await writeFile(join(output, 'result.json'), JSON.stringify(results, null, 2));
  for (const [index, item] of (await page.evaluate(() => window.__horizontalScreenshots ?? [])).entries()) {
    await page.evaluate(svg => { document.querySelector('#horizontal-fit-review').innerHTML = svg; }, item.svg);
    await page.locator('#horizontal-fit-review').screenshot({ path: join(output, `review-${index + 1}-page-${item.page}.png`) });
  }
  assert.equal(errors.length, 0, errors.join('\n'));
  for (const row of results) {
    assert.equal(row.sourceUnchanged, true, `${row.name}: rendering changed source music`);
    assert.deepEqual([...new Set(row.seen)].sort(), [...new Set(row.expectedRefs)].sort(), `${row.name}: lost note references`);
    assert.ok(row.marks.some(mark => mark.kind === 'beam'), `${row.name}: no beams measured`);
    for (const mark of row.marks) {
      assert.ok(Number.isFinite(mark.staveLeft) && Number.isFinite(mark.staveRight), `${row.name}: ${mark.kind} has no stave`);
      assert.ok(mark.left >= mark.staveLeft - 1 && mark.right <= mark.staveRight + 1,
        `${row.name} m${mark.measure}: ${mark.kind} [${mark.left.toFixed(3)}, ${mark.right.toFixed(3)}] outside stave [${mark.staveLeft.toFixed(3)}, ${mark.staveRight.toFixed(3)}]`);
      assert.ok(mark.left >= 63 && mark.right <= row.pageWidth - 63, `${row.name} m${mark.measure}: ${mark.kind} outside page content edge`);
    }
    for (const measure of row.measures) for (const staff of measure.staves) {
      assert.ok(Number.isFinite(staff.left) && Number.isFinite(staff.right), `${row.name}: staff bounds unavailable`);
      assert.ok(staff.noteLeft >= staff.left - 1, `${row.name} m${measure.measure} p${staff.part}: note before stave`);
      assert.ok(staff.noteRight <= staff.right + 1, `${row.name} m${measure.measure} p${staff.part}: note right ${staff.noteRight.toFixed(3)} exceeds stave ${staff.right.toFixed(3)}`);
      assert.ok(staff.noteRight <= row.pageWidth - 63, `${row.name} m${measure.measure}: note outside page content edge`);
    }
  }
  console.log(`staff-preview-horizontal-fit-check: ${results.length} cases passed (mixed tuplet/binary, every notehead, beam and tuplet inside its stave and page, source music and note identities retained)`);
} finally { await browser.close(); if (server) await server.close(); }
