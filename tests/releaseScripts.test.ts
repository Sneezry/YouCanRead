import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  createZipBuffer,
  packageExtension,
  parseReleaseVersion,
  validateChromeVersion,
  validateDistBundle
} from "../scripts/package.mjs";
import {
  createServiceAccountJwt,
  publishToChromeWebStore,
  resolveAuthConfig
} from "../scripts/publish-cws.mjs";

function parseZipEntries(zipBuf) {
  const entries = [];
  let offset = 0;
  while (offset + 4 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(offset + 8);
    const crc = zipBuf.readUInt32LE(offset + 14);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const uncompSize = zipBuf.readUInt32LE(offset + 22);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const dataStart = nameStart + nameLen + extraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(compData) : compData;
    expect(data.length).toBe(uncompSize);
    entries.push({ name, method, crc, data });
    offset = dataStart + compSize;
  }
  return entries;
}

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ycr-pkg-test-"));
  const distDir = path.join(root, "dist");
  fs.mkdirSync(path.join(distDir, "icons"), { recursive: true });
  fs.mkdirSync(path.join(distDir, "_locales", "en"), { recursive: true });

  const manifest = {
    manifest_version: 3,
    default_locale: "en",
    name: "__MSG_extName__",
    version: "0.2.0",
    icons: { "128": "icons/icon-128.png" },
    action: { default_popup: "popup.html", default_icon: { "16": "icons/icon-16.png" } },
    options_ui: { page: "options.html", open_in_tab: true },
    background: { service_worker: "background.js", type: "module" },
    content_scripts: [{ matches: ["https://*/*"], js: ["content.js"] }]
  };

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "youcanread", version: "0.2.0" }));
  fs.writeFileSync(path.join(distDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(distDir, "icons", "icon-128.png"), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(path.join(distDir, "icons", "icon-16.png"), Buffer.from([5, 6, 7, 8]));
  fs.writeFileSync(path.join(distDir, "_locales", "en", "messages.json"), '{"extName":{"message":"YouCanRead"}}');
  fs.writeFileSync(path.join(distDir, "popup.html"), "<!doctype html><title>Popup</title>");
  fs.writeFileSync(path.join(distDir, "options.html"), "<!doctype html><title>Options</title>");
  fs.writeFileSync(path.join(distDir, "background.js"), "console.log('bg');".repeat(20));
  fs.writeFileSync(path.join(distDir, "content.js"), "console.log('content');".repeat(20));

  return { root, distDir, packageJsonPath: path.join(root, "package.json") };
}

describe("scripts/package.mjs MV3 validation and deterministic ZIP packaging", () => {
  test("validates Chrome extension version rules and release tags", () => {
    expect(() => validateChromeVersion("0.1.0")).not.toThrow();
    expect(() => validateChromeVersion("1.2.3.4")).not.toThrow();
    expect(() => validateChromeVersion("0.01.0")).toThrow();
    expect(() => validateChromeVersion("1.2.3.4.5")).toThrow();
    expect(() => validateChromeVersion("1.65536.0")).toThrow();

    expect(parseReleaseVersion("v0.2.0")).toEqual({
      tag: "v0.2.0",
      version: "0.2.0",
      baseVersion: "0.2.0",
      isPrerelease: false
    });
    expect(parseReleaseVersion("v0.2.0-rc.1")).toEqual({
      tag: "v0.2.0-rc.1",
      version: "0.2.0-rc.1",
      baseVersion: "0.2.0",
      isPrerelease: true
    });
  });

  test("packages a deterministic POSIX ZIP and verifies checksum, prerelease tag, and error guards", () => {
    const { root, distDir, packageJsonPath } = makeTempFixture();
    try {
      const outDir = path.join(root, "release");
      const first = packageExtension({ rootDir: root, distDir, outDir, packageJsonPath, expectedVersion: "v0.2.0" });
      const firstBytes = fs.readFileSync(first.zipPath);

      const second = packageExtension({ rootDir: root, distDir, outDir, packageJsonPath, expectedVersion: "v0.2.0" });
      const secondBytes = fs.readFileSync(second.zipPath);

      expect(firstBytes.equals(secondBytes)).toBe(true);
      expect(first.zipName).toBe("youcanread-v0.2.0.zip");
      expect(fs.readFileSync(first.sha256Path, "utf8")).toBe(`${first.sha256}  ${first.zipName}\n`);

      const entries = parseZipEntries(firstBytes);
      const names = entries.map((e) => e.name);
      expect(names).toContain("manifest.json");
      expect(names).toContain("icons/icon-128.png");
      expect(names).toContain("_locales/en/messages.json");
      expect(names.every((n) => !n.includes("\\"))).toBe(true);

      const manifestEntry = entries.find((e) => e.name === "manifest.json");
      expect(JSON.parse(manifestEntry.data.toString("utf8")).version).toBe("0.2.0");

      const pre = packageExtension({ rootDir: root, distDir, outDir, packageJsonPath, expectedVersion: "v0.2.0-beta.1" });
      expect(pre.isPrerelease).toBe(true);
      expect(pre.tag).toBe("v0.2.0-beta.1");

      expect(() =>
        validateDistBundle({ distDir, packageJsonPath, expectedVersion: "v0.3.0" })
      ).toThrow(/does not match/);

      fs.rmSync(path.join(distDir, "content.js"));
      expect(() => validateDistBundle({ distDir, packageJsonPath })).toThrow(/content\.js/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("createZipBuffer stores tiny payloads without bloat and deflates compressible payloads", () => {
    const zip = createZipBuffer([
      { name: "tiny.txt", data: Buffer.from("hi") },
      { name: "big.txt", data: Buffer.from("YouCanRead ".repeat(100)) }
    ]);
    const entries = parseZipEntries(zip);
    expect(entries[0].method).toBe(0);
    expect(entries[0].data.toString("utf8")).toBe("hi");
    expect(entries[1].method).toBe(8);
    expect(entries[1].data.toString("utf8")).toBe("YouCanRead ".repeat(100));
  });
});

describe("scripts/publish-cws.mjs Chrome Web Store API v2 publisher", () => {
  test("classifies unconfigured, misconfigured, OAuth refresh token, and Service Account auth modes", () => {
    expect(resolveAuthConfig({})).toEqual({ status: "unconfigured" });

    const partial = resolveAuthConfig({ CHROME_EXTENSION_ID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(partial.status).toBe("misconfigured");
    expect(partial.missing).toContain("CHROME_PUBLISHER_ID");

    const oauth = resolveAuthConfig({
      CHROME_PUBLISHER_ID: "pub-123",
      CHROME_EXTENSION_ID: "ext-456",
      CHROME_CLIENT_ID: "cid",
      CHROME_CLIENT_SECRET: "csec",
      CHROME_REFRESH_TOKEN: "rtok"
    });
    expect(oauth.status).toBe("ready");
    expect(oauth.auth.type).toBe("oauth_refresh_token");

    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const sa = resolveAuthConfig({
      CHROME_PUBLISHER_ID: "pub-123",
      CHROME_EXTENSION_ID: "ext-456",
      CHROME_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: "cws@example.iam.gserviceaccount.com",
        private_key: pem
      })
    });
    expect(sa.status).toBe("ready");
    expect(sa.auth.type).toBe("service_account");

    const jwt = createServiceAccountJwt({
      clientEmail: sa.auth.clientEmail,
      privateKey: sa.auth.privateKey,
      nowSeconds: 1700000000
    });
    const [headerB64, payloadB64, sigB64] = jwt.split(".");
    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(sigB64, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    expect(claims.scope).toBe("https://www.googleapis.com/auth/chromewebstore");
    expect(claims.exp - claims.iat).toBe(3600);
  });

  test("executes API v2 OAuth refresh -> async upload polling -> publish with warnings", async () => {
    const calls = [];
    let statusCalls = 0;

    const mockFetch = async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });

      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.test-token" }), { status: 200 });
      }
      if (url === "https://chromewebstore.googleapis.com/upload/v2/publishers/pub-1/items/ext-1:upload") {
        return new Response(
          JSON.stringify({ name: "publishers/pub-1/items/ext-1", itemId: "ext-1", uploadState: "IN_PROGRESS" }),
          { status: 200 }
        );
      }
      if (url === "https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/ext-1:fetchStatus") {
        statusCalls++;
        const state = statusCalls === 1 ? "IN_PROGRESS" : "SUCCEEDED";
        return new Response(JSON.stringify({ lastAsyncUploadState: state }), { status: 200 });
      }
      if (url === "https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/ext-1:publish") {
        return new Response(
          JSON.stringify({
            itemId: "ext-1",
            state: "PENDING_REVIEW",
            warningInfo: { warnings: [{ reason: "TEST_WARN", description: "Minor advisory" }] }
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await publishToChromeWebStore({
      zipBuffer: Buffer.from("PK\x05\x06" + "\x00".repeat(18)),
      mode: "staged",
      env: {
        CHROME_PUBLISHER_ID: "pub-1",
        CHROME_EXTENSION_ID: "ext-1",
        CHROME_CLIENT_ID: "cid",
        CHROME_CLIENT_SECRET: "csec",
        CHROME_REFRESH_TOKEN: "rtok"
      },
      fetchImpl: mockFetch,
      pollIntervalMs: 1,
      sleep: async () => {}
    });

    expect(result.skipped).toBe(false);
    expect(result.publishType).toBe("STAGED_PUBLISH");
    expect(result.uploadState).toBe("SUCCEEDED");
    expect(result.publishState).toBe("PENDING_REVIEW");
    expect(result.warnings).toHaveLength(1);
    expect(statusCalls).toBe(2);

    const publishCall = calls.find((c) => c.url.endsWith(":publish"));
    expect(JSON.parse(publishCall.body)).toEqual({ publishType: "STAGED_PUBLISH" });
  });

  test("draft_only mode uploads without calling :publish, and failed async upload throws", async () => {
    const calledUrls = [];
    const draftFetch = async (url) => {
      calledUrls.push(url);
      if (url.endsWith(":upload")) {
        return new Response(
          JSON.stringify({ itemId: "ext-1", crxVersion: "0.2.0", uploadState: "SUCCEEDED" }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const draftResult = await publishToChromeWebStore({
      zipBuffer: Buffer.from("zip"),
      mode: "draft_only",
      env: {
        CHROME_PUBLISHER_ID: "pub-1",
        CHROME_EXTENSION_ID: "ext-1",
        CHROME_ACCESS_TOKEN: "short-lived-token"
      },
      fetchImpl: draftFetch
    });

    expect(draftResult.publishState).toBe("DRAFT_UPLOADED");
    expect(draftResult.crxVersion).toBe("0.2.0");
    expect(calledUrls.some((u) => u.endsWith(":publish"))).toBe(false);

    const failFetch = async (url) => {
      if (url.endsWith(":upload")) {
        return new Response(JSON.stringify({ uploadState: "IN_PROGRESS" }), { status: 200 });
      }
      return new Response(JSON.stringify({ lastAsyncUploadState: "FAILED" }), { status: 200 });
    };

    await expect(
      publishToChromeWebStore({
        zipBuffer: Buffer.from("zip"),
        mode: "publish",
        env: {
          CHROME_PUBLISHER_ID: "pub-1",
          CHROME_EXTENSION_ID: "ext-1",
          CHROME_ACCESS_TOKEN: "short-lived-token"
        },
        fetchImpl: failFetch,
        pollIntervalMs: 1,
        sleep: async () => {}
      })
    ).rejects.toThrow(/FAILED/);
  });
});
