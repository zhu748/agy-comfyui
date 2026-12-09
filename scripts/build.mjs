import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const uiOutDir = path.join(distDir, "ui");
const testDistDir = path.join(rootDir, ".test-dist");

fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(uiOutDir, { recursive: true });
fs.mkdirSync(testDistDir, { recursive: true });

const nodeBanner = {
  js: "import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);",
};

async function collectTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "ui") continue;
      out.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

async function buildNodeTargets() {
  const targets = [
    { entry: "src/mcp/server.ts", outfile: "dist/mcp-server.mjs" },
    { entry: "src/sidecar/main.ts", outfile: "dist/sidecar.mjs" },
    { entry: "src/hooks/main.ts", outfile: "dist/hook.mjs" },
  ];

  const libEntries = await collectTsFiles(path.join(rootDir, "src"));

  await Promise.all([
    ...targets.map((t) =>
      esbuild.build({
        entryPoints: [path.join(rootDir, t.entry)],
        outfile: path.join(rootDir, t.outfile),
        bundle: true,
        platform: "node",
        target: "node22",
        format: "esm",
        minify: false,
        sourcemap: false,
        external: ["bufferutil", "utf-8-validate"],
        banner: nodeBanner,
        logLevel: "warning",
      }),
    ),
    esbuild.build({
      entryPoints: libEntries,
      outbase: path.join(rootDir, "src"),
      outdir: testDistDir,
      bundle: false,
      platform: "node",
      target: "node22",
      format: "esm",
      logLevel: "warning",
    }),
  ]);
}

async function buildUiSingleHtml(entryRel, outName, title) {
  const tempDir = path.join(distDir, ".ui-tmp", path.basename(outName, ".html"));
  fs.mkdirSync(tempDir, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(rootDir, entryRel)],
    outdir: tempDir,
    entryNames: "app",
    bundle: true,
    platform: "browser",
    target: ["es2020"],
    format: "iife",
    minify: true,
    jsx: "automatic",
    jsxImportSource: "preact",
    loader: { ".css": "css" },
    logLevel: "warning",
  });

  const jsCode = fs.readFileSync(path.join(tempDir, "app.js"), "utf8");
  const cssPath = path.join(tempDir, "app.css");
  const cssCode = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>${cssCode}</style>
</head>
<body>
  <script>${jsCode.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;

  const outFile = path.join(uiOutDir, outName);
  fs.writeFileSync(outFile, html, "utf8");
  return outFile;
}

async function main() {
  await buildNodeTargets();
  await esbuild.build({
    entryPoints: ["configure","hook"].map(n => path.join(rootDir,"src/scoped",n+".ts")),
    outdir: path.join(distDir,"scoped"), outExtension:{".js":".mjs"},
    platform:"node",target:"node22",format:"esm",bundle:true,external:["bufferutil","utf-8-validate"],
    minifySyntax:true,legalComments:"eof",banner:nodeBanner,logLevel:"warning"
  });

  const studioHtml = await buildUiSingleHtml("src/ui/studio.tsx", "studio.html", "ComfyUI Studio");
  const cardHtml = await buildUiSingleHtml("src/ui/inline-card.tsx", "inline-card.html", "ComfyUI Task Card");
  fs.rmSync(path.join(distDir, ".ui-tmp"), { recursive: true, force: true });

  console.log("Built bundles successfully:");
  for (const rel of [
    "dist/mcp-server.mjs",
    "dist/sidecar.mjs",
    "dist/hook.mjs",
    path.relative(rootDir, studioHtml),
    path.relative(rootDir, cardHtml),
  ]) {
    const stat = fs.statSync(path.join(rootDir, rel));
    console.log(`  - ${rel} (${(stat.size / 1024).toFixed(1)} KB)`);
  }
}

await main();
