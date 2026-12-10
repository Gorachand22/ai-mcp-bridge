import * as fs from "node:fs";
import * as path from "node:path";
import { build } from "esbuild";

const rootDir = process.cwd();
const outDir = path.join(rootDir, "extension", "dist");

fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(rootDir, "src", "extension", "extension.ts")],
  outfile: path.join(outDir, "extension.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: true,
  minify: true,
  keepNames: true,
  logLevel: "info",
});

// Copy TypeScript lib.*.d.ts files alongside bundle so standalone TS LSP works inside VSIX
const tsLibDir = path.join(rootDir, "node_modules", "typescript", "lib");
for (const file of fs.readdirSync(tsLibDir)) {
  if (file.startsWith("lib.") && file.endsWith(".d.ts")) {
    fs.copyFileSync(path.join(tsLibDir, file), path.join(outDir, file));
  }
}
console.log("Bundled extension to", outDir);
