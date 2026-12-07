import * as esbuild from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

const watch = process.argv.includes("--watch");
await mkdir("dist", { recursive: true });
await copyFile("node_modules/typescript/LICENSE.txt", "dist/LICENSE.typescript.txt");

const context = await esbuild.context({
  entryPoints: {
    extension: "src/extension.ts",
    helper: "src/helper/main.ts",
    "schema-inspector": "src/platform/schemaInspector.ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outdir: "dist",
  // TypeScript probes this optional debug dependency; keep it out of the package.
  external: ["vscode", "source-map-support"],
  // Prefer each dependency's ESM build. jsonc-parser's "main" is a UMD wrapper
  // that does runtime require("./impl/format") against paths that do not exist
  // inside the bundle, which crashes the whole extension at load; its "module"
  // build uses static imports that bundle correctly.
  mainFields: ["module", "main"],
  sourcemap: true,
  sourcesContent: false,
  logLevel: "info",
});

if (watch) {
  await context.watch();
} else {
  await context.rebuild();
  await context.dispose();
}
