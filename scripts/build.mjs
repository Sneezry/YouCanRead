import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const publicDir = path.join(rootDir, "public");
const watchMode = process.argv.includes("--watch");

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function cleanAndCopyStatic() {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });
  copyDir(publicDir, distDir);
}

async function buildWithBun() {
  const bundles = [
    { entry: "src/background/index.ts", name: "background.js", format: "esm" },
    { entry: "src/options/index.ts", name: "options.js", format: "esm" },
    { entry: "src/glossary/index.ts", name: "glossary.js", format: "esm" },
    { entry: "src/cache/index.ts", name: "cache.js", format: "esm" },
    { entry: "src/usage/index.ts", name: "usage.js", format: "esm" },
    { entry: "src/popup/index.ts", name: "popup.js", format: "esm" },
    { entry: "src/offscreen/translationSound.ts", name: "translation-sound.js", format: "esm" },
    { entry: "src/content/index.ts", name: "content.js", format: "iife" }
  ];

  for (const bundle of bundles) {
    const result = await Bun.build({
      entrypoints: [path.join(rootDir, bundle.entry)],
      outdir: distDir,
      naming: bundle.name,
      target: "browser",
      format: bundle.format,
      sourcemap: "none",
      minify: false
    });
    if (!result.success) {
      for (const log of result.logs) {
        console.error(log);
      }
      throw new Error(`Bun build failed for ${bundle.entry}`);
    }
  }
  console.log("Built YouCanRead extension to dist/ (via Bun)");
}

async function buildWithEsbuild() {
  const esbuild = await import("esbuild");
  const commonOptions = {
    bundle: true,
    sourcemap: false,
    target: "chrome120",
    logLevel: "info",
    define: {
      "process.env.NODE_ENV": '"production"'
    }
  };

  const builds = [
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/background/index.ts")],
      outfile: path.join(distDir, "background.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/content/index.ts")],
      outfile: path.join(distDir, "content.js"),
      format: "iife"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/options/index.ts")],
      outfile: path.join(distDir, "options.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/glossary/index.ts")],
      outfile: path.join(distDir, "glossary.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/cache/index.ts")],
      outfile: path.join(distDir, "cache.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/usage/index.ts")],
      outfile: path.join(distDir, "usage.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/popup/index.ts")],
      outfile: path.join(distDir, "popup.js"),
      format: "esm"
    },
    {
      ...commonOptions,
      entryPoints: [path.join(rootDir, "src/offscreen/translationSound.ts")],
      outfile: path.join(distDir, "translation-sound.js"),
      format: "esm"
    }
  ];

  if (watchMode) {
    const contexts = await Promise.all(builds.map((opts) => esbuild.context(opts)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log("Watching for changes...");
  } else {
    await Promise.all(builds.map((opts) => esbuild.build(opts)));
    console.log("Built YouCanRead extension to dist/ (via esbuild)");
  }
}

cleanAndCopyStatic();

if (typeof globalThis.Bun !== "undefined" && !watchMode) {
  await buildWithBun();
} else {
  await buildWithEsbuild();
}
