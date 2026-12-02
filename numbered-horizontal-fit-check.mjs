import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Real SVG regression for the exceptional single-measure width fallback.
// A private Vite server tests current source without replacing dist/.
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH
    ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH }
    : { channel: process.env.BROWSER_CHANNEL || 'msedge' }) });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.__app?.painter?.pageCount > 0);
  const results = await page.evaluate(async () => {
    const { Score, Part, Measure, Chord, Note } = await import('/src/score/score.ts');
    const { Fraction } = await import('/src/common/fraction.ts');
    const { JinpuPainter } = await import('/src/layout/painter.ts');
    const { NoteEntry } = await import('/src/layout/layout.ts');
    const { MetaData } = await import('/src/smufl/smufl.ts');
    const { buildTimeline } = await import('/src/score/timeline.ts');
    const metadata = await MetaData.load();
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;left:0;top:0;background:white';
    document.body.appendChild(host);
    const fixture = kind => {
      const score = new Score();
      score.title = '超宽小节完整保留';
      score.piano = kind === 'piano'; score.ensemble = kind === 'ensemble';
      score.parts = Array.from({ length: kind === 'single' ? 1 : kind === 'piano' ? 2 : 3 }, (_, partIndex) => {
        const part = new Part(); part.hand = partIndex ? 'left' : 'right';
        part.instrumentName = `乐器${partIndex + 1}`;
        for (let bar = 0; bar < 2; bar++) {
          const measure = new Measure(bar); measure.position = new Fraction(bar * 4);
          measure.time.beats = 4; measure.time.beatType = 4; measure.newSystem = bar > 0;
          const count = bar === 0 ? 128 : 4;
          for (let index = 0; index < count; index++) {
            const chord = new Chord(measure);
            chord.position = new Fraction(index * 4, count); chord.duration = new Fraction(4, count);
            const note = new Note(); note.pitch = 60 + partIndex * 12 + [0, 2, 4, 5, 7, 9, 11][index % 7];
            chord.add(note); measure.add(chord);
          }
          part.measures.push(measure);
        }
        return part;
      });
      score.parseRepeatInf();
      return score;
    };
    const fingerprint = score => {
      const time = buildTimeline(score, { writtenOrder: true });
      return JSON.stringify({ duration: time.duration, notes: time.notes.map(n => [n.part, n.pitch, n.t0, n.t1]) });
    };
    const rows = [];
    for (const kind of ['single', 'piano', 'ensemble']) {
      const score = fixture(kind), before = fingerprint(score), painter = new JinpuPainter(28);
      painter.score = score; painter.layout.options.smuflMeta = metadata;
      const snapshots = [];
      for (const [width, scale] of [[595, 1], [595, 1], [700, 1], [595, 1.5], [595, 1]]) {
        painter.layout.options.applyEngravingStyle({ notationScale: scale, rhythmicSpacingEnabled: true,
          rhythmGuideEnabled: true, measuresPerSystem: 4 });
        painter.resize(width, 842, null);
        const seen = new Set(), sizes = [[], []], coordinates = [], failures = [];
        let maximumRight = 0, maximumAnchorError = 0, fittedSystems = 0;
        for (const [pageIndex, scorePage] of painter.layout.pages.entries()) {
          const svg = painter.renderPage(pageIndex); host.replaceChildren(svg);
          const inverse = svg.getScreenCTM().inverse();
          const spans = painter.rhythmInputSpansForPage(pageIndex, svg);
          const visit = item => {
            if (item.classes.has('width-fitted-system')) fittedSystems++;
            const entry = item.data;
            if (entry instanceof NoteEntry && entry.group === item) {
              const measure = entry.syncSourceMeasure;
              const span = spans.find(s => s.measureIndex === entry.syncMeasure && s.partIndexes.includes(entry.sourcePartIndex));
              const anchor = span?.anchors?.find(a => Math.abs(a.tick - entry.syncTick.toFloat()) < 1e-8);
              for (const [index, number] of entry.numbers.entries()) {
                const element = painter.nodeMap.get(number)?.querySelector('text');
                if (!element) { failures.push('missing digit'); continue; }
                const matrix = inverse.multiply(element.getScreenCTM());
                const box = element.getBBox();
                const corners = [new DOMPoint(box.x, box.y), new DOMPoint(box.x + box.width, box.y + box.height)]
                  .map(point => point.matrixTransform(matrix));
                maximumRight = Math.max(maximumRight, ...corners.map(p => p.x));
                // SVG text starts at its local origin; number.cx is the actual
                // measured digit centre used by the input grid and painter.
                const centre = new DOMPoint(number.cx, 0).matrixTransform(matrix).x;
                if (anchor) maximumAnchorError = Math.max(maximumAnchorError, Math.abs(centre - anchor.x));
                else failures.push('missing input anchor');
                sizes[measure]?.push(number.font.size);
                coordinates.push([pageIndex, measure, entry.sourcePartIndex, entry.syncTick.toString(), centre, number.font.size]);
                const note = entry.chord.notes[index]; if (note) seen.add(note);
              }
            }
            for (const child of item.children) visit(child);
          };
          visit(scorePage);
        }
        const sourceNotes = score.parts.flatMap(p => p.measures.flatMap(m => m.entries.flatMap(c => c.notes ?? [])));
        snapshots.push({ width, scale, pageCount: painter.pageCount, fittedSystems, maximumRight, maximumAnchorError,
          missingSourceNotes: sourceNotes.filter(n => !seen.has(n)).length, failures,
          denseSize: Math.max(...sizes[0]), ordinarySize: Math.min(...sizes[1]),
          normalSize: painter.layout.options.numberSize, coordinates });
      }
      rows.push({ kind, sourceUnchanged: fingerprint(score) === before, snapshots });
    }
    host.remove(); return rows;
  });
  assert.deepEqual(errors, [], 'browser errors');
  for (const row of results) {
    assert.equal(row.sourceUnchanged, true, `${row.kind}: source timeline changed`);
    for (const state of row.snapshots) {
      assert.deepEqual(state.failures, [], `${row.kind}: rendered geometry missing`);
      assert.equal(state.missingSourceNotes, 0, `${row.kind}: lost source note identity`);
      assert(state.fittedSystems > 0, `${row.kind}: fixture did not exercise width fallback`);
      assert(state.denseSize < state.normalSize, `${row.kind}: dense measure was not fitted`);
      assert(Math.abs(state.ordinarySize - state.normalSize) < 1e-6, `${row.kind}: ordinary following system shrank ${JSON.stringify({ ...state, coordinates: undefined })}`);
      assert(state.maximumRight < state.width - 5, `${row.kind}: digit outside paper`);
      assert(state.maximumAnchorError < 0.1, `${row.kind}: input anchor drift ${state.maximumAnchorError}`);
    }
    assert.deepEqual(row.snapshots[1].coordinates, row.snapshots[0].coordinates, `${row.kind}: repeated layout shrank twice`);
    assert.deepEqual(row.snapshots.at(-1).coordinates, row.snapshots[0].coordinates, `${row.kind}: size round-trip drift`);
  }
  console.log('numbered-horizontal-fit-check: 15 browser layouts passed', JSON.stringify(results.map(row => ({
    kind: row.kind, sourceUnchanged: row.sourceUnchanged, ...Object.fromEntries(Object.entries(row.snapshots[0])
      .filter(([key]) => key !== 'coordinates')),
  }))));
} finally { if (browser) await browser.close(); await server.close(); }
