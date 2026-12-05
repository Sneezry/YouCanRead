import type { ContextProgressStage } from "./types.js";

export function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function contextStageToProgress(stage: ContextProgressStage): number {
  switch (stage) {
    case "analyzing":
      return 10;
    case "searching":
      return 18;
    case "refining":
      return 26;
  }
}

export function computeTranslationProgress(
  done: number,
  total: number,
  mode: "initial" | "incremental"
): number {
  if (total <= 0) {
    return mode === "initial" ? 50 : 25;
  }
  const ratio = Math.max(0, Math.min(1, done / total));
  if (mode === "initial") {
    return clampProgress(30 + ratio * 68);
  }
  return clampProgress(5 + ratio * 93);
}
