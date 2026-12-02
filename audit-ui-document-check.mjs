// Run against the production editor. An optional argument selects a different build directory.
// The picker is controlled by the test. Race cases inject asynchronous I/O. The disk
// case writes, closes and reopens real files in the browser's origin-private storage.
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { launchSaveCheckBrowser } from './browser-save-test-helpers.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.png': 'image/png' };
async function serve(directory, entry) {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      const file = resolve(directory, `.${path.endsWith('/') ? path + 'index.html' : path}`);
      const within = relative(directory, file);
      if (isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) { response.writeHead(404).end(); return; }
      const data = await readFile(file);
      response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream',
        'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' }).end(data);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}${entry}`, close: () => server.close() };
}

const fixture = '.Title\nTitle = {审计甲}\nKeyAndMeters = {1=C,4/4}\n.Voice\n1 2 3 4 |]\n';
const lyricNote = (step, duration, type) => `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration><type>${type}</type><lyric number="1"><text>词</text></lyric></note>`;
const phraseXml = `<score-partwise version="3.1"><work><work-title>导入原题</work-title></work>
<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${Array.from({ length: 12 }, (_, i) => {
  const first = '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>';
  return `<measure number="${i + 1}">${i === 0 ? first + lyricNote('C', 2, 'half') + lyricNote('D', 2, 'half') : lyricNote('C', 4, 'whole')}</measure>`;
}).join('')}</part></score-partwise>`;
// The fermata and punctuation move the break into measure four. JPW counts that
// break when interpreting a manually added verse anchored at measure seven.
const midMeasureXml = phraseXml.replace(/<part id="P1">[\s\S]*<\/part>/, '<part id="P1">' +
  ['CC', 'CD', 'CE', 'CF', 'CG', 'CA', 'CB', 'DD'].map((pair, i) => {
    const attributes = i === 0 ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>' : '';
    const first = lyricNote(pair[0], 2, 'half');
    const cue = i === 3 ? first.replace('<lyric', '<notations><fermata/></notations><lyric').replace('词</text>', '词。</text>') : first;
    return `<measure number="${i + 1}">${attributes}${cue}${lyricNote(pair[1], 2, 'half')}</measure>`;
  }).join('') + '</part>');
const directory = process.argv[2] ?? 'dist';
const site = await serve(directory, '/');
const hasBundledSdk = (await readdir(resolve(directory, 'assets'))).some(name => /^SDK_SC_Web-.*\.woff2$/i.test(name));
const browser = await launchSaveCheckBrowser();
const results = [];
function check(id, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ id, ok, actual, expected });
}
try {
  const page = await browser.newPage({ viewport: { width: 1390, height: 900 } });
  const errors = [], failedRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) failedRequests.push([response.status(), new URL(response.url()).pathname]); });
  await page.goto(site.url);
  await page.waitForFunction(() => window.__app && document.getElementById('mobile-workspace-bar'));
  await page.evaluate(text => {
    window.seed = text;
    window.replaceNote = (replacement = '7') => {
      const a = window.__app, position = a.getText().indexOf('1 2 3 4');
      a.view.dispatch({ changes: { from: position, to: position + 1, insert: replacement } });
    };
    window.firstNote = () => String(window.__app._sourceNotes[0]?.note.number);
    window.pickHistory = [];
    window.pickerActivation = [];
    window.commits = [];
    window.showSaveFilePicker = async ({ suggestedName: name }) => {
      const pick = window.pickHistory.push(name);
      window.pickerActivation.push(navigator.userActivation?.isActive ?? true);
      if (navigator.userActivation && !navigator.userActivation.isActive) throw new DOMException('File picker requires a user gesture', 'SecurityError');
      return { name, kind: 'file', createWritable: async () => {
        let bytes;
        return { write: async data => { bytes = data.slice(); }, close: async () => {
          if (window.deferClose) {
            window.deferClose = false;
            await new Promise(resolve => { window.releaseClose = resolve; });
          }
          const utf16 = bytes[0] === 255 && bytes[1] === 254;
          const text = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8').decode(bytes);
          window.commits.push({ pick, name, utf16, jpw: text.includes('.Voice'), text });
        } };
      } };
    };
  }, fixture);

  const windowsBytes = [255, 254, ...Buffer.from(fixture.replaceAll('\n', '\r\n'), 'utf16le')];
  const crlf = await page.evaluate(async bytes => {
    const a = window.__app, opened = await a.importBytes(Uint8Array.from(bytes), 'windows.jpwabc');
    const source = a.getText();
    return { opened, dirty: a.hasUnsavedChanges(), notes: a._sourceNotes.map(note => source.slice(note.from, note.to)) };
  }, windowsBytes);
  check('UI-CRLF', crlf, { opened: true, dirty: false, notes: ['1', '2', '3', '4'] });

  // loadText establishes a controlled clean fixture between independent cases, including the negative control.
  const lock = await page.evaluate(() => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    window.replaceNote(); a.togglePreviewLock(); const locked = window.firstNote();
    a.togglePreviewLock(); return { locked, unlocked: window.firstNote() };
  });
  check('UI-PREVIEW-LOCK', lock, { locked: '1', unlocked: '7' });
  const converted = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    a.togglePreviewLock(); window.replaceNote(); await a.changeDocumentFormat('number');
    const note = window.firstNote(); a.togglePreviewLock();
    return { format: a.documentFormat, note };
  });
  check('UI-CONVERT-LATEST', converted, { format: 'number', note: '7' });
  const incomplete = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    await a.saveFile(); const handle = a._browserSaveHandle, model = a.painter.score;
    a.view.dispatch({ changes: { from: 0, to: a.view.state.doc.length, insert: '' } });
    // Wait past the actual 200 ms parser debounce, so its timer has already cleared.
    await new Promise(resolve => setTimeout(resolve, 350));
    await a.changeDocumentFormat('number');
    const result = { format: a.documentFormat, sourcePreserved: a.getText() === '', modelPreserved: a.painter.score === model,
      targetPreserved: a._browserSaveHandle === handle, dirty: a.hasUnsavedChanges() };
    a.undoEdit(); return { ...result, undoRestoresSource: a.getText() === window.seed && !a.hasUnsavedChanges() };
  });
  check('UI-CONVERT-INCOMPLETE', incomplete, { format: 'jpw', sourcePreserved: true, modelPreserved: true, targetPreserved: true, dirty: true, undoRestoresSource: true });

  const undoTarget = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    window.pickHistory.length = window.commits.length = 0;
    await a.changeDocumentFormat('number'); await a.saveFile(); a.undoEdit(); await a.saveFile();
    a.redoEdit(); await a.saveFile();
    return window.commits.map(({ pick, name, utf16, jpw }) => [pick, name.slice(name.lastIndexOf('.')), utf16, jpw]);
  });
  check('UI-SAVE-UNDO', undoTarget, [[1, '.txt', false, false], [2, '.jpwabc', true, true], [3, '.txt', false, false]]);
  const lateSave = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    window.pickHistory.length = window.commits.length = 0;
    window.releaseClose = null; window.deferClose = true;
    const first = a.saveFile();
    while (!window.releaseClose) await new Promise(resolve => setTimeout(resolve, 1));
    await a.changeDocumentFormat('number'); window.releaseClose(); await first; await a.saveFile();
    return window.commits.map(({ pick, name, utf16, jpw }) => [pick, name.slice(name.lastIndexOf('.')), utf16, jpw]);
  });
  check('UI-SAVE-FORMAT-RACE', lateSave, [[1, '.jpwabc', true, true], [2, '.txt', false, false]]);

  await page.evaluate(() => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc'); a.scorePane.focus();
    window.pickHistory.length = window.commits.length = window.pickerActivation.length = 0;
    window.releaseClose = null; window.deferClose = true;
  });
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => typeof window.releaseClose === 'function');
  await page.evaluate(() => window.replaceNote());
  await page.keyboard.press('Control+Shift+s');
  const pickerDuringFirstWrite = await page.evaluate(() => { const count = window.pickHistory.length; window.releaseClose(); return count; });
  // Wait for both the former implementation (one write) and the corrected one (two).
  await page.waitForFunction(expected => window.commits.length >= expected, pickerDuringFirstWrite);
  const concurrentCopy = await page.evaluate(async () => {
    const a = window.__app, dirty = a.hasUnsavedChanges(); await a.saveFile();
    return { pickerCount: window.pickHistory.length, destinations: window.commits.map(file => file.pick),
      revisions: window.commits.map(file => /7 2 3 4/.test(file.text) ? '7' : '1'), dirtyAfterCopy: dirty,
      activated: window.pickerActivation.every(Boolean) };
  });
  check('UI-SAVE-COPY', { pickerDuringFirstWrite, ...concurrentCopy }, { pickerDuringFirstWrite: 2,
    pickerCount: 2, destinations: [1, 2, 1], revisions: ['1', '7', '7'], dirtyAfterCopy: true, activated: true });

  const repeatedSave = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    window.pickHistory.length = window.commits.length = 0; await a.saveFile(); window.commits.length = 0;
    a.setText(window.seed + '// A'); window.deferClose = true; window.releaseClose = null;
    const first = a.saveFile(); while (!window.releaseClose) await new Promise(resolve => setTimeout(resolve, 1));
    a.setText(window.seed + '// B'); const second = a.saveFile(), repeat = a.saveFile();
    a.setText(window.seed + '// C'); window.releaseClose(); const completed = await Promise.all([first, second, repeat]);
    const revisions = window.commits.map(file => file.text.slice(-1)); const dirtyC = a.hasUnsavedChanges();
    a.setText(window.seed + '// B');
    return { revisions, acknowledged: completed.map(result => result.snapshot?.content.text.slice(-1)),
      pickerCount: window.pickHistory.length, dirtyC, cleanB: !a.hasUnsavedChanges() };
  });
  check('UI-SAVE-REVISIONS', repeatedSave, { revisions: ['A', 'B'], acknowledged: ['A', 'B', 'B'], pickerCount: 1, dirtyC: true, cleanB: true });

  await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    window.pickHistory.length = window.commits.length = window.pickerActivation.length = 0;
    await a.saveFile(); window.commits.length = 0;
    a.setText(window.seed + '// A'); a.scorePane.focus(); window.deferClose = true; window.releaseClose = null;
  });
  await page.keyboard.press('Control+Shift+s');
  await page.waitForFunction(() => typeof window.releaseClose === 'function');
  await page.evaluate(() => window.__app.setText(window.seed + '// B'));
  await page.keyboard.press('Control+Shift+s');
  await page.keyboard.press('Control+Shift+s');
  const copyPickers = await page.evaluate(() => {
    window.__app.setText(window.seed + '// C');
    const copies = window.pickHistory.length - 1; window.releaseClose(); return copies;
  });
  await page.waitForFunction(expected => window.commits.length >= expected, copyPickers);
  const copyRevisions = await page.evaluate(async () => {
    const a = window.__app, dirtyC = a.hasUnsavedChanges(); await a.saveFile();
    return { writes: window.commits.map(file => [file.pick, file.text.slice(-1)]), dirtyC, cleanAfterFormal: !a.hasUnsavedChanges(),
      pickerCount: window.pickHistory.length, activated: window.pickerActivation.every(Boolean) };
  });
  check('UI-SAVE-COPY-REVISIONS', { copyPickers, ...copyRevisions }, { copyPickers: 2, writes: [[2, 'A'], [3, 'B'], [1, 'C']],
    dirtyC: true, cleanAfterFormal: true, pickerCount: 3, activated: true });

  const ordering = await page.evaluate(async () => {
    const a = window.__app, previousPicker = window.showSaveFilePicker;
    a.loadText(window.seed, 'audit.jpwabc');
    const writes = [];
    const handle = { name: 'shared.jpwabc', createWritable: async () => {
      let revision;
      return { write: async bytes => { revision = new TextDecoder('utf-16le').decode(bytes).slice(-1); },
        close: async () => { writes.push(revision); } };
    } };
    let release, picks = 0;
    window.showSaveFilePicker = async () => {
      if (++picks === 1) await new Promise(resolve => { release = resolve; });
      return handle;
    };
    try {
      a.setText(window.seed + '// A'); const first = a.saveFileAs();
      a.setText(window.seed + '// B'); const second = a.saveFile();
      // The second chooser has already returned the same file while the first remains open.
      await new Promise(resolve => setTimeout(resolve, 10)); release();
      const statuses = (await Promise.all([first, second])).map(result => result.status);
      return { writes, statuses, picks, clean: !a.hasUnsavedChanges() };
    } finally { window.showSaveFilePicker = previousPicker; }
  });
  check('UI-SAVE-PICKER-ORDER', ordering, { writes: ['A', 'B'], statuses: ['success', 'success'], picks: 2, clean: true });

  const recovery = await page.evaluate(async () => {
    const a = window.__app, previousPicker = window.showSaveFilePicker;
    a.loadText(window.seed, 'audit.jpwabc');
    let release, started, failed = false, picks = 0, aborts = 0;
    const pending = new Promise(resolve => { started = resolve; }), writes = [];
    const handle = { name: 'retry.jpwabc', createWritable: async () => {
      let revision;
      return { write: async bytes => { revision = new TextDecoder('utf-16le').decode(bytes).slice(-1); },
        close: async () => {
          if (!failed) {
            failed = true; started();
            await new Promise(resolve => { release = resolve; });
            throw new Error('injected audit write failure');
          }
          writes.push(revision);
        }, abort: async () => { aborts++; } };
    } };
    window.showSaveFilePicker = async () => { picks++; return handle; };
    try {
      a.setText(window.seed + '// A'); const first = a.saveFile(); await pending;
      a.setText(window.seed + '// B'); const second = a.saveFile(); release();
      const statuses = (await Promise.all([first, second])).map(result => result.status);
      return { writes, statuses, picks, aborts, clean: !a.hasUnsavedChanges(), bound: a._browserSaveHandle === handle };
    } finally { window.showSaveFilePicker = previousPicker; }
  });
  check('UI-SAVE-QUEUED-RETRY', recovery, { writes: ['B'], statuses: ['failed', 'success'], picks: 1, aborts: 1, clean: true, bound: true });
  const expectedWriteError = errors.findIndex(error => error.startsWith('save failed Error: injected audit write failure'));
  if (expectedWriteError >= 0) errors.splice(expectedWriteError, 1);

  const retiredPicker = await page.evaluate(async () => {
    const a = window.__app, previousPicker = window.showSaveFilePicker;
    a.loadText(window.seed, 'audit.jpwabc');
    let finishOld, started, picked = 0, closeCount = 0;
    const pending = new Promise(resolve => { started = resolve; });
    window.showSaveFilePicker = async () => {
      if (++picked === 1) {
        started();
        await new Promise(resolve => { finishOld = resolve; });
        throw new DOMException('cancelled', 'AbortError');
      }
      return { name: 'new.jpwabc', createWritable: async () => ({ write: async () => {}, close: async () => { closeCount++; } }) };
    };
    try {
      const older = a.saveFile(); await pending;
      a.loadText(window.seed.replace('审计甲', '新谱'), 'new.jpwabc');
      const newer = a.saveFile();
      const completedBeforeOldDialog = await Promise.race([newer.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 300))]);
      finishOld();
      const statuses = (await Promise.all([older, newer])).map(result => result.status);
      return { statuses, picked, closeCount, completedBeforeOldDialog };
    } finally { window.showSaveFilePicker = previousPicker; }
  });
  check('UI-SAVE-STALE-PICKER', retiredPicker, { statuses: ['cancelled', 'success'], picked: 2, closeCount: 1, completedBeforeOldDialog: true });

  const cancelled = await page.evaluate(async () => {
    const a = window.__app, previousPicker = window.showSaveFilePicker;
    a.loadText(window.seed, 'audit.jpwabc');
    let cancel, picks = 0;
    window.showSaveFilePicker = () => { picks++; return new Promise((_, reject) => {
      cancel = () => reject(new DOMException('cancelled', 'AbortError'));
    }); };
    try {
      a.setText(window.seed + '// A'); const first = a.saveFile();
      a.setText(window.seed + '// B'); const second = a.saveFile();
      cancel();
      const statuses = (await Promise.all([first, second])).map(result => result.status);
      return { statuses, picks, dirty: a.hasUnsavedChanges(), noTarget: !a._browserSaveHandle };
    } finally { window.showSaveFilePicker = previousPicker; }
  });
  check('UI-SAVE-CANCELLED-REVISIONS', cancelled, { statuses: ['cancelled', 'cancelled'], picks: 1, dirty: true, noTarget: true });

  const disk = await page.evaluate(async () => {
    const a = window.__app, savePicker = window.showSaveFilePicker, openPicker = window.showOpenFilePicker;
    a.loadText(window.seed, 'disk.jpwabc');
    const directory = await navigator.storage.getDirectory();
    const official = await directory.getFileHandle('official.jpwabc', { create: true });
    const copy = await directory.getFileHandle('copy.jpwabc', { create: true });
    const number = await directory.getFileHandle('number.txt', { create: true });
    const handles = [official, copy, number], names = [];
    window.showSaveFilePicker = async options => { names.push(options.suggestedName.split('.').pop()); return handles.shift(); };
    window.showOpenFilePicker = async () => [official];
    const persisted = async (handle, encoding) => {
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      return { text: new TextDecoder(encoding).decode(bytes), bom: bytes[0] === 255 && bytes[1] === 254 };
    };
    try {
      await a.saveFile();
      window.replaceNote('7'); await a.saveFileAs();
      const firstWrite = await persisted(official, 'utf-16le'), secondWrite = await persisted(copy, 'utf-16le');
      const copyOnly = firstWrite.text === window.seed && secondWrite.text === a.getText() && a.hasUnsavedChanges();
      await a.saveFile(); await a.openFile();
      const reopened = a._browserOpenHandle === official && !a.hasUnsavedChanges()
        && a._sourceNotes.map(note => a.getText().slice(note.from, note.to)).join('') === '7234';
      await a.changeDocumentFormat('number'); await a.saveFile();
      const txt = await persisted(number, 'utf-8');
      return { names, jpwsHaveBom: firstWrite.bom && secondWrite.bom, copyOnly, reopened,
        txtMatches: !txt.bom && txt.text === a.getText(), currentClean: !a.hasUnsavedChanges() };
    } finally { window.showSaveFilePicker = savePicker; window.showOpenFilePicker = openPicker; }
  });
  check('UI-SAVE-REAL-FILES', disk, { names: ['jpwabc', 'jpwabc', 'txt'], jpwsHaveBom: true,
    copyOnly: true, reopened: true, txtMatches: true, currentClean: true });

  const lateOpen = await page.evaluate(async () => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    const make = title => new File([window.seed.replace('审计甲', title)], `${title}.jpwabc`);
    let release;
    const slow = make('先选择'), fast = make('后选择');
    window.showOpenFilePicker = async () => [{ name: slow.name, getFile: () => new Promise(resolve => { release = () => resolve(slow); }) }];
    const first = a.openFile();
    while (!release) await new Promise(resolve => setTimeout(resolve, 1));
    window.showOpenFilePicker = async () => [{ name: fast.name, getFile: async () => fast }];
    await a.openFile(); release(); await first;
    return { title: a.painter.score.title, source: a._browserOpenHandle?.name };
  });
  check('UI-OPEN-RACE', lateOpen, { title: '后选择', source: '后选择.jpwabc' });

  const invalidImport = await page.evaluate(async () => {
    const a = window.__app;
    a.loadText(window.seed, 'audit.jpwabc'); a.setText(window.seed + '// changed'); await a.saveFile();
    const target = a._browserSaveHandle, previous = a.getText();
    const opened = await a.importBytes(new TextEncoder().encode('.Title\nTitle = {没有声部}\n'), 'invalid.jpwabc');
    const preserved = a.getText() === previous && a._browserSaveHandle === target && !a.hasUnsavedChanges();
    a.undoEdit();
    return { opened, preserved, undoWorks: a.getText() === window.seed };
  });
  check('UI-OPEN-MISSING-VOICE', invalidImport, { opened: false, preserved: true, undoWorks: true });
  if (!invalidImport.opened) {
    await page.locator('.import-failure-overlay').getByRole('button', { name: '确定' }).click();
    const expectedOpenError = errors.findIndex(error => error.startsWith('JPW 导入失败 Error: JPW'));
    if (expectedOpenError >= 0) errors.splice(expectedOpenError, 1);
  }

  const phrase = await page.evaluate(async xml => {
    const a = window.__app; a.loadText(window.seed, 'audit.jpwabc');
    await a.importBytes(new TextEncoder().encode(xml), 'phrases.musicxml', { skipMusicXmlDialog: true });
    const orig = a.getText(); a.togglePhrase(); const phrase = a.getText(); a.togglePhrase();
    const clock = () => a._sourceNotes.filter(note => !note.grace).map(note => [note.note.number, note.chord.duration.toString(), note.note.lyrics.map(lyric => lyric.text).join('')]);
    const written = () => a.getText().replace(/^Title = .*$/m, 'Title = {编辑的曲名}');
    a.setText(written()); const expected = clock(), editedOriginal = a.getText(); a.togglePhrase();
    const first = a.getText(), titleKept = a.painter.score.title === '编辑的曲名';
    const notesAndLyricsKept = JSON.stringify(clock()) === JSON.stringify(expected);
    a.togglePhrase(); const exactReturn = a.getText() === editedOriginal;
    a.undoEdit(); const undo = a.getText() === first && a._phraseOn;
    a.redoEdit(); const redo = a.getText() === editedOriginal && !a._phraseOn;
    const lyricSource = editedOriginal.replace('词', '字');
    a.setText(lyricSource); const lyricClock = clock(); a.togglePhrase();
    const lyricRetained = a.getText().includes('字') && lyricClock[0][2] === '字' && JSON.stringify(clock()) === JSON.stringify(lyricClock);
    if (a._phraseOn) a.togglePhrase();
    const conflicts = [];
    for (const change of ['改音', '新增音', '删除音']) {
      const original = orig.replace(/^Title = .*$/m, 'Title = {编辑的曲名}');
      const altered = original.replace(/(\.Voice\n)(1- 2-)/, (_match, voice) => voice + ({ 改音: '7- 2-', 新增音: '1 3 2-', 删除音: '1---' })[change]);
      a.setText(altered); const liveNotes = clock(), model = JSON.stringify(liveNotes);
      const firstNotes = { 改音: ['7', '2'], 新增音: ['1', '3', '2'], 删除音: ['1', '1'] }[change];
      const correctEdit = liveNotes.length === ({ 改音: 13, 新增音: 14, 删除音: 12 })[change]
        && firstNotes.every((number, i) => liveNotes[i][0] === number);
      a.togglePhrase();
      conflicts.push(correctEdit && altered !== original && a.getText() === altered && JSON.stringify(clock()) === model
        && !a._phraseOn && /未切换.*\.Voice|\.Voice.*未切换/.test(document.getElementById('status')?.textContent ?? ''));
    }
    return { layoutsDiffer: orig !== phrase, thirteenNotesWithLyrics: expected.length === 13 && expected.every(note => note[2] === '词'),
      actualLayoutChanged: first === phrase.replace(/^Title = .*$/m, 'Title = {编辑的曲名}'), titleKept, notesAndLyricsKept, lyricRetained, exactReturn, undo, redo, conflicts };
  }, phraseXml);
  check('UI-PHRASE', phrase, { layoutsDiffer: true, thirteenNotesWithLyrics: true, actualLayoutChanged: true, titleKept: true,
    notesAndLyricsKept: true, lyricRetained: true, exactReturn: true, undo: true, redo: true, conflicts: [true, true, true] });

  const anchoredVerse = await page.evaluate(async xml => {
    const a = window.__app;
    a.loadText(window.seed, 'audit.jpwabc');
    await a.importBytes(new TextEncoder().encode(xml), 'anchored-verse.musicxml', { skipMusicXmlDialog: true });
    const original = a.getText();
    a.togglePhrase();
    const midBreak = /\$\(true\)\n4- \|/.test(a.getText());
    a.togglePhrase();
    const edited = original.trimEnd() + '\nW2@7,1:\n乙\n';
    a.setText(edited);
    const noteIndex = () => a._sourceNotes.findIndex(n => n.note.lyrics.some(lyric => lyric.text === '乙'));
    const before = noteIndex();
    a.togglePhrase();
    const result = { midBreak, before, after: noteIndex(), sourceKept: a.getText() === edited,
      conflict: !a._phraseOn && /未切换.*\.Words/.test(document.querySelector('#status').textContent) };
    a.undoEdit();
    return { ...result, undoEdit: a.getText() === original && !a._phraseOn };
  }, midMeasureXml);
  check('UI-PHRASE-EDITED-LYRIC-ANCHOR', anchoredVerse, { midBreak: true, before: 12, after: 12, sourceKept: true,
    conflict: true, undoEdit: true });

  const mixed = await page.evaluate(async xml => {
    const a = window.__app;
    a.loadText(window.seed, 'audit.jpwabc');
    await a.importBytes(new TextEncoder().encode(xml), 'mixed.musicxml', { skipMusicXmlDialog: true });
    await a.saveFile();
    await a.toggleMixed(); await a.toggleMixed();
    const painter = a._mixedPainter, load = painter.load.bind(painter);
    let release;
    painter.load = async source => { await new Promise(resolve => { release = resolve; }); await load(source); };
    const pending = a.toggleMixed().then(() => null, error => error.message);
    const opened = await a.importBytes(new TextEncoder().encode(window.seed), 'later.jpwabc');
    release(); const error = await pending;
    return { opened, error, title: a.painter.score.title, mode: a.mode, mixedPages: a.scorePane.querySelectorAll('.mixed-page').length };
  }, phraseXml);
  check('UI-OPEN-STALE-MIXED-RENDER', mixed, { opened: true, error: null, title: '审计甲', mode: 'jp', mixedPages: 0 });

  const sdk = await page.evaluate(async () => {
    const bundled = [...document.fonts].find(font => font.family === 'EditorBundledSDK');
    if (bundled) await bundled.load();
    return { registered: !!bundled, loaded: bundled?.status === 'loaded' };
  });
  check('UI-OPTIONAL-FONT', sdk, { registered: hasBundledSdk, loaded: hasBundledSdk });
  await page.evaluate(() => window.__app.loadText(window.seed, 'audit.jpwabc'));
  await page.locator('#btn-layout-style').click();
  const field = page.locator('#inspector-pane input[type=number]:visible').first();
  const value = Number(await field.inputValue()) + 1;
  await field.fill(String(value)); await field.dispatchEvent('change');
  await page.keyboard.press('Control+k'); await page.locator('#palette-command-example-piano').click();
  await page.waitForFunction(() => document.querySelector('.inspector-dirty-prompt') || !window.__app.getText().includes('审计甲'));
  const protectedDraft = await page.locator('.inspector-dirty-prompt').count() === 1;
  if (protectedDraft) await page.getByRole('button', { name: '继续编辑' }).click();
  check('UI-PALETTE-DRAFT', { prompted: protectedDraft, sourceKept: await page.evaluate(() => window.__app.getText() === window.seed),
    inputKept: protectedDraft && Number(await field.inputValue()) === value }, { prompted: true, sourceKept: true, inputKept: true });
  check('UI-RESOURCES', { errors, failedRequests }, { errors: [], failedRequests: [] });
  await page.close();
} finally {
  await browser.close(); site.close();
}
console.log(JSON.stringify({ browser: browser.version(), results }, null, 2));
if (results.some(result => !result.ok)) process.exitCode = 1;
