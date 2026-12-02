import { defineConfig } from "vite";
import { copyPdfjsCodecs } from "./scripts/vite-pdfjs-codecs";
import { ignoreEditorOutput } from "./scripts/vite-watch";
import { browserLiteAssets } from "./scripts/vite-browser-lite";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// GitHub Pages 项目页部署在子路径下（BASE_PATH=/genshin-jianpu-editor/）。Tauri 桌面构建
// 不设此 env，base 保持 "/"，桌面包资源解析不受影响。
// @ts-expect-error process is a nodejs global
const base = process.env.BASE_PATH || "/";

// https://vite.dev/config/
const localBrowserModes = new Set(["browser-lite", "browser-cmd"]);
export default defineConfig(({ mode }) => ({
  base: localBrowserModes.has(mode) ? "/" : base,
  define: { __BROWSER_LITE__: localBrowserModes.has(mode), __BROWSER_CMD__: mode === "browser-cmd" },
  plugins: [localBrowserModes.has(mode) ? browserLiteAssets() : copyPdfjsCodecs(), ignoreEditorOutput()],
  build: localBrowserModes.has(mode) ? {
    outDir: mode === "browser-cmd" ? "artifacts/browser-lite/cmd-site" : "artifacts/browser-lite/site",
    copyPublicDir: false,
  } : {},

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    // 跨源隔离：让 onnxruntime-web 拿到 SharedArrayBuffer 以开 wasm 多线程（OMR rec 推理 ~2x）。
    // 全站资源同源，COEP require-corp 无副作用。多线程初始化带超时回退，开不起来会自动退单线程。
    // 注意：生产 GitHub Pages 无法设响应头 → 那里非隔离，desiredThreads 自动返回 1（仍享数字批量加速）。
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
  },
}));
