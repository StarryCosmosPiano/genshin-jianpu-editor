import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
const output = join(root, "artifacts/browser-lite");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const base = `Yuanqin.Editor_${version}_x64-browser-lite`;
const installer = resolve(process.argv[2] ?? join(output, base + "-setup.exe"));
const archive = join(output, base + "-portable.zip");
const installed7z = join(process.env.ProgramFiles || "", "7-Zip", "7z.exe");
const sevenZip = process.platform === "win32" && existsSync(installed7z) ? installed7z : "7z";

// Read the original payload without running the installer or rebuilding the executable.
function payload(name) {
  const bytes = execFileSync(sevenZip, ["e", "-so", "--", installer, name], {
    windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (!bytes.length) throw new Error(`Missing ${name} in ${installer}`);
  return bytes;
}
const launcher = payload("Yuanqin.Editor.Lite.exe");
const pe = launcher.readUInt32LE(0x3c);
if (launcher.toString("ascii", 0, 2) !== "MZ" || pe + 6 > launcher.length
    || launcher.readUInt32LE(pe) !== 0x4550 || launcher.readUInt16LE(pe + 4) !== 0x8664) {
  throw new Error("Expected a Windows x64 launcher in the lightweight installer.");
}
const notices = payload("ThirdPartyNotices.txt");
const readme = await readFile(join(source, "README.txt"));
const zipped = zipSync({ "Yuanqin.Editor.Lite.exe": launcher, "README.txt": readme, "ThirdPartyNotices.txt": notices }, { level: 9 });
await mkdir(output, { recursive: true });
const temporary = archive + "." + randomUUID() + ".tmp";
try {
  await writeFile(temporary, zipped, { flag: "wx" });
  await rename(temporary, archive);
} finally {
  if (existsSync(temporary)) await unlink(temporary);
}
console.log(`Built ${archive} (${zipped.length} bytes)`);
console.log(`Launcher SHA-256: ${createHash("sha256").update(launcher).digest("hex")}`);
