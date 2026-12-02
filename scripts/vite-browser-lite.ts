import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** Only the notation fonts, app images and local HTML dependencies travel with Lite. */
export function browserLiteAssets(): Plugin {
  const files = [
    "coi-serviceworker.js", "favicon.ico", "favicon.svg", "manifest.webmanifest",
    "yuanqin-logo.png", "redist/Bravura.otf", "redist/Bravura.woff2",
    "redist/bravura_metadata.json", "redist/vexflow-LICENSE.txt",
  ];
  let publicDir = "";
  return {
    name: "local-browser-edition",
    enforce: "pre",
    configResolved(config) { publicDir = config.publicDir; },
    resolveId(source) {
      if (/^\.\.?\/omr(?:\/mobile-recognize)?$/.test(source)) return resolve("src/omr/browser-lite.ts");
      if (/\/(?:SDK_SC_Web\.woff2|[^/]+\.sf2)\?url(?:&|$)/i.test(source)) return "\0lite-optional-asset";
    },
    load(id) { if (id === "\0lite-optional-asset") return 'export default "";'; },
    generateBundle(_options, bundle) {
      const packages = new Set<string>();
      for (const entry of Object.values(bundle)) {
        if (entry.type !== "chunk") continue;
        for (const id of entry.moduleIds) {
          const path = id.replaceAll("\\", "/").replace(/^\0/, "");
          const match = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/?]+))\//.exec(path);
          if (!match) continue;
          if (/^(?:onnxruntime(?:-web|-common)?|pdfjs-dist|tesseract\.js(?:-core)?)$/.test(match[2])) {
            this.error(`Recognition dependency in browser-lite bundle: ${match[2]}`);
          }
          packages.add(match[1]);
        }
      }
      const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md", "delivery/licenses/Bravura-OFL.txt", "delivery/licenses/ANTLR4-BSD.txt"]
        .map(name => readFileSync(resolve(name), "utf8"));
      for (const dir of [...packages].sort()) {
        const pkg = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));
        notices.push(`${pkg.name} ${pkg.version} (${pkg.license ?? "see license below"})`);
        if (pkg.author) notices.push(typeof pkg.author === "string" ? pkg.author : pkg.author.name);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && /^(?:licen[cs]e|copying|notice)(?:$|[._-])/i.test(entry.name)) {
            notices.push(readFileSync(resolve(dir, entry.name), "utf8"));
          }
        }
      }
      this.emitFile({ type: "asset", fileName: "ThirdPartyNotices.txt", source: notices.join("\n\n") });
      for (const fileName of files) this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(publicDir, fileName)) });
    },
  };
}
