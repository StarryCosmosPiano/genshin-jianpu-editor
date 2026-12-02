import { relative, resolve } from "node:path";
import { normalizePath, type Plugin } from "vite";

/** Build output or check artifacts can contain HTML. Watching them can send a page reload to an open editor. */
export function ignoreEditorOutput(): Plugin {
  return {
    name: "ignore-editor-output",
    apply: "serve",
    config(config) {
      if (config.server?.watch === null) return;
      const root = resolve(config.root ?? ".");
      const directories = ["dist", "artifacts", "test-results", "tmp", "src-tauri"];
      const ignored = (file: string) => {
        const name = normalizePath(relative(root, resolve(root, file)));
        return directories.some(directory => name === directory || name.startsWith(directory + "/"));
      };
      return { server: { watch: { ignored: [ignored] } } };
    },
  };
}
