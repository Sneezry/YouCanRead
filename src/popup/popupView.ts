import { t } from "../shared/i18n.js";
import { getTargetLanguageLabel } from "../shared/languages.js";
import { clampProgress } from "../shared/progress.js";
import type { ExtensionSettings, TabProgressState } from "../shared/types.js";

export type PopupPhase =
  | "unauthenticated"
  | "unsupported"
  | "idle"
  | "info"
  | "progress"
  | "done"
  | "warning"
  | "error";

export type PopupActionId =
  | "translate"
  | "retranslate"
  | "cancel"
  | "restore"
  | "open-options";

export interface PopupButtonSpec {
  id: PopupActionId;
  label: string;
  tone: "primary" | "secondary";
}

export interface PopupViewModel {
  phase: PopupPhase;
  dotTone: "idle" | "progress" | "done" | "warning" | "error";
  title: string;
  host: string;
  message: string;
  messageTone: "normal" | "error";
  progress: number | null;
  primaryButton: PopupButtonSpec | null;
  secondaryButton: PopupButtonSpec | null;
}

export interface PopupViewInput {
  tabUrl?: string;
  settings: ExtensionSettings;
  tabProgress: TabProgressState | null;
  siteCacheCleared?: boolean;
}

export function isTranslatableTabUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return true;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "chromewebstore.google.com") return false;
    if (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore")) return false;
    if (host === "microsoftedge.microsoft.com" && parsed.pathname.startsWith("/addons")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function extractTabDisplayHost(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return t("popupLocalFile");
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname;
    }
    return "";
  } catch {
    return "";
  }
}

const SETTINGS_ERROR_RE = /登录|登入|模型|设置|設定|sign\s*in|log\s*in|model|setting|copilot/i;

function isSettingsRelatedError(message: string): boolean {
  return (
    message === t("errorLoginRequired") ||
    message === t("errorSignInFirst") ||
    message === t("errorModelRequired") ||
    SETTINGS_ERROR_RE.test(message)
  );
}

export function resolvePopupViewModel(input: PopupViewInput): PopupViewModel {
  const { tabUrl, settings, tabProgress } = input;
  const targetLangLabel = getTargetLanguageLabel(settings.targetLanguage);
  const langLabel = tabProgress?.targetLanguageLabel || targetLangLabel;
  const host = extractTabDisplayHost(tabUrl);

  if (!settings.auth?.accessToken) {
    return {
      phase: "unauthenticated",
      dotTone: "idle",
      title: t("popupUnauthTitle"),
      host,
      message: t("popupUnauthMessage"),
      messageTone: "normal",
      progress: null,
      primaryButton: { id: "open-options", label: t("popupSignInButton"), tone: "primary" },
      secondaryButton: null
    };
  }

  if (!isTranslatableTabUrl(tabUrl)) {
    return {
      phase: "unsupported",
      dotTone: "idle",
      title: t("popupUnsupportedTitle"),
      host: "",
      message: "",
      messageTone: "normal",
      progress: null,
      primaryButton: null,
      secondaryButton: null
    };
  }

  if (!tabProgress || tabProgress.status === "idle") {
    return {
      phase: "idle",
      dotTone: "idle",
      title: t("popupIdleTitle"),
      host,
      message: "",
      messageTone: "normal",
      progress: null,
      primaryButton: { id: "translate", label: t("popupTranslateTo", targetLangLabel), tone: "primary" },
      secondaryButton: null
    };
  }

  if (tabProgress.status === "progress") {
    const pct =
      typeof tabProgress.progress === "number" ? clampProgress(tabProgress.progress) : 8;
    return {
      phase: "progress",
      dotTone: "progress",
      title: t("popupTranslatingTitle"),
      host,
      message: tabProgress.message,
      messageTone: "normal",
      progress: pct,
      primaryButton: null,
      secondaryButton: { id: "cancel", label: t("popupCancelButton"), tone: "secondary" }
    };
  }

  if (tabProgress.status === "done") {
    const doneTitle = t("popupDoneTitle", langLabel);
    return {
      phase: "done",
      dotTone: "done",
      title: doneTitle,
      host,
      message:
        tabProgress.message && tabProgress.message !== doneTitle
          ? tabProgress.message
          : "",
      messageTone: "normal",
      progress: null,
      primaryButton: input.siteCacheCleared
        ? { id: "retranslate", label: t("popupRetranslateButton"), tone: "primary" }
        : null,
      secondaryButton: { id: "restore", label: t("popupRestoreButton"), tone: "secondary" }
    };
  }

  if (tabProgress.status === "warning") {
    return {
      phase: "warning",
      dotTone: "warning",
      title: t("popupWarningTitle"),
      host,
      message: tabProgress.message,
      messageTone: "normal",
      progress: null,
      primaryButton: { id: "retranslate", label: t("popupRetranslateButton"), tone: "primary" },
      secondaryButton: { id: "restore", label: t("popupRestoreButton"), tone: "secondary" }
    };
  }

  if (tabProgress.status === "error") {
    const needsSettings = isSettingsRelatedError(tabProgress.message);
    return {
      phase: "error",
      dotTone: "error",
      title: t("popupErrorTitle"),
      host,
      message: tabProgress.message,
      messageTone: "error",
      progress: null,
      primaryButton: needsSettings
        ? { id: "open-options", label: t("actionOpenSettings"), tone: "primary" }
        : { id: "translate", label: t("actionRetry"), tone: "primary" },
      secondaryButton: needsSettings
        ? { id: "translate", label: t("actionRetry"), tone: "secondary" }
        : null
    };
  }

  // status === "info" (e.g., no translation needed)
  return {
    phase: "info",
    dotTone: "idle",
    title: tabProgress.message || t("popupIdleTitle"),
    host,
    message: "",
    messageTone: "normal",
    progress: null,
    primaryButton: { id: "translate", label: t("popupTranslateTo", targetLangLabel), tone: "primary" },
    secondaryButton: null
  };
}
