import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRootDir = path.resolve(__dirname, "..");

const CHROME_VERSION_RE = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,3}$/;
const TAG_VERSION_RE = /^v?((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,3})(?:-([0-9A-Za-z.-]+))?$/;
const DISALLOWED_DIST_FILES = new Set([".DS_Store", "Thumbs.db"]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function validateChromeVersion(version) {
  if (typeof version !== "string" || !CHROME_VERSION_RE.test(version)) {
    throw new Error(
      `Invalid Chrome extension version "${version}". Expected 1-4 dot-separated non-negative integers without leading zeros.`
    );
  }
  for (const part of version.split(".")) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 65535) {
      throw new Error(`Invalid Chrome extension version segment "${part}" in "${version}" (must be 0..65535).`);
    }
  }
}

export function parseReleaseVersion(rawTagOrVersion) {
  const match = TAG_VERSION_RE.exec(String(rawTagOrVersion).trim());
  if (!match) {
    throw new Error(
      `Invalid release version/tag "${rawTagOrVersion}". Expected format like v0.2.0 or v0.2.0-rc.1.`
    );
  }
  const baseVersion = match[1];
  const prerelease = match[2] ?? null;
  validateChromeVersion(baseVersion);
  const fullVersion = prerelease ? `${baseVersion}-${prerelease}` : baseVersion;
  return {
    tag: `v${fullVersion}`,
    version: fullVersion,
    baseVersion,
    isPrerelease: Boolean(prerelease)
  };
}

function collectManifestAssetPaths(manifest) {
  const refs = new Set();

  const addIconMap = (map) => {
    if (typeof map === "string") {
      refs.add(map);
    } else if (map && typeof map === "object") {
      for (const value of Object.values(map)) {
        if (typeof value === "string") refs.add(value);
      }
    }
  };

  addIconMap(manifest.icons);
  addIconMap(manifest.action?.default_icon);

  if (typeof manifest.action?.default_popup === "string") {
    refs.add(manifest.action.default_popup);
  }
  if (typeof manifest.options_ui?.page === "string") {
    refs.add(manifest.options_ui.page);
  }
  if (typeof manifest.options_page === "string") {
    refs.add(manifest.options_page);
  }
  if (typeof manifest.background?.service_worker === "string") {
    refs.add(manifest.background.service_worker);
  }
  if (Array.isArray(manifest.content_scripts)) {
    for (const cs of manifest.content_scripts) {
      for (const file of [...(cs.js ?? []), ...(cs.css ?? [])]) {
        if (typeof file === "string") refs.add(file);
      }
    }
  }
  if (typeof manifest.default_locale === "string" && manifest.default_locale.length > 0) {
    refs.add(`_locales/${manifest.default_locale}/messages.json`);
  }

  return [...refs];
}

export function walkFilesSorted(dir, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFilesSorted(absPath, baseDir));
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, absPath).split(path.sep).join("/");
      files.push({ relPath: relPosix, absPath });
    }
  }
  return files;
}

export function validateDistBundle({ distDir, packageJsonPath, expectedVersion = null }) {
  const manifestPath = path.join(distDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Built manifest.json not found at ${manifestPath}. Run build before packaging.`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}.`);
  }
  validateChromeVersion(manifest.version);

  if (packageJsonPath && fs.existsSync(packageJsonPath)) {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    const pkgParsed = parseReleaseVersion(pkg.version);
    if (pkgParsed.baseVersion !== manifest.version) {
      throw new Error(
        `Version mismatch: package.json (${pkg.version}) does not match dist/manifest.json (${manifest.version}).`
      );
    }
  }

  let releaseMeta;
  if (expectedVersion) {
    releaseMeta = parseReleaseVersion(expectedVersion);
    if (releaseMeta.baseVersion !== manifest.version) {
      throw new Error(
        `Tag/expected version "${expectedVersion}" (base ${releaseMeta.baseVersion}) does not match manifest.json version "${manifest.version}".`
      );
    }
  } else {
    releaseMeta = parseReleaseVersion(manifest.version);
  }

  const missingRefs = [];
  for (const ref of collectManifestAssetPaths(manifest)) {
    const fullPath = path.join(distDir, ...ref.split("/"));
    if (!fs.existsSync(fullPath)) {
      missingRefs.push(ref);
    }
  }
  if (missingRefs.length > 0) {
    throw new Error(`dist/ is missing manifest-referenced files: ${missingRefs.join(", ")}`);
  }

  const files = walkFilesSorted(distDir);
  if (files.length === 0) {
    throw new Error(`dist/ directory at ${distDir} is empty.`);
  }
  const junkFiles = files
    .map((f) => f.relPath)
    .filter((rel) => DISALLOWED_DIST_FILES.has(path.posix.basename(rel)) || rel.endsWith(".map"));
  if (junkFiles.length > 0) {
    throw new Error(`dist/ contains disallowed release files: ${junkFiles.join(", ")}`);
  }

  return {
    manifest,
    files,
    ...releaseMeta
  };
}

/**
 * Builds a deterministic POSIX-compliant ZIP buffer (PKWARE APPNOTE 6.3).
 * Uses UTF-8 filenames, fixed DOS timestamp (1980-01-01 00:00:00), and DEFLATE level 9.
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS date: 1980-01-01 (day=1, month=1, year=0 => 0x0021), time: 00:00:00
  const dosTime = 0x0000;
  const dosDate = 0x0021;
  const utf8Flag = 0x0800;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // UNIX + v2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function packageExtension({
  rootDir = defaultRootDir,
  distDir = path.join(rootDir, "dist"),
  outDir = path.join(rootDir, "release"),
  packageJsonPath = path.join(rootDir, "package.json"),
  expectedVersion = null
} = {}) {
  const bundle = validateDistBundle({ distDir, packageJsonPath, expectedVersion });

  const entries = bundle.files.map(({ relPath, absPath }) => ({
    name: relPath,
    data: fs.readFileSync(absPath)
  }));

  const zipBuffer = createZipBuffer(entries);
  const sha256 = crypto.createHash("sha256").update(zipBuffer).digest("hex");

  const zipName = `youcanread-${bundle.tag}.zip`;
  const sha256Name = `${zipName}.sha256`;
  const zipPath = path.join(outDir, zipName);
  const sha256Path = path.join(outDir, sha256Name);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(zipPath, zipBuffer);
  fs.writeFileSync(sha256Path, `${sha256}  ${zipName}\n`, "utf8");

  return {
    tag: bundle.tag,
    version: bundle.version,
    manifestVersion: bundle.baseVersion,
    isPrerelease: bundle.isPrerelease,
    fileCount: entries.length,
    zipName,
    zipPath,
    zipSize: zipBuffer.length,
    sha256Name,
    sha256Path,
    sha256
  };
}

function parseCliArgs(argv) {
  const options = {
    outDir: undefined,
    expectedVersion: process.env.RELEASE_VERSION || undefined,
    githubOutput: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir" && argv[i + 1]) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === "--expected-version" && argv[i + 1]) {
      options.expectedVersion = argv[++i];
    } else if (arg === "--github-output") {
      options.githubOutput = true;
    } else if (arg === "--json") {
      options.json = true;
    }
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = packageExtension({
    outDir: opts.outDir,
    expectedVersion: opts.expectedVersion
  });

  if (opts.githubOutput && process.env.GITHUB_OUTPUT) {
    const lines = [
      `tag=${result.tag}`,
      `version=${result.version}`,
      `manifest_version=${result.manifestVersion}`,
      `is_prerelease=${result.isPrerelease}`,
      `zip_name=${result.zipName}`,
      `zip_path=${result.zipPath}`,
      `sha256_name=${result.sha256Name}`,
      `sha256=${result.sha256}`
    ];
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Packaged ${result.zipName} (${result.fileCount} files, ${result.zipSize} bytes, sha256: ${result.sha256})`
    );
  }
}
