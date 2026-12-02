import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
const output = join(root, "artifacts/browser-lite");
const site = join(output, "site");
const build = join(output, "build");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (process.platform !== "win32" || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error("Use the Windows x64 MSVC developer shell and a numeric application version.");
}

async function siteFiles(directory, prefix = "") {
  const files = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const name = `${prefix}/${item.name}`;
    if (item.isDirectory()) files.push(...await siteFiles(join(directory, item.name), name));
    else if (item.isFile()) files.push(name);
    else throw new Error(`Unexpected asset type: ${name}`);
  }
  return files;
}

const files = (await siteFiles(site)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
for (const name of files) {
  if (/\.(?:wasm|onnx|sf2|dll|exe|map)$|SDK_SC_Web|pdf\.worker|tesseract|\/redist\/(?:ort|pdfjs|ocr)\//i.test(name)) {
    throw new Error(`Unexpected asset in lightweight build: ${name}`);
  }
}
const index = await readFile(join(site, "index.html"), "utf8");
const entry = /<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/.exec(index)?.[1];
for (const required of [entry, "/ThirdPartyNotices.txt", "/redist/Bravura.woff2", "/redist/bravura_metadata.json"]) {
  if (!required || !files.includes(required)) throw new Error("Incomplete local browser build");
}
await mkdir(build, { recursive: true });
const hash = createHash("sha256").update(version).update(await readFile(join(source, "launcher.rs")));
const rows = [];
for (const name of files) {
  const path = join(site, name.slice(1));
  const bytes = await readFile(path);
  hash.update(name).update("\0").update(createHash("sha256").update(bytes).digest());
  rows.push(`    (${JSON.stringify(name)}, include_bytes!(${JSON.stringify(path)})),`);
}
const assets = join(build, "assets.rs");
await writeFile(assets, ["static ASSETS: &[(&str, &[u8])] = &[", ...rows, "];", ""].join("\n"));
const buildId = version + "-" + hash.digest("hex").slice(0, 16);

const icon = join(root, "src-tauri/icons/icon.ico");
const resource = join(build, "launcher.rc");
const object = join(build, "launcher.res");
const tuple = version.replaceAll(".", ",") + ",0";
await writeFile(resource, `#pragma code_page(65001)
1 ICON "${icon.replaceAll("\\", "/")}"
1 VERSIONINFO
 FILEVERSION ${tuple}
 PRODUCTVERSION ${tuple}
 FILEOS 0x40004
 FILETYPE 1
 BEGIN
  BLOCK "StringFileInfo" BEGIN
   BLOCK "080404b0" BEGIN
    VALUE "FileDescription", "原琴助手编辑器 · 浏览器轻量版"
    VALUE "FileVersion", "${version}"
    VALUE "ProductName", "原琴助手编辑器"
    VALUE "ProductVersion", "${version}"
    VALUE "OriginalFilename", "Yuanqin.Editor.Lite.exe"
   END
  END
  BLOCK "VarFileInfo" BEGIN
   VALUE "Translation", 0x0804, 1200
  END
 END
`);
// rc.exe reads its output filename separately from its input filename.
execFileSync("rc.exe", ["/nologo", "/fo", object, resource], { stdio: "inherit" });
execFileSync("rustc", ["--edition=2021", "--target", "x86_64-pc-windows-msvc",
  "-C", "opt-level=z", "-C", "strip=symbols", "-C", "target-feature=+crt-static",
  "-C", "link-arg=" + object, join(source, "launcher.rs"), "-o", join(build, "Yuanqin.Editor.Lite.exe")],
  { stdio: "inherit", env: { ...process.env, YUANQIN_LITE_BUILD: buildId, YUANQIN_LITE_ASSETS: assets } });
const installer = join(output, `Yuanqin.Editor_${version}_x64-browser-lite-setup.exe`);
execFileSync(process.env.MAKENSIS || "makensis.exe", ["/V2", "/INPUTCHARSET", "UTF8",
  "/DAPP_VERSION=" + version, "/DBUILD_DIR=" + build, "/DSITE_DIR=" + site, "/DICON_FILE=" + icon,
  "/DOUTPUT_FILE=" + installer, join(source, "setup.nsi")], { stdio: "inherit" });
console.log(`Built ${installer} (${files.length} embedded files, ${buildId})`);
