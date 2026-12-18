import { isExtensionContextInvalidation } from "./extensionContext.js";
import { t } from "./i18n.js";
import type { BackgroundRequest, BackgroundResponse } from "./types.js";

export const KEEPALIVE_PORT_NAME = "youcanread-keepalive";

export type TransportErrorCode =
  | "timeout"
  | "disconnected"
  | "context_invalidated"
  | "no_response";

export class BackgroundTransportError extends Error {
  readonly code: TransportErrorCode;
  readonly retryable: boolean;

  constructor(message: string, code: TransportErrorCode, retryable: boolean) {
    super(message);
    this.name = "BackgroundTransportError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface SendRuntimeMessageOptions {
  timeoutMs?: number;
  retries?: number;
  retryOnTimeout?: boolean;
  baseDelayMs?: number;
  sendMessageImpl?: (message: BackgroundRequest) => Promise<BackgroundResponse<unknown> | undefined>;
  connectImpl?: (info: { name: string }) => chrome.runtime.Port;
  isContextValid?: () => boolean;
}

const TRANSIENT_DISCONNECT_RE =
  /message port closed|message channel closed|Receiving end does not exist|Could not establish connection|back\/forward cache|Service worker/i;

export function isExtensionContextValid(): boolean {
  if (typeof chrome === "undefined" || !chrome.runtime) return false;
  if ("id" in chrome.runtime && !chrome.runtime.id) return false;
  return typeof chrome.runtime.sendMessage === "function";
}

export function classifyTransportError(error: unknown): BackgroundTransportError | null {
  if (error instanceof BackgroundTransportError) {
    return error;
  }
  if (isExtensionContextInvalidation(error)) {
    return new BackgroundTransportError(
      t("errorExtensionReloaded"),
      "context_invalidated",
      false
    );
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (TRANSIENT_DISCONNECT_RE.test(msg)) {
    return new BackgroundTransportError(
      t("errorBackgroundDisconnected"),
      "disconnected",
      true
    );
  }
  return null;
}

function getDefaultPolicy(type: BackgroundRequest["type"]): {
  timeoutMs: number;
  retries: number;
  retryOnTimeout: boolean;
} {
  switch (type) {
    case "PREPARE_PAGE_CONTEXT":
      return { timeoutMs: 150_000, retries: 2, retryOnTimeout: false };
    case "TRANSLATE_BATCH":
      return { timeoutMs: 120_000, retries: 2, retryOnTimeout: false };
    case "GET_TAB_CONTEXT":
      return { timeoutMs: 95_000, retries: 2, retryOnTimeout: false };
    case "REFRESH_MODELS":
    case "START_GITHUB_LOGIN":
      return { timeoutMs: 45_000, retries: 1, retryOnTimeout: false };
    default:
      return { timeoutMs: 12_000, retries: 2, retryOnTimeout: true };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pokeServiceWorker(
  connectImpl?: (info: { name: string }) => chrome.runtime.Port
): Promise<void> {
  return new Promise((resolve) => {
    const connect =
      connectImpl ??
      (typeof chrome !== "undefined" && typeof chrome.runtime?.connect === "function"
        ? (info: { name: string }) => chrome.runtime.connect(info)
        : null);
    if (!connect) {
      resolve();
      return;
    }

    let settled = false;
    let port: chrome.runtime.Port | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port?.disconnect();
      } catch {
        // Ignore disconnect error
      }
      resolve();
    };
    const timer = setTimeout(finish, 250);

    try {
      port = connect({ name: KEEPALIVE_PORT_NAME });
      port.onMessage.addListener(() => finish());
      port.onDisconnect.addListener(() => finish());
      port.postMessage({ type: "ping" });
    } catch {
      finish();
    }
  });
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  retryOnTimeout: boolean
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new BackgroundTransportError(
          t("errorBackgroundTimeout"),
          "timeout",
          retryOnTimeout
        )
      );
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export async function sendRuntimeMessage<T>(
  message: BackgroundRequest,
  options: SendRuntimeMessageOptions = {}
): Promise<T> {
  const defaults = getDefaultPolicy(message.type);
  const timeoutMs = options.timeoutMs ?? defaults.timeoutMs;
  const retries = options.retries ?? defaults.retries;
  const retryOnTimeout = options.retryOnTimeout ?? defaults.retryOnTimeout;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const checkContext = options.isContextValid ?? isExtensionContextValid;
  const sendImpl =
    options.sendMessageImpl ??
    ((msg: BackgroundRequest) =>
      chrome.runtime.sendMessage<BackgroundResponse<unknown> | undefined>(msg));

  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (!options.sendMessageImpl && !checkContext()) {
      throw new BackgroundTransportError(
        t("errorExtensionReloaded"),
        "context_invalidated",
        false
      );
    }

    try {
      const res = await raceWithTimeout(
        Promise.resolve().then(() => sendImpl(message)),
        timeoutMs,
        retryOnTimeout
      );

      if (!res) {
        throw new BackgroundTransportError(t("errorBackgroundUnavailable"), "no_response", true);
      }
      if (!res.ok) {
        throw new Error(res.error || t("errorTranslationRequestFailed"));
      }
      return res.data as T;
    } catch (error) {
      const transportError = classifyTransportError(error);
      if (!transportError) {
        throw error;
      }
      lastError = transportError;
      if (!transportError.retryable || attempt >= retries) {
        throw transportError;
      }
      await sleep(baseDelayMs * (attempt + 1));
      if (options.sendMessageImpl || checkContext()) {
        await pokeServiceWorker(options.connectImpl);
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new BackgroundTransportError(t("errorBackgroundUnavailable"), "disconnected", false);
}

export interface ServiceWorkerKeepaliveOptions {
  pingIntervalMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  connectImpl?: (info: { name: string }) => chrome.runtime.Port;
  isContextValid?: () => boolean;
}

/**
 * Maintains a lightweight MV3 runtime.Port while a translated tab is active
 * and visible, preventing idle SW teardown/restart races during scrolling and
 * long translation passes. Immediately disconnects when stopped or hidden.
 */
export class ServiceWorkerKeepalive {
  private active = false;
  private port: chrome.runtime.Port | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs: number;
  private readonly pingIntervalMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly connectImpl?: (info: { name: string }) => chrome.runtime.Port;
  private readonly isContextValidFn: () => boolean;

  constructor(options: ServiceWorkerKeepaliveOptions = {}) {
    this.pingIntervalMs = options.pingIntervalMs ?? 24_000;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1_000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 10_000;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    this.connectImpl = options.connectImpl;
    this.isContextValidFn = options.isContextValid ?? isExtensionContextValid;
  }

  get isRunning(): boolean {
    return this.active;
  }

  get isConnected(): boolean {
    return this.port !== null;
  }

  start(): void {
    if (this.active) {
      if (!this.port && !this.reconnectTimer) {
        this.connect();
      }
      return;
    }
    this.active = true;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    this.connect();
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    this.detachPort();
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private detachPort(): void {
    const current = this.port;
    this.port = null;
    if (current) {
      try {
        current.disconnect();
      } catch {
        // Ignore disconnect error on dead port
      }
    }
  }

  private connect(): void {
    if (!this.active) return;
    if (!this.connectImpl && !this.isContextValidFn()) {
      this.stop();
      return;
    }
    const connect =
      this.connectImpl ??
      (typeof chrome !== "undefined" && typeof chrome.runtime?.connect === "function"
        ? (info: { name: string }) => chrome.runtime.connect(info)
        : null);
    if (!connect) return;

    this.clearTimers();
    this.detachPort();

    try {
      const port = connect({ name: KEEPALIVE_PORT_NAME });
      this.port = port;

      port.onMessage.addListener(() => {
        // Successful pong confirms SW is healthy; reset backoff
        this.reconnectDelayMs = this.initialReconnectDelayMs;
      });

      port.onDisconnect.addListener(() => {
        if (this.port === port) {
          this.port = null;
        }
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (!this.active) return;
        if (!this.connectImpl && !this.isContextValidFn()) {
          this.stop();
          return;
        }
        this.scheduleReconnect();
      });

      // Immediately exchange one ping to confirm channel liveness
      try {
        port.postMessage({ type: "ping" });
      } catch {
        this.detachPort();
        this.scheduleReconnect();
        return;
      }

      this.pingTimer = setInterval(() => {
        if (!this.active || !this.port) return;
        try {
          this.port.postMessage({ type: "ping" });
        } catch {
          this.detachPort();
          this.scheduleReconnect();
        }
      }, this.pingIntervalMs);
    } catch {
      this.port = null;
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (!this.active || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.maxReconnectDelayMs, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
