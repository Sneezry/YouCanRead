import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, "../public/icons");
const svgPath = path.join(iconsDir, "logo.svg");
const SIZES = [16, 32, 48, 128];

if (!fs.existsSync(svgPath)) {
  throw new Error(`SVG source of truth not found at ${svgPath}`);
}

const svgSource = fs.readFileSync(svgPath, "utf8");

function findCommand(cmd) {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    const out = execFileSync(probe, [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const first = out.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first ? first.trim() : null;
  } catch {
    return null;
  }
}

function findBrowserExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA
    ].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
      );
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else {
    for (const bin of [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
      "brave-browser"
    ]) {
      const resolved = findCommand(bin);
      if (resolved) candidates.push(resolved);
    }
  }

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function injectSvgDimensions(svg, size) {
  return svg.replace(/<svg\b([^>]*)>/i, (_match, attrs) => {
    const cleaned = attrs.replace(/\s+(?:width|height)\s*=\s*["'][^"']*["']/gi, "");
    return `<svg${cleaned} width="${size}" height="${size}">`;
  });
}

function validatePng(buffer, expectedSize) {
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(pngSig)) {
    throw new Error(`Invalid PNG output for ${expectedSize}x${expectedSize}`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width !== expectedSize || height !== expectedSize) {
    throw new Error(`Unexpected PNG dimensions: got ${width}x${height}, expected ${expectedSize}x${expectedSize}`);
  }
}

function rasterizeWithBrowser(browserPath, svg, sizes) {
  const entries = sizes.map((size) => ({
    size,
    dataUri: `data:image/svg+xml;base64,${Buffer.from(injectSvgDimensions(svg, size), "utf8").toString("base64")}`
  }));

  const html = `<!doctype html>
<html>
<body>
<pre id="ycr-out"></pre>
<script>
const entries = ${JSON.stringify(entries)};
Promise.all(entries.map(({ size, dataUri }) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    resolve([size, canvas.toDataURL("image/png").split(",")[1]]);
  };
  img.onerror = () => reject(new Error("Failed to decode SVG at size " + size));
  img.src = dataUri;
}))).then((pairs) => {
  const result = Object.fromEntries(pairs);
  document.getElementById("ycr-out").textContent = JSON.stringify(result);
}).catch((err) => {
  document.getElementById("ycr-out").textContent = "ERROR:" + err.message;
});
</script>
</body>
</html>`;

  const tmpHtml = path.join(os.tmpdir(), `ycr-icons-${process.pid}-${Date.now()}.html`);
  fs.writeFileSync(tmpHtml, html, "utf8");
  try {
    const fileUrl = `file:///${tmpHtml.replace(/\\/g, "/")}`;
    const dom = execFileSync(
      browserPath,
      ["--headless=new", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=5000", "--dump-dom", fileUrl],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }
    );
    const match = dom.match(/<pre id="ycr-out">([\s\S]*?)<\/pre>/);
    if (!match || !match[1].startsWith("{")) {
      throw new Error(`Browser rasterization failed: ${match ? match[1] : "no output captured"}`);
    }
    const decoded = JSON.parse(match[1]);
    return Object.fromEntries(
      sizes.map((size) => {
        const png = Buffer.from(decoded[String(size)], "base64");
        validatePng(png, size);
        return [size, png];
      })
    );
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }
}

function rasterizeWithCliFallback(sizes) {
  const resvg = findCommand("resvg");
  if (resvg) {
    return Object.fromEntries(
      sizes.map((size) => {
        const out = path.join(os.tmpdir(), `ycr-resvg-${process.pid}-${size}.png`);
        try {
          execFileSync(resvg, ["-w", String(size), "-h", String(size), svgPath, out], { stdio: "ignore" });
          const png = fs.readFileSync(out);
          validatePng(png, size);
          return [size, png];
        } finally {
          fs.rmSync(out, { force: true });
        }
      })
    );
  }

  const rsvgConvert = findCommand("rsvg-convert");
  if (rsvgConvert) {
    return Object.fromEntries(
      sizes.map((size) => {
        const png = execFileSync(rsvgConvert, ["-w", String(size), "-h", String(size), svgPath], {
          maxBuffer: 10 * 1024 * 1024
        });
        validatePng(png, size);
        return [size, png];
      })
    );
  }

  return null;
}

fs.mkdirSync(iconsDir, { recursive: true });

const browser = findBrowserExecutable();
const pngMap = browser ? rasterizeWithBrowser(browser, svgSource, SIZES) : rasterizeWithCliFallback(SIZES);

if (!pngMap) {
  throw new Error(
    "No SVG rasterizer found. Install Chrome/Edge (or set CHROME_PATH), or install resvg/rsvg-convert."
  );
}

for (const size of SIZES) {
  const outPath = path.join(iconsDir, `icon-${size}.png`);
  fs.writeFileSync(outPath, pngMap[size]);
}

console.log(`Generated PNG icons (${SIZES.join(", ")}) from public/icons/logo.svg`);
