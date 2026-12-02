import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** PDF.js requests these fixed names relative to wasmUrl, including jbig2.wasm for CCITT Group 4. */
export function copyPdfjsCodecs(): Plugin {
  return {
    name: "copy-pdfjs-codecs",
    configResolved({ root, publicDir }) {
      if (!publicDir) return;
      const source = join(root, "node_modules", "pdfjs-dist", "wasm");
      const destination = join(publicDir, "redist", "pdfjs");
      // Vite indexes publicDir before configureServer and buildStart run.
      mkdirSync(destination, { recursive: true });
      for (const name of ["jbig2.wasm", "jbig2_nowasm_fallback.js", "openjpeg.wasm", "openjpeg_nowasm_fallback.js", "qcms_bg.wasm"]) {
        copyFileSync(join(source, name), join(destination, name));
      }
    },
  };
}
