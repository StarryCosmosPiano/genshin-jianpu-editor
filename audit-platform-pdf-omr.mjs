import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build, createServer } from "vite";
import { launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

// Two page objects refer to exactly the same image XObject. PDF.js promotes
// its object ID from the page pool to the document pool on the second page.
function scanPdf({ vectorOnly = false, single = false, fax = false } = {}) {
  const pixels = Buffer.alloc(96 * 64, 255);
  for (let y = 16; y < 32; y++) pixels.fill(0, y * 96 + 24, y * 96 + 72);
  // CCITT Group 4 strip from a 96×64 bilevel TIFF with the same black rectangle.
  const hex = (fax ? "26a078357fffffff205c2ffffffffffffffff1fffffffffffffffe002002" : pixels.toString("hex")) + ">";
  const imageFormat = fax
    ? "/ImageMask true /BitsPerComponent 1 /Filter [/ASCIIHexDecode /CCITTFaxDecode] /DecodeParms [null << /K -1 /Columns 96 /Rows 64 /BlackIs1 true >>]"
    : "/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode";
  const paint = vectorOnly ? "0 g 24 16 48 16 re f" : "q 96 0 0 64 0 0 cm /Scan Do Q";
  const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 64] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 6 0 R >>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    single ? "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" : "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", page, page,
    `<< /Type /XObject /Subtype /Image /Width 96 /Height 64 ${imageFormat} /Length ${hex.length} >>\nstream\n${hex}\nendstream`,
    `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return [...Buffer.from(pdf, "ascii")];
}

const root = resolve(process.argv[2] ?? ".");
const tempRoot = await realpath(tmpdir());
const cacheDir = await mkdtemp(join(tempRoot, "yuanqin-pdf-omr-"));
const base = "/pdf-audit/";
const codecs = [];
const codecNames = ["jbig2.wasm", "jbig2_nowasm_fallback.js", "openjpeg.wasm", "openjpeg_nowasm_fallback.js", "qcms_bg.wasm"];
async function checkCodecBytes(label, readBytes) {
  for (const name of codecNames) {
    const original = await readFile(join(root, "node_modules/pdfjs-dist/wasm", name));
    assert.ok(original.equals(await readBytes(name)), label + " returned different bytes for " + name);
  }
  console.log("PASS", label, "all 5 locked PDF.js codecs");
}
function firstRequest(instance, name) {
  const url = `http://127.0.0.1:${instance.httpServer.address().port}${base}redist/pdfjs/${name}`;
  return fetch(url).then(async response => {
    assert.equal(response.status, 200, url);
    return Buffer.from(await response.arrayBuffer());
  });
}
let server, browser;
try {
  server = await createServer({ root, base, configFile: resolve(root, "vite.config.ts"),
    cacheDir: join(cacheDir, "main-cache"), publicDir: join(cacheDir, "main-public"), logLevel: "error",
    plugins: [{ name: "audit-observe-pdf-codecs", configureServer(instance) {
      instance.middlewares.use((request, response, next) => {
        const path = request.url.split("?")[0];
        if (path.includes("/redist/pdfjs/")) response.on("finish", () => codecs.push([path, response.statusCode]));
        next();
      });
    } }],
    optimizeDeps: { include: ["pdfjs-dist"], noDiscovery: true },
    server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null,
      fs: { allow: [root, await realpath(join(root, "node_modules")), cacheDir] } },
  });
  await server.listen();
  browser = await launchSaveCheckBrowser();
  const page = await browser.newPage();
  const diagnostics = [];
  page.on("console", message => {
    if (["warning", "error"].includes(message.type()) || message.text().startsWith("Warning:")) diagnostics.push(message.text());
  });
  page.on("pageerror", error => diagnostics.push(error.message));
  await page.addInitScript(base => {
    window.decodeModule = base + "src/omr/decode.ts";
    window.pdfWorkers = { started: 0, stopped: 0 };
    const BrowserWorker = window.Worker;
    window.Worker = class extends BrowserWorker {
      constructor(...args) { super(...args); window.pdfWorkers.started++; }
      terminate() { window.pdfWorkers.stopped++; super.terminate(); }
    };
  }, base);
  await page.route("**/audit-pdf.html", route => route.fulfill({ contentType: "text/html", body: "<title>PDF OMR</title>" }));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${base}audit-pdf.html`);
  const input = scanPdf();
  const vector = await page.evaluate(async bytes => {
    const { openRecognitionPdf } = await import(window.decodeModule);
    const doc = await openRecognitionPdf(new Uint8Array(bytes));
    try {
      const { w, h, data } = await doc.decodePage(1);
      return { w, h, ink: data.includes(1), paper: data.includes(0) };
    } finally { await doc.dispose(); }
  }, scanPdf({ vectorOnly: true }));
  assert.deepEqual(vector, { w: 2000, h: 1333, ink: true, paper: true });
  console.log("PASS vector-only raster fallback", vector);

  const lifetime = await page.evaluate(async bytes => {
    const { decodeToBinary } = await import(window.decodeModule);
    const copy = new Uint8Array(bytes);
    await decodeToBinary(copy, "application/pdf");
    return { ...window.pdfWorkers, inputPreserved: copy.length === bytes.length && copy.every((v, i) => v === bytes[i]) };
  }, scanPdf({ single: true }));
  console.log("Worker lifecycle after vector and single-scan documents", lifetime);
  const results = await page.evaluate(async bytes => {
    const { openRecognitionPdf } = await import(window.decodeModule);
    const doc = await openRecognitionPdf(new Uint8Array(bytes));
    const pages = [];
    try {
      for (let i = 1; i <= doc.pageCount; i++) {
        const { w, h, data } = await Promise.race([doc.decodePage(i),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out decoding shared scan on page ${i}`)), 30000))]);
        pages.push({ w, h, ink: data.reduce((count, pixel) => count + pixel, 0) });
      }
      return pages;
    } finally { await doc.dispose(); }
  }, input);
  const expected = { w: 96, h: 64, ink: 48 * 16 };
  assert.deepEqual(results, [expected, expected]);
  console.log("PASS page-by-page shared scan", results);
  const joined = await page.evaluate(async bytes => {
    const { decodeToBinary } = await import(window.decodeModule);
    const { w, h, data } = await Promise.race([decodeToBinary(new Uint8Array(bytes), "application/pdf"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out decoding the joined PDF")), 30000))]);
    return { w, h, ink: data.reduce((count, pixel) => count + pixel, 0) };
  }, input);
  assert.deepEqual(joined, { w: 96, h: 128, ink: 2 * 48 * 16 });
  console.log("PASS desktop joined shared scan", joined);
  assert.ok(lifetime.started > 0 && lifetime.started === lifetime.stopped);
  assert.ok(lifetime.inputPreserved);

  const fax = await page.evaluate(async bytes => {
    const { decodeToBinary } = await import(window.decodeModule);
    const { w, h, data } = await decodeToBinary(new Uint8Array(bytes), "application/pdf");
    const exact = data.every((pixel, i) => {
      const x = i % w, y = Math.floor(i / w);
      return pixel === Number(x >= 24 && x < 72 && y >= 16 && y < 32);
    });
    return { w, h, exact };
  }, scanPdf({ fax: true, single: true }));
  assert.deepEqual(fax, { w: 96, h: 64, exact: true }, JSON.stringify({ fax, codecs, diagnostics }));
  assert.ok(codecs.some(([path, status]) => path === base + "redist/pdfjs/jbig2.wasm" && status === 200));
  assert.ok(!codecs.some(([path, status]) => path.includes("fallback") || status !== 200));
  console.log("PASS actual CCITT Group 4 ImageMask, all 6,144 pixels and packaged WASM", codecs);

  const failed = await page.evaluate(async () => {
    const { openRecognitionPdf } = await import(window.decodeModule);
    try { await openRecognitionPdf(new TextEncoder().encode("%PDF-1.4\n%%EOF")); }
    catch { return { ...window.pdfWorkers }; }
    throw new Error("Expected invalid PDF to be rejected");
  });
  assert.equal(failed.started, failed.stopped);
  console.log("PASS successful and rejected documents released all workers; input bytes retained", failed);
  await checkCodecBytes("main dev cold start", name => firstRequest(server, name));
  await browser.close();
  browser = undefined;
  await server.close();
  server = undefined;

  const output = join(cacheDir, "dist");
  await build({ root, base, configFile: resolve(root, "vite.config.ts"), logLevel: "error",
    publicDir: join(cacheDir, "build-public"), cacheDir: join(cacheDir, "build-cache"),
    build: { outDir: output, emptyOutDir: false, rollupOptions: { input: resolve(root, "src/omr/preprocess.ts") } },
  });
  await checkCodecBytes("cold build", file => readFile(join(output, "redist/pdfjs", file)));
} finally {
  await browser?.close();
  await server?.close();
  const target = await realpath(cacheDir);
  assert.equal(target, cacheDir);
  assert.equal(dirname(target), tempRoot);
  const entries = await readdir(target, { recursive: true, withFileTypes: true });
  assert.ok(entries.every(entry => !entry.isSymbolicLink()), "Unexpected link in the temporary Vite directory");
  await rm(target, { recursive: true });
}
