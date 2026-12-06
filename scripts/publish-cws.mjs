import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CWS_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const CWS_API_BASE = "https://chromewebstore.googleapis.com/v2";
const CWS_UPLOAD_BASE = "https://chromewebstore.googleapis.com/upload/v2";

const VALID_MODES = new Set(["publish", "staged", "draft_only"]);
const IN_PROGRESS_STATES = new Set(["IN_PROGRESS", "UPLOAD_IN_PROGRESS"]);

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function readTrimmed(env, key) {
  const val = env[key];
  return typeof val === "string" ? val.trim() : "";
}

/**
 * Inspects environment variables to classify Chrome Web Store credential readiness.
 * Returns:
 * - { status: "ready", publisherId, extensionId, auth }
 * - { status: "unconfigured" } when no CWS variables are present at all
 * - { status: "misconfigured", missing: string[], message: string } when partially configured
 */
export function resolveAuthConfig(env = process.env) {
  const publisherId = readTrimmed(env, "CHROME_PUBLISHER_ID");
  const extensionId = readTrimmed(env, "CHROME_EXTENSION_ID");
  const accessToken = readTrimmed(env, "CHROME_ACCESS_TOKEN");
  const serviceAccountJson = readTrimmed(env, "CHROME_SERVICE_ACCOUNT_JSON");
  const clientId = readTrimmed(env, "CHROME_CLIENT_ID");
  const clientSecret = readTrimmed(env, "CHROME_CLIENT_SECRET");
  const refreshToken = readTrimmed(env, "CHROME_REFRESH_TOKEN");

  const anyConfigured = Boolean(
    publisherId || extensionId || accessToken || serviceAccountJson || clientId || clientSecret || refreshToken
  );

  if (!anyConfigured) {
    return { status: "unconfigured" };
  }

  const missing = [];
  if (!publisherId) missing.push("CHROME_PUBLISHER_ID");
  if (!extensionId) missing.push("CHROME_EXTENSION_ID");

  let auth = null;
  if (accessToken) {
    auth = { type: "access_token", accessToken };
  } else if (serviceAccountJson) {
    let parsed;
    try {
      parsed = JSON.parse(serviceAccountJson);
    } catch {
      return {
        status: "misconfigured",
        missing: ["CHROME_SERVICE_ACCOUNT_JSON"],
        message: "CHROME_SERVICE_ACCOUNT_JSON is not valid JSON."
      };
    }
    if (!parsed.client_email || !parsed.private_key) {
      return {
        status: "misconfigured",
        missing: ["CHROME_SERVICE_ACCOUNT_JSON"],
        message: "CHROME_SERVICE_ACCOUNT_JSON must contain client_email and private_key."
      };
    }
    auth = {
      type: "service_account",
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key,
      tokenUri: parsed.token_uri || OAUTH_TOKEN_URL
    };
  } else if (clientId || clientSecret || refreshToken) {
    if (!clientId) missing.push("CHROME_CLIENT_ID");
    if (!clientSecret) missing.push("CHROME_CLIENT_SECRET");
    if (!refreshToken) missing.push("CHROME_REFRESH_TOKEN");
    if (clientId && clientSecret && refreshToken) {
      auth = { type: "oauth_refresh_token", clientId, clientSecret, refreshToken };
    }
  } else {
    missing.push(
      "CHROME_SERVICE_ACCOUNT_JSON (or CHROME_CLIENT_ID + CHROME_CLIENT_SECRET + CHROME_REFRESH_TOKEN)"
    );
  }

  if (missing.length > 0 || !auth) {
    return {
      status: "misconfigured",
      missing,
      message: `Incomplete Chrome Web Store configuration. Missing: ${missing.join(", ")}`
    };
  }

  return {
    status: "ready",
    publisherId,
    extensionId,
    auth
  };
}

export function createServiceAccountJwt({
  clientEmail,
  privateKey,
  tokenUri = OAUTH_TOKEN_URL,
  scope = CWS_SCOPE,
  nowSeconds = Math.floor(Date.now() / 1000)
}) {
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope,
      aud: tokenUri,
      iat: nowSeconds,
      exp: nowSeconds + 3600
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKey));
  return `${signingInput}.${signature}`;
}

async function parseJsonOrText(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export async function getAccessToken(auth, fetchImpl = fetch) {
  if (auth.type === "access_token") {
    return auth.accessToken;
  }

  let tokenUrl = OAUTH_TOKEN_URL;
  let body;

  if (auth.type === "service_account") {
    tokenUrl = auth.tokenUri || OAUTH_TOKEN_URL;
    const assertion = createServiceAccountJwt({
      clientEmail: auth.clientEmail,
      privateKey: auth.privateKey,
      tokenUri: tokenUrl
    });
    body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    });
  } else if (auth.type === "oauth_refresh_token") {
    body = new URLSearchParams({
      client_id: auth.clientId,
      client_secret: auth.clientSecret,
      refresh_token: auth.refreshToken,
      grant_type: "refresh_token"
    });
  } else {
    throw new Error(`Unsupported auth type: ${auth.type}`);
  }

  const res = await fetchImpl(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });

  const data = await parseJsonOrText(res);
  if (!res.ok || typeof data.access_token !== "string" || !data.access_token) {
    const detail = data.error_description || data.error || data.raw || `HTTP ${res.status}`;
    throw new Error(`Failed to obtain Google OAuth access token: ${detail}`);
  }

  return data.access_token;
}

function itemResourcePath(publisherId, extensionId) {
  return `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}`;
}

export async function uploadPackage({ publisherId, extensionId, accessToken, zipBuffer, fetchImpl = fetch }) {
  const url = `${CWS_UPLOAD_BASE}/${itemResourcePath(publisherId, extensionId)}:upload`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/zip"
    },
    body: zipBuffer
  });
  const data = await parseJsonOrText(res);
  if (!res.ok) {
    throw new Error(`Chrome Web Store upload failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function fetchItemStatus({ publisherId, extensionId, accessToken, fetchImpl = fetch }) {
  const url = `${CWS_API_BASE}/${itemResourcePath(publisherId, extensionId)}:fetchStatus`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await parseJsonOrText(res);
  if (!res.ok) {
    throw new Error(`Chrome Web Store fetchStatus failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function pollUploadStatus({
  publisherId,
  extensionId,
  accessToken,
  fetchImpl = fetch,
  pollIntervalMs = 5000,
  timeoutMs = 300000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const status = await fetchItemStatus({ publisherId, extensionId, accessToken, fetchImpl });
    const state = status.lastAsyncUploadState;
    if (state === "SUCCEEDED") {
      return status;
    }
    if (state === "FAILED" || state === "NOT_FOUND") {
      throw new Error(`Chrome Web Store async upload ended with state ${state}: ${JSON.stringify(status)}`);
    }
    if (!IN_PROGRESS_STATES.has(state)) {
      throw new Error(`Unexpected Chrome Web Store lastAsyncUploadState "${state}": ${JSON.stringify(status)}`);
    }
    await sleep(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for Chrome Web Store async upload to complete after ${timeoutMs}ms.`);
}

export async function publishItem({
  publisherId,
  extensionId,
  accessToken,
  publishType = "DEFAULT_PUBLISH",
  fetchImpl = fetch
}) {
  const url = `${CWS_API_BASE}/${itemResourcePath(publisherId, extensionId)}:publish`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ publishType })
  });
  const data = await parseJsonOrText(res);
  if (!res.ok) {
    throw new Error(`Chrome Web Store publish failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function publishToChromeWebStore({
  zipPath,
  zipBuffer,
  mode = "publish",
  env = process.env,
  fetchImpl = fetch,
  pollIntervalMs = 5000,
  timeoutMs = 300000,
  sleep
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid publish mode "${mode}". Expected one of: ${[...VALID_MODES].join(", ")}`);
  }

  const resolved = resolveAuthConfig(env);
  if (resolved.status === "unconfigured") {
    return { skipped: true, reason: "Chrome Web Store credentials are not configured." };
  }
  if (resolved.status === "misconfigured") {
    throw new Error(resolved.message);
  }

  const payload = zipBuffer ?? fs.readFileSync(zipPath);
  const accessToken = await getAccessToken(resolved.auth, fetchImpl);

  const upload = await uploadPackage({
    publisherId: resolved.publisherId,
    extensionId: resolved.extensionId,
    accessToken,
    zipBuffer: payload,
    fetchImpl
  });

  let finalUploadState = upload.uploadState;
  let statusAfterPoll = null;
  if (IN_PROGRESS_STATES.has(finalUploadState)) {
    statusAfterPoll = await pollUploadStatus({
      publisherId: resolved.publisherId,
      extensionId: resolved.extensionId,
      accessToken,
      fetchImpl,
      pollIntervalMs,
      timeoutMs,
      sleep
    });
    finalUploadState = statusAfterPoll.lastAsyncUploadState;
  } else if (finalUploadState !== "SUCCEEDED") {
    throw new Error(`Chrome Web Store upload returned state "${finalUploadState}": ${JSON.stringify(upload)}`);
  }

  if (mode === "draft_only") {
    return {
      skipped: false,
      mode,
      itemId: resolved.extensionId,
      crxVersion: upload.crxVersion ?? null,
      uploadState: finalUploadState,
      publishState: "DRAFT_UPLOADED",
      warnings: []
    };
  }

  const publishType = mode === "staged" ? "STAGED_PUBLISH" : "DEFAULT_PUBLISH";
  const publishResult = await publishItem({
    publisherId: resolved.publisherId,
    extensionId: resolved.extensionId,
    accessToken,
    publishType,
    fetchImpl
  });

  return {
    skipped: false,
    mode,
    publishType,
    itemId: resolved.extensionId,
    crxVersion: upload.crxVersion ?? null,
    uploadState: finalUploadState,
    publishState: publishResult.state ?? "SUBMITTED",
    warnings: publishResult.warningInfo?.warnings ?? []
  };
}

function writeStepSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
}

function parseCliArgs(argv) {
  const opts = {
    zipPath: process.env.CWS_ZIP_PATH || "",
    mode: process.env.CWS_PUBLISH_MODE || "publish",
    allowUnconfigured: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--zip" && argv[i + 1]) {
      opts.zipPath = argv[++i];
    } else if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === "--allow-unconfigured") {
      opts.allowUnconfigured = true;
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const check = resolveAuthConfig(process.env);

  if (check.status === "unconfigured") {
    const msg =
      "Chrome Web Store secrets are not configured; skipping store upload. Configure CHROME_PUBLISHER_ID, CHROME_EXTENSION_ID, and OAuth/Service Account credentials to enable automatic publishing.";
    if (opts.allowUnconfigured) {
      console.log(`::notice::${msg}`);
      writeStepSummary(
        `### Chrome Web Store Publish Skipped\n\n${msg}\n`
      );
      process.exit(0);
    }
    throw new Error(msg);
  }

  if (!opts.zipPath || !fs.existsSync(opts.zipPath)) {
    throw new Error(`Extension zip package not found: "${opts.zipPath}". Pass --zip <path>.`);
  }

  const result = await publishToChromeWebStore({
    zipPath: opts.zipPath,
    mode: opts.mode
  });

  console.log(
    `Chrome Web Store (${result.mode}) succeeded for item ${result.itemId}` +
      (result.crxVersion ? ` v${result.crxVersion}` : "") +
      `: upload=${result.uploadState}, state=${result.publishState}`
  );

  if (result.warnings.length > 0) {
    for (const w of result.warnings) {
      console.warn(`::warning::CWS warning [${w.reason}]: ${w.description}`);
    }
  }

  const rows = [
    `| Item ID | \`${result.itemId}\` |`,
    `| Version | \`${result.crxVersion ?? "from manifest"}\` |`,
    `| Mode | \`${result.mode}\` |`,
    `| Upload State | \`${result.uploadState}\` |`,
    `| Submission State | \`${result.publishState}\` |`
  ];
  writeStepSummary(`### Chrome Web Store Publish\n\n| Field | Value |\n|---|---|\n${rows.join("\n")}\n`);
}
