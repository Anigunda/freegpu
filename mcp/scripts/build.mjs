import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const entryPoint = path.join(repoRoot, "mcp", "src", "cli.ts");
const outfile = path.join(repoRoot, "mcp", "dist", "cli.cjs");

mkdirSync(path.dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: [entryPoint],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  minify: true,
  keepNames: true,
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    js: "#!/usr/bin/env node",
  },
});

chmodSync(outfile, 0o755);
console.error(`[build:mcp] built ${outfile}`);
