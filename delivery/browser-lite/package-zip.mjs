import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
const output = join(root, "artifacts/browser-lite");
const site = join(output, "cmd-site");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const archive = join(output, `Yuanqin.Editor_${version}_x64-browser-lite-portable.zip`);
const fontPath = "soundfonts/Windsong-Lyre.sf2";
const fontHash = "cb43d3224177d4a68b60a2b2af4a440d8a4dae02628027c80097c25e97dd96a2";
const fontSource = process.argv[2] ?? join(root, "src/assets/soundfonts/风物琴（全音域短延音）.sf2");
const input = await readFile(fontSource);
const font = extname(fontSource).toLowerCase() === ".zip"
  ? unzipSync(input, { filter: entry => entry.name === "site/" + fontPath && entry.originalSize === 11845498 })["site/" + fontPath]
  : input;
if (!font || createHash("sha256").update(font).digest("hex") !== fontHash) {
  throw new Error("Expected the original 风物琴（全音域短延音） SoundFont (Windsong Lyre).");
}

const mime = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8", ".mid": "audio/midi", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".otf": "font/otf", ".woff2": "font/woff2", ".sf2": "application/octet-stream",
};
const files = {};
const routes = [];
const hash = createHash("sha256");
function addPageAsset(name, bytes) {
  const type = mime[extname(name).toLowerCase()];
  if (!type || /SDK_SC_Web|tesseract|pdf\.worker|(?:^|\/)(?:ort|pdfjs|ocr)\//i.test(name)
      || (/\.sf2$/i.test(name) && name !== fontPath)) throw new Error(`Unexpected CMD asset: ${name}`);
  files["site/" + name] = bytes;
  routes.push({ name, mime: type });
  hash.update(name).update("\0").update(createHash("sha256").update(bytes).digest());
}
async function collectSite(relative = "") {
  const entries = await readdir(join(site, relative), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) {
    const name = relative + entry.name;
    if (entry.isDirectory()) await collectSite(name + "/");
    else if (entry.isFile()) addPageAsset(name, await readFile(join(site, name)));
    else throw new Error(`Unexpected filesystem entry: ${name}`);
  }
}
await collectSite();
for (const name of ["index.html", "redist/Bravura.woff2", "redist/bravura_metadata.json", "ThirdPartyNotices.txt"]) {
  if (!files["site/" + name]) throw new Error(`Incomplete CMD site: ${name}`);
}
addPageAsset(fontPath, font);
const launcher = (await readFile(join(source, "start-cmd.cmd"), "utf8")).replace(/\r?\n/g, "\r\n");
files["启动原琴助手.cmd"] = Buffer.from(launcher, "ascii");
files["使用说明.txt"] = await readFile(join(source, "README-cmd.txt"));
const build = version + "-" + hash.update(launcher).digest("hex").slice(0, 16);
const messages = {
  title: "原琴助手编辑器 · 风物琴 CMD 版",
  running: "请保留此窗口。使用完毕先保存乐谱，再关闭此窗口或按 Ctrl+C 退出服务。",
  busy: "本机端口 17863 正在使用。如果旧版轻量服务仍在运行，请先保存乐谱并退出旧服务。",
};
files["site-files.json"] = Buffer.from(JSON.stringify({ build, files: routes, messages }));
await mkdir(output, { recursive: true });
const temporary = archive + "." + randomUUID() + ".tmp";
try {
  await writeFile(temporary, zipSync(files, { level: 9 }), { flag: "wx" });
  await rename(temporary, archive);
} finally { if (existsSync(temporary)) await unlink(temporary); }
console.log(`Built ${archive} (${build}); Windsong Lyre SHA-256: ${fontHash}`);
