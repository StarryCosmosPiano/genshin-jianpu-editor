import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, normalizePath } from "vite";
import { launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

const project = resolve(process.argv[2] ?? ".");
const outputFiles = ["dist/index.html", "artifacts/report.html",
  "test-results/result.html", "tmp/preview.html", "src-tauri/target/generated.html"];
const modules = { shared: "src/live.js", workspace: "src/ui/workspace/live.js" };
const moduleSource = (name, revision) =>
  `window.revisions ??= {}; window.revisions.${name} = ${revision}; if (import.meta.hot) import.meta.hot.accept();\n`;
const html = title => `<!doctype html><h1>${title}</h1>
  <script type="module" src="/src/live.js"></script><script type="module" src="/src/ui/workspace/live.js"></script>`;

async function checkWatcher(browser, root, name, entry, config) {
  for (const file of [...outputFiles, ...Object.values(modules), "index.html"]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
  }
  await Promise.all(outputFiles.map(file => writeFile(join(root, file), html("first output"))));
  await Promise.all(Object.entries(modules).map(([key, file]) => writeFile(join(root, file), moduleSource(key, 1))));
  await writeFile(join(root, "index.html"), html("original"));
  const server = await createServer({ root, configFile: resolve(project, config), publicDir: false,
    base: "/", cacheDir: join(root, "node_modules/.vite"), optimizeDeps: { noDiscovery: true }, logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false },
  });
  let page;
  try {
    const generated = new Set(outputFiles.flatMap(file => [file, normalizePath(join(dirname(file), "new.html"))]));
    const watchedOutput = [];
    server.watcher.on("all", (event, file) => {
      const path = normalizePath(relative(root, file));
      if (generated.has(path)) watchedOutput.push({ event, path });
    });
    await server.listen();
    page = await browser.newPage();
    const messages = [];
    page.on("websocket", socket => socket.on("framereceived", ({ payload }) => {
      try { messages.push(JSON.parse(String(payload))); } catch { /* non-JSON protocol frame */ }
    }));
    const address = `http://127.0.0.1:${server.httpServer.address().port}`;
    await page.goto(address + "/" + entry);
    await page.waitForFunction(() => window.revisions?.shared === 1 && window.revisions?.workspace === 1);
    const deadline = Date.now() + 15_000;
    while (!messages.some(packet => packet.type === "connected")) {
      if (Date.now() >= deadline) throw new Error(name + " HMR client did not connect");
      await delay(20);
    }
    await page.evaluate(() => { window.editorDraft = "unsaved fixture"; });
    messages.length = 0;
    watchedOutput.length = 0;
    await Promise.all([...generated].map(file => writeFile(join(root, file), html("new output"))));
    for (const [key, file] of Object.entries(modules)) await writeFile(join(root, file), moduleSource(key, 2));
    await page.waitForFunction(() => window.revisions?.shared === 2 && window.revisions?.workspace === 2);
    await delay(350); // Allow the watcher's batched file events to arrive.
    const reloads = messages.filter(packet => packet.type === "full-reload").map(packet => packet.path);
    const updates = [...new Set(messages.filter(packet => packet.type === "update")
      .flatMap(packet => packet.updates.map(update => update.acceptedPath)))].sort();
    const draft = await page.evaluate(() => window.editorDraft);
    console.log(JSON.stringify({ name, generatedFiles: generated.size, watchedOutput, reloads, updates, draft }));
    assert.deepEqual(watchedOutput, [], name + " watched generated HTML");
    assert.deepEqual(reloads, [], name + " sent an editor reload for generated files");
    assert.equal(draft, "unsaved fixture");
    assert.deepEqual(updates, ["/src/live.js", "/src/ui/workspace/live.js"]);

    messages.length = 0;
    await writeFile(join(root, entry), html("real HTML update"));
    await page.getByRole("heading", { name: "real HTML update" }).waitFor();
    assert.ok(messages.some(packet => packet.type === "full-reload"), name + " missed the actual HTML change");
    console.log("PASS", name, "kept the draft and applied HMR to both source modules; actual entry HTML still reloads");
  } finally {
    await page?.close();
    await server.close();
  }
}

const temporaryRoot = await realpath(tmpdir());
const scratch = await mkdtemp(join(temporaryRoot, "yuanqin-hmr-audit-"));
let browser;
try {
  browser = await launchSaveCheckBrowser();
  // Such a checkout still needs source HMR even when one of its ancestors is named artifacts.
  await checkWatcher(browser, join(scratch, "artifacts", "editor"), "editor", "index.html", "vite.config.ts");
} finally {
  await browser?.close();
  const target = await realpath(scratch);
  assert.equal(target, scratch);
  assert.equal(dirname(target), temporaryRoot);
  assert.ok((await readdir(target, { recursive: true, withFileTypes: true })).every(entry => !entry.isSymbolicLink()));
  await rm(target, { recursive: true });
}
