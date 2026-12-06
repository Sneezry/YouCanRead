import { t } from "../shared/i18n.js";
import type { DeviceFlowState, GitHubAuthState, GitHubUser } from "../shared/types.js";

export type AuthUiPhase = "loading" | "signed-out" | "device-flow" | "signed-in";

export interface AuthUiViewModel {
  phase: AuthUiPhase;
  showLoading: boolean;
  showSignedOut: boolean;
  showDeviceFlow: boolean;
  showSignedIn: boolean;
  userCode: string;
  verificationUri: string;
  expiresAt: number | null;
  avatarUrl: string;
  avatarFallbackText: string;
  displayName: string;
  providerLabel: string;
  errorMessage: string;
}

export interface AuthStageElementLike {
  setAttribute(name: string, value: string): void;
}

export interface HideableElementLike {
  hidden: boolean;
}

export interface TextElementLike extends HideableElementLike {
  textContent: string | null;
}

export interface AvatarImageElementLike extends HideableElementLike {
  alt: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface AuthUiElements {
  authStageEl: AuthStageElementLike;
  authLoadingEl: HideableElementLike;
  authSignedOutEl: HideableElementLike;
  authDeviceFlowEl: HideableElementLike;
  authSignedInEl: HideableElementLike;
  authErrorEl: TextElementLike;
  deviceCodeEl: TextElementLike;
  deviceExpiryEl: TextElementLike;
  deviceStatusEl: TextElementLike;
  userAvatarEl: AvatarImageElementLike;
  userAvatarFallbackEl: TextElementLike;
  userNameEl: TextElementLike;
  userProviderEl: TextElementLike;
}

export interface AvatarLoadState {
  failedUrl: string;
}

export const DEFAULT_VERIFICATION_URI = "https://github.com/login/device";

export function getExpiredDeviceCodeMessage(): string {
  return t("authDeviceCodeExpired");
}

export function getDefaultDeviceStatusMessage(): string {
  return t("authDeviceStatusPrompt");
}

function sanitizeAvatarUrl(rawUrl?: string): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

export function computeAvatarInitial(user: GitHubUser): string {
  const raw = (user.name || user.login || "").trim().replace(/^@+/, "");
  if (!raw) return "G";
  const firstChar = Array.from(raw)[0];
  return firstChar ? firstChar.toUpperCase() : "G";
}

export function formatRemainingDeviceTime(
  expiresAt: number | null | undefined,
  nowMs = Date.now()
): string {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return "";
  }
  const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (remainingSec <= 0) {
    return t("authDeviceTimeExpired");
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return t("authDeviceTimeRemaining", `${mins}:${String(secs).padStart(2, "0")}`);
}

export function resolveAuthUiViewModel(
  auth: GitHubAuthState | null,
  deviceState?: DeviceFlowState,
  nowMs = Date.now()
): AuthUiViewModel {
  if (auth?.accessToken) {
    const { user, provider } = auth;
    const displayName = user.name ? `${user.name} (@${user.login})` : `@${user.login}`;
    return {
      phase: "signed-in",
      showLoading: false,
      showSignedOut: false,
      showDeviceFlow: false,
      showSignedIn: true,
      userCode: "",
      verificationUri: DEFAULT_VERIFICATION_URI,
      expiresAt: null,
      avatarUrl: sanitizeAvatarUrl(user.avatarUrl),
      avatarFallbackText: computeAvatarInitial(user),
      displayName,
      providerLabel: provider === "copilot" ? "GitHub Copilot" : "GitHub Models",
      errorMessage: ""
    };
  }

  if (deviceState?.status === "pending" && deviceState.userCode) {
    const expiresAt =
      typeof deviceState.expiresAt === "number" && Number.isFinite(deviceState.expiresAt)
        ? deviceState.expiresAt
        : null;

    if (expiresAt !== null && nowMs >= expiresAt) {
      return {
        phase: "signed-out",
        showLoading: false,
        showSignedOut: true,
        showDeviceFlow: false,
        showSignedIn: false,
        userCode: "",
        verificationUri: DEFAULT_VERIFICATION_URI,
        expiresAt: null,
        avatarUrl: "",
        avatarFallbackText: "",
        displayName: "",
        providerLabel: "",
        errorMessage: getExpiredDeviceCodeMessage()
      };
    }

    return {
      phase: "device-flow",
      showLoading: false,
      showSignedOut: false,
      showDeviceFlow: true,
      showSignedIn: false,
      userCode: deviceState.userCode,
      verificationUri: deviceState.verificationUri || DEFAULT_VERIFICATION_URI,
      expiresAt,
      avatarUrl: "",
      avatarFallbackText: "",
      displayName: "",
      providerLabel: "",
      errorMessage: ""
    };
  }

  return {
    phase: "signed-out",
    showLoading: false,
    showSignedOut: true,
    showDeviceFlow: false,
    showSignedIn: false,
    userCode: "",
    verificationUri: DEFAULT_VERIFICATION_URI,
    expiresAt: null,
    avatarUrl: "",
    avatarFallbackText: "",
    displayName: "",
    providerLabel: "",
    errorMessage: deviceState?.status === "error" && deviceState.error ? deviceState.error : ""
  };
}

export function applyAuthUiToElements(
  elements: AuthUiElements,
  view: AuthUiViewModel,
  avatarState: AvatarLoadState,
  options: { nowMs?: number; preserveDeviceStatus?: boolean } = {}
): void {
  const { nowMs = Date.now(), preserveDeviceStatus = false } = options;

  elements.authStageEl.setAttribute("data-auth-state", view.phase);
  elements.authLoadingEl.hidden = !view.showLoading;
  elements.authSignedOutEl.hidden = !view.showSignedOut;
  elements.authDeviceFlowEl.hidden = !view.showDeviceFlow;
  elements.authSignedInEl.hidden = !view.showSignedIn;

  if (view.phase === "signed-in") {
    elements.deviceCodeEl.textContent = "";
    elements.deviceExpiryEl.textContent = "";
    elements.deviceExpiryEl.hidden = true;
    elements.deviceStatusEl.textContent = "";

    elements.userNameEl.textContent = view.displayName;
    elements.userProviderEl.textContent = view.providerLabel;
    elements.userAvatarFallbackEl.textContent = view.avatarFallbackText;

    if (view.avatarUrl && view.avatarUrl !== avatarState.failedUrl) {
      if (elements.userAvatarEl.getAttribute("src") !== view.avatarUrl) {
        elements.userAvatarEl.setAttribute("src", view.avatarUrl);
      }
      elements.userAvatarEl.alt = view.displayName;
      elements.userAvatarEl.hidden = false;
      elements.userAvatarFallbackEl.hidden = true;
    } else {
      elements.userAvatarEl.removeAttribute("src");
      elements.userAvatarEl.alt = "";
      elements.userAvatarEl.hidden = true;
      elements.userAvatarFallbackEl.hidden = false;
    }
  } else if (view.phase === "device-flow") {
    elements.userAvatarEl.removeAttribute("src");
    elements.userAvatarEl.alt = "";
    elements.userAvatarEl.hidden = true;
    elements.userAvatarFallbackEl.textContent = "";
    elements.userAvatarFallbackEl.hidden = true;
    elements.userNameEl.textContent = "";
    elements.userProviderEl.textContent = "";

    elements.deviceCodeEl.textContent = view.userCode;
    const remainingText = formatRemainingDeviceTime(view.expiresAt, nowMs);
    elements.deviceExpiryEl.textContent = remainingText;
    elements.deviceExpiryEl.hidden = !remainingText;
    if (!preserveDeviceStatus || !elements.deviceStatusEl.textContent) {
      elements.deviceStatusEl.textContent = getDefaultDeviceStatusMessage();
    }
  } else {
    elements.userAvatarEl.removeAttribute("src");
    elements.userAvatarEl.alt = "";
    elements.userAvatarEl.hidden = true;
    elements.userAvatarFallbackEl.textContent = "";
    elements.userAvatarFallbackEl.hidden = true;
    elements.userNameEl.textContent = "";
    elements.userProviderEl.textContent = "";

    elements.deviceCodeEl.textContent = "";
    elements.deviceExpiryEl.textContent = "";
    elements.deviceExpiryEl.hidden = true;
    elements.deviceStatusEl.textContent = "";
  }

  elements.authErrorEl.textContent = view.errorMessage;
  elements.authErrorEl.hidden = !view.errorMessage;
}
