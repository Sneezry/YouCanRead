import { clampProgress } from "../shared/progress.js";
import type { TabProgressStatus } from "../shared/types.js";

export type ActiveProgressStatus = Exclude<TabProgressStatus, "idle">;

export interface IndicatorUpdate {
  status: ActiveProgressStatus;
  progress?: number;
}

const TOP_BAR_HOLD_MS: Record<"done" | "warning" | "error", number> = {
  done: 900,
  warning: 2200,
  error: 2600
};

const TOP_BAR_FADE_MS = 280;

const FAVICON_RESTORE_VISIBLE_MS: Record<"done" | "warning" | "error", number> = {
  done: 2200,
  warning: 3000,
  error: 3400
};

const FAVICON_RESTORE_ON_RETURN_MS: Record<"done" | "warning" | "error", number> = {
  done: 1600,
  warning: 2400,
  error: 2600
};

const FAVICON_ANIMATION_STEPS = 12;
const FAVICON_ANIMATION_INTERVAL_MS = 160;
const FAVICON_CACHE_MAX_ENTRIES = 160;

const AI_GRADIENT_FLOW_CSS =
  "linear-gradient(90deg, #3b82f6 0%, #6366f1 18%, #9333ea 38%, #c084fc 54%, #60a5fa 74%, #818cf8 88%, #3b82f6 100%)";

const TOP_BAR_FALLBACK_BG: Record<Exclude<ActiveProgressStatus, "info">, string> = {
  progress: AI_GRADIENT_FLOW_CSS,
  done: "#22c55e",
  warning: "#f59e0b",
  error: "#ef4444"
};

const TOP_BAR_SHADOW_CSS = `
:host {
  all: initial;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  height: 2.5px !important;
  z-index: 2147483647 !important;
  pointer-events: none !important;
  overflow: visible !important;
  contain: layout style !important;
}

.track {
  width: 100%;
  height: 2.5px;
  overflow: visible;
  opacity: 1;
  transition: opacity ${TOP_BAR_FADE_MS}ms ease-out;
}

.track.fading {
  opacity: 0;
}

.fill {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  transform-origin: left center;
  transform: scaleX(0.06);
  background: ${AI_GRADIENT_FLOW_CSS};
  background-size: 200% 100%;
  box-shadow: 0 0 10px rgba(139, 92, 246, 0.72), 0 0 4px rgba(96, 165, 250, 0.65);
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease-out;
  will-change: transform, background-position;
}

.fill--progress {
  background: ${AI_GRADIENT_FLOW_CSS};
  background-size: 200% 100%;
  box-shadow: 0 0 10px rgba(139, 92, 246, 0.72), 0 0 4px rgba(96, 165, 250, 0.65);
  animation: ycr-gradient-flow 1.8s linear infinite;
}

.fill--progress::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0) 0%,
    rgba(233, 213, 255, 0.78) 50%,
    rgba(255, 255, 255, 0) 100%
  );
  transform: translateX(-100%);
  animation: ycr-shimmer 1.35s ease-in-out infinite;
}

.fill--done {
  background: #22c55e;
  background-size: 100% 100%;
  box-shadow: 0 0 8px rgba(34, 197, 94, 0.45);
  animation: none;
}

.fill--warning {
  background: #f59e0b;
  background-size: 100% 100%;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.45);
  animation: none;
}

.fill--error {
  background: #ef4444;
  background-size: 100% 100%;
  box-shadow: 0 0 8px rgba(239, 68, 68, 0.45);
  animation: none;
}

@keyframes ycr-gradient-flow {
  0% {
    background-position: 0% 50%;
  }
  100% {
    background-position: 200% 50%;
  }
}

@keyframes ycr-shimmer {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(100%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .track,
  .fill {
    transition-duration: 0.01ms !important;
    animation: none !important;
  }
  .fill--progress::after {
    animation: none !important;
    display: none;
  }
}
`;

/**
 * Layer 1: Zero-occlusion 2px top-edge hairline progress bar rendered inside a closed Shadow DOM.
 */
export class TopProgressBar {
  private readonly doc: Document;
  private host: HTMLDivElement | null = null;
  private trackEl: HTMLDivElement | null = null;
  private fillEl: HTMLDivElement | null = null;
  private usesShadow = false;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private removeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(doc: Document = document) {
    this.doc = doc;
  }

  private clearTimers(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.removeTimer) {
      clearTimeout(this.removeTimer);
      this.removeTimer = null;
    }
  }

  private ensureMounted(): boolean {
    if (this.host && this.host.isConnected && this.trackEl && this.fillEl) {
      return true;
    }
    if (typeof this.doc?.createElement !== "function") return false;
    const mountTarget = this.doc.documentElement ?? this.doc.body;
    if (!mountTarget || typeof mountTarget.appendChild !== "function") return false;

    const host = this.doc.createElement("div");
    host.setAttribute("data-youcanread-ui", "true");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
      "position:fixed!important;top:0!important;left:0!important;right:0!important;height:2px!important;pointer-events:none!important;z-index:2147483647!important;";

    const track = this.doc.createElement("div");
    track.className = "track";
    const fill = this.doc.createElement("div");
    fill.className = "fill";
    track.appendChild(fill);

    if (typeof host.attachShadow === "function") {
      const shadow = host.attachShadow({ mode: "closed" });
      const style = this.doc.createElement("style");
      style.textContent = TOP_BAR_SHADOW_CSS;
      shadow.appendChild(style);
      shadow.appendChild(track);
      this.usesShadow = true;
    } else {
      track.style.cssText = "width:100%;height:2px;overflow:visible;";
      fill.style.cssText = `width:100%;height:100%;transform-origin:left center;transform:scaleX(0.06);background:${AI_GRADIENT_FLOW_CSS};`;
      host.appendChild(track);
      this.usesShadow = false;
    }

    mountTarget.appendChild(host);
    this.host = host;
    this.trackEl = track;
    this.fillEl = fill;
    return true;
  }

  update(update: IndicatorUpdate): void {
    this.clearTimers();

    if (update.status === "info") {
      this.reset();
      return;
    }

    if (!this.ensureMounted() || !this.trackEl || !this.fillEl) return;

    this.trackEl.classList.remove("fading");
    this.fillEl.className = `fill fill--${update.status}`;
    if (!this.usesShadow) {
      this.fillEl.style.background = TOP_BAR_FALLBACK_BG[update.status];
    }

    if (update.status === "progress") {
      const pct = typeof update.progress === "number" ? clampProgress(update.progress) : 8;
      const ratio = Math.max(0.06, Math.min(0.99, pct / 100));
      this.fillEl.style.transform = `scaleX(${ratio})`;
      return;
    }

    this.fillEl.style.transform = "scaleX(1)";

    const holdMs = TOP_BAR_HOLD_MS[update.status];
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (this.trackEl) {
        this.trackEl.classList.add("fading");
      }
      this.removeTimer = setTimeout(() => {
        this.removeTimer = null;
        this.unmount();
      }, TOP_BAR_FADE_MS);
    }, holdMs);
  }

  private unmount(): void {
    if (this.host) {
      this.host.remove();
      this.host = null;
      this.trackEl = null;
      this.fillEl = null;
    }
  }

  reset(): void {
    this.clearTimers();
    this.unmount();
  }
}

export type FaviconRenderKind = "progress" | "done" | "warning" | "error";

export interface FaviconRenderRequest {
  kind: FaviconRenderKind;
  progress: number;
  phase?: number;
}

export type FaviconRenderer = (req: FaviconRenderRequest) => string | null;

export interface FaviconIndicatorOptions {
  renderer?: FaviconRenderer;
  animate?: boolean;
  frameIntervalMs?: number;
}

interface DetachedIconSnapshot {
  node: HTMLLinkElement;
  parent: Node;
  nextSibling: Node | null;
}

function isIconLinkElement(node: Node): node is HTMLLinkElement {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  if (el.tagName !== "LINK") return false;
  if (el.getAttribute("data-youcanread-ui") === "true") return false;
  const rel = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
  return rel.includes("icon");
}

function renderFaviconToDataUrl(doc: Document, req: FaviconRenderRequest): string | null {
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.clearRect(0, 0, 64, 64);

    if (req.kind === "progress") {
      const phase = (((req.phase ?? 0) % 1) + 1) % 1;
      const phaseAngle = phase * Math.PI * 2;
      const startAngle = -Math.PI / 2;
      const ratio = Math.max(0.14, Math.min(1, clampProgress(req.progress) / 100));
      const arcSpan = ratio * Math.PI * 2;
      const endAngle = startAngle + arcSpan;

      // Translucent ring track legible on both light and dark browser tab strips
      ctx.beginPath();
      ctx.arc(32, 32, 22, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(99, 102, 241, 0.28)";
      ctx.lineWidth = 10;
      ctx.stroke();

      // Rotating luminous blue -> indigo -> purple gradient progress arc
      let strokeGrad: CanvasGradient;
      const ctxWithConic = ctx as CanvasRenderingContext2D & {
        createConicGradient?: (startAngle: number, x: number, y: number) => CanvasGradient;
      };
      if (typeof ctxWithConic.createConicGradient === "function") {
        strokeGrad = ctxWithConic.createConicGradient(startAngle + phaseAngle, 32, 32);
        strokeGrad.addColorStop(0, "#3b82f6");
        strokeGrad.addColorStop(0.24, "#6366f1");
        strokeGrad.addColorStop(0.5, "#9333ea");
        strokeGrad.addColorStop(0.72, "#c084fc");
        strokeGrad.addColorStop(0.88, "#60a5fa");
        strokeGrad.addColorStop(1, "#3b82f6");
      } else {
        const dx = Math.cos(phaseAngle) * 26;
        const dy = Math.sin(phaseAngle) * 26;
        strokeGrad = ctx.createLinearGradient(32 - dx, 32 - dy, 32 + dx, 32 + dy);
        strokeGrad.addColorStop(0, "#3b82f6");
        strokeGrad.addColorStop(0.5, "#7c3aed");
        strokeGrad.addColorStop(1, "#c084fc");
      }

      ctx.save();
      ctx.shadowColor = "rgba(124, 58, 237, 0.65)";
      ctx.shadowBlur = 6;
      ctx.beginPath();
      ctx.arc(32, 32, 22, startAngle, endAngle);
      ctx.strokeStyle = strokeGrad;
      ctx.lineWidth = 10.5;
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.restore();

      // Orbiting luminous comet spark along the ring so activity stays unmistakable at 16px
      const sparkAngle = startAngle + phaseAngle;
      const sx = 32 + Math.cos(sparkAngle) * 22;
      const sy = 32 + Math.sin(sparkAngle) * 22;
      const insideArc = phaseAngle <= arcSpan;
      ctx.save();
      ctx.shadowColor = insideArc ? "rgba(192, 132, 252, 0.95)" : "rgba(124, 58, 237, 0.75)";
      ctx.shadowBlur = insideArc ? 7 : 4;
      ctx.beginPath();
      ctx.arc(sx, sy, insideArc ? 4.6 : 3.8, 0, Math.PI * 2);
      ctx.fillStyle = insideArc ? "#ffffff" : "#818cf8";
      ctx.fill();
      ctx.restore();
    } else if (req.kind === "done") {
      ctx.beginPath();
      ctx.arc(32, 32, 27, 0, Math.PI * 2);
      ctx.fillStyle = "#16a34a";
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(19, 33);
      ctx.lineTo(28, 42);
      ctx.lineTo(46, 23);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 7.5;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(32, 32, 27, 0, Math.PI * 2);
      ctx.fillStyle = req.kind === "warning" ? "#d97706" : "#dc2626";
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(32, 17);
      ctx.lineTo(32, 36);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 7.5;
      ctx.lineCap = "round";
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(32, 47, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }

    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

/**
 * Layer 2: Tab-bound dynamic Favicon progress ring & completion checkmark.
 * Safely snapshots & restores original page <link rel~="icon"> tags, and keeps
 * completion/error state visible in background tabs until the user switches back.
 */
export class FaviconProgressIndicator {
  private readonly doc: Document;
  private readonly renderer: FaviconRenderer;
  private readonly animateEnabled: boolean;
  private readonly frameIntervalMs: number;
  private readonly iconCache = new Map<string, string>();
  private active = false;
  private managedLink: HTMLLinkElement | null = null;
  private originalIcons: DetachedIconSnapshot[] = [];
  private headObserver: MutationObserver | null = null;
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private animationTimer: ReturnType<typeof setInterval> | null = null;
  private currentProgress = 8;
  private phaseStep = 0;
  private pendingVisibilityRestoreStatus: "done" | "warning" | "error" | null = null;
  private visibilityListenerAttached = false;
  private lastIconKey = "";

  private readonly onVisibilityChange = (): void => {
    if (!this.pendingVisibilityRestoreStatus) return;
    if (this.doc.visibilityState === "hidden") return;
    const status = this.pendingVisibilityRestoreStatus;
    this.detachVisibilityListener();
    this.scheduleRestore(FAVICON_RESTORE_ON_RETURN_MS[status]);
  };

  constructor(
    doc: Document = document,
    rendererOrOptions?: FaviconRenderer | FaviconIndicatorOptions
  ) {
    this.doc = doc;
    const options: FaviconIndicatorOptions =
      typeof rendererOrOptions === "function"
        ? { renderer: rendererOrOptions }
        : (rendererOrOptions ?? {});
    this.renderer = options.renderer ?? ((req) => renderFaviconToDataUrl(this.doc, req));
    this.animateEnabled = options.animate ?? true;
    this.frameIntervalMs = options.frameIntervalMs ?? FAVICON_ANIMATION_INTERVAL_MS;
  }

  private clearRestoreTimer(): void {
    if (this.restoreTimer) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = null;
    }
  }

  private stopAnimation(): void {
    if (this.animationTimer) {
      clearInterval(this.animationTimer);
      this.animationTimer = null;
    }
    this.phaseStep = 0;
  }

  private shouldAnimate(): boolean {
    if (!this.animateEnabled) return false;
    try {
      const view = this.doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
      if (view?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
        return false;
      }
    } catch {
      // Ignore matchMedia errors in restricted environments
    }
    return true;
  }

  private startAnimation(): void {
    if (this.animationTimer || !this.shouldAnimate()) return;
    this.animationTimer = setInterval(() => {
      if (!this.active || !this.managedLink) {
        this.stopAnimation();
        return;
      }
      this.phaseStep = (this.phaseStep + 1) % FAVICON_ANIMATION_STEPS;
      this.applyRenderedIcon("progress", this.currentProgress, this.phaseStep);
    }, this.frameIntervalMs);
  }

  private detachVisibilityListener(): void {
    this.pendingVisibilityRestoreStatus = null;
    if (this.visibilityListenerAttached) {
      this.doc.removeEventListener?.("visibilitychange", this.onVisibilityChange);
      this.visibilityListenerAttached = false;
    }
  }

  private scheduleRestore(delayMs: number): void {
    this.clearRestoreTimer();
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      this.restoreOriginalIcons();
    }, delayMs);
  }

  private getHead(): HTMLHeadElement | null {
    return this.doc?.head ?? (typeof this.doc?.querySelector === "function" ? this.doc.querySelector("head") : null);
  }

  private activateIfNeeded(): boolean {
    if (this.active) return true;
    if (typeof this.doc?.createElement !== "function") return false;
    const head = this.getHead();
    if (!head || typeof head.querySelectorAll !== "function") return false;

    // Remove any stale fallback link from a prior restore on icon-less pages
    const staleManaged = Array.from(
      head.querySelectorAll('link[data-youcanread-ui="true"]')
    );
    for (const el of staleManaged) {
      el.remove();
    }

    const existingLinks = Array.from(head.querySelectorAll("link")).filter(isIconLinkElement);
    this.originalIcons = existingLinks.map((node) => ({
      node,
      parent: node.parentNode ?? head,
      nextSibling: node.nextSibling
    }));

    for (const entry of this.originalIcons) {
      entry.node.remove();
    }

    const link = this.doc.createElement("link");
    link.rel = "icon";
    link.type = "image/png";
    link.setAttribute("data-youcanread-ui", "true");
    head.appendChild(link);
    this.managedLink = link;

    if (typeof MutationObserver !== "undefined") {
      this.headObserver = new MutationObserver((mutations) => {
        if (!this.active) return;
        for (const mutation of mutations) {
          for (const added of mutation.addedNodes) {
            if (isIconLinkElement(added)) {
              this.originalIcons.push({
                node: added,
                parent: added.parentNode ?? head,
                nextSibling: added.nextSibling
              });
              added.remove();
            }
          }
        }
      });
      this.headObserver.observe(head, { childList: true });
    }

    this.active = true;
    return true;
  }

  private getCachedDataUrl(
    kind: FaviconRenderKind,
    progress: number,
    phaseStep: number
  ): { key: string; url: string | null } {
    const quantized = kind === "progress" ? Math.round(clampProgress(progress) / 2) * 2 : 100;
    const normalizedStep = kind === "progress" ? phaseStep % FAVICON_ANIMATION_STEPS : 0;
    const key = kind === "progress" ? `progress:${quantized}:${normalizedStep}` : kind;
    const cached = this.iconCache.get(key);
    if (cached) {
      return { key, url: cached };
    }
    const rendered = this.renderer({
      kind,
      progress: quantized,
      phase: kind === "progress" ? normalizedStep / FAVICON_ANIMATION_STEPS : 0
    });
    if (rendered) {
      if (this.iconCache.size >= FAVICON_CACHE_MAX_ENTRIES) {
        const oldestKey = this.iconCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.iconCache.delete(oldestKey);
        }
      }
      this.iconCache.set(key, rendered);
    }
    return { key, url: rendered };
  }

  private applyRenderedIcon(kind: FaviconRenderKind, progress: number, phaseStep: number): boolean {
    const { key, url } = this.getCachedDataUrl(kind, progress, phaseStep);
    if (!url) return false;
    if (!this.activateIfNeeded() || !this.managedLink) return false;
    if (key !== this.lastIconKey) {
      this.managedLink.href = url;
      this.lastIconKey = key;
    }
    return true;
  }

  update(update: IndicatorUpdate): void {
    this.clearRestoreTimer();
    this.detachVisibilityListener();

    if (update.status === "info") {
      this.stopAnimation();
      if (this.active) {
        this.restoreOriginalIcons();
      }
      return;
    }

    if (update.status === "progress") {
      const pct = typeof update.progress === "number" ? clampProgress(update.progress) : 8;
      this.currentProgress = pct;
      if (this.applyRenderedIcon("progress", pct, this.phaseStep)) {
        this.startAnimation();
      }
      return;
    }

    this.stopAnimation();
    if (!this.applyRenderedIcon(update.status, 100, 0)) return;

    // Keep completion/error icon visible in background tabs until the user switches back
    if (this.doc.visibilityState === "hidden" && typeof this.doc.addEventListener === "function") {
      this.pendingVisibilityRestoreStatus = update.status;
      this.doc.addEventListener("visibilitychange", this.onVisibilityChange);
      this.visibilityListenerAttached = true;
      return;
    }

    this.scheduleRestore(FAVICON_RESTORE_VISIBLE_MS[update.status]);
  }

  private restoreOriginalIcons(): void {
    this.stopAnimation();
    this.clearRestoreTimer();
    this.detachVisibilityListener();

    if (this.headObserver) {
      this.headObserver.disconnect();
      this.headObserver = null;
    }

    const head = this.getHead();
    const hadOriginals = this.originalIcons.length > 0;

    if (hadOriginals) {
      if (this.managedLink) {
        this.managedLink.remove();
        this.managedLink = null;
      }
      // Restore in reverse order so adjacent siblings retain their exact original positions
      for (let i = this.originalIcons.length - 1; i >= 0; i--) {
        const entry = this.originalIcons[i]!;
        const targetParent =
          entry.parent && (entry.parent as Node).isConnected ? entry.parent : head;
        if (!targetParent) continue;
        if (entry.nextSibling && entry.nextSibling.parentNode === targetParent) {
          targetParent.insertBefore(entry.node, entry.nextSibling);
        } else {
          targetParent.appendChild(entry.node);
        }
      }
      this.originalIcons = [];
    } else if (this.managedLink) {
      // Pages without explicit <link rel="icon"> rely on /favicon.ico; setting href back
      // forces Chrome to drop the data: URL icon and reload the origin's default icon.
      const defaultFavicon = resolveDefaultFaviconHref(this.doc);
      if (defaultFavicon) {
        this.managedLink.removeAttribute("type");
        this.managedLink.href = defaultFavicon;
      } else {
        this.managedLink.remove();
      }
      this.managedLink = null;
    }

    this.active = false;
    this.lastIconKey = "";
  }

  reset(): void {
    this.stopAnimation();
    if (!this.active) {
      this.clearRestoreTimer();
      this.detachVisibilityListener();
      return;
    }
    this.restoreOriginalIcons();
  }
}

function resolveDefaultFaviconHref(doc: Document): string | null {
  try {
    const base = doc.baseURI || doc.location?.href || "";
    if (!base) return null;
    const parsed = new URL("/favicon.ico", base);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Unified top-frame controller coordinating Layer 1 (2px top-edge bar) and
 * Layer 2 (dynamic Tab Favicon progress ring). No-ops safely inside subframes.
 */
export class PageProgressIndicator {
  private readonly topBar: TopProgressBar;
  private readonly favicon: FaviconProgressIndicator;
  private readonly isTopFrame: () => boolean;

  constructor(options?: {
    doc?: Document;
    isTopFrame?: () => boolean;
    faviconRenderer?: FaviconRenderer;
  }) {
    const doc = options?.doc ?? document;
    this.topBar = new TopProgressBar(doc);
    this.favicon = new FaviconProgressIndicator(doc, options?.faviconRenderer);
    this.isTopFrame = options?.isTopFrame ?? (() => window === window.top);
  }

  update(update: IndicatorUpdate): void {
    if (!this.isTopFrame()) return;
    this.topBar.update(update);
    this.favicon.update(update);
  }

  reset(): void {
    if (!this.isTopFrame()) return;
    this.topBar.reset();
    this.favicon.reset();
  }
}
