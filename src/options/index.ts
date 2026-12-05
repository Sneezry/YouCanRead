import { formatContextMenuTitle, getTargetLanguage, TARGET_LANGUAGES } from "../shared/languages.js";
import {
  CACHE_SIZE_PRESETS_MB,
  formatCacheBytes,
  getPersistentCache,
  normalizeCacheMaxSizeMb
} from "../shared/persistentCache.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import { getDeviceFlowState, getSettings, saveSettings } from "../shared/storage.js";
import {
  clearTokenUsageStore,
  computeCacheHitRate,
  formatCompactTokens,
  formatDateTime,
  formatExactTokens,
  formatPercent,
  getTokenUsageStore,
  TOKEN_USAGE_STORAGE_KEY
} from "../shared/tokenStats.js";
import type {
  BackgroundRequest,
  DeviceFlowState,
  ExtensionSettings,
  PersistentCacheStats,
  TokenUsageStore
} from "../shared/types.js";

const menuPreviewEl = document.getElementById("menu-preview") as HTMLSpanElement;

const authSignedOutEl = document.getElementById("auth-signed-out") as HTMLDivElement;
const authDeviceFlowEl = document.getElementById("auth-device-flow") as HTMLDivElement;
const authSignedInEl = document.getElementById("auth-signed-in") as HTMLDivElement;
const authErrorEl = document.getElementById("auth-error") as HTMLParagraphElement;

const btnLoginEl = document.getElementById("btn-github-login") as HTMLButtonElement;
const btnOpenVerifyEl = document.getElementById("btn-open-verify") as HTMLButtonElement;
const btnCancelLoginEl = document.getElementById("btn-cancel-login") as HTMLButtonElement;
const btnLogoutEl = document.getElementById("btn-github-logout") as HTMLButtonElement;

const deviceCodeEl = document.getElementById("device-code") as HTMLElement;
const deviceStatusEl = document.getElementById("device-status") as HTMLParagraphElement;

const userAvatarEl = document.getElementById("user-avatar") as HTMLImageElement;
const userNameEl = document.getElementById("user-name") as HTMLSpanElement;
const userProviderEl = document.getElementById("user-provider") as HTMLSpanElement;

const selectModelEl = document.getElementById("select-model") as HTMLSelectElement;
const btnRefreshModelsEl = document.getElementById("btn-refresh-models") as HTMLButtonElement;
const modelStatusEl = document.getElementById("model-status") as HTMLParagraphElement;

const selectLanguageEl = document.getElementById("select-language") as HTMLSelectElement;
const languageStatusEl = document.getElementById("language-status") as HTMLParagraphElement;

const toggleNotificationsEl = document.getElementById("toggle-notifications") as HTMLInputElement;
const notificationsLabelEl = document.getElementById("notifications-label") as HTMLSpanElement;
const notificationsStatusEl = document.getElementById("notifications-status") as HTMLParagraphElement;

const selectCacheLimitEl = document.getElementById("select-cache-limit") as HTMLSelectElement;
const btnClearCacheEl = document.getElementById("btn-clear-cache") as HTMLButtonElement;
const cacheUsageSummaryEl = document.getElementById("cache-usage-summary") as HTMLSpanElement;
const cacheUsageRatioEl = document.getElementById("cache-usage-ratio") as HTMLSpanElement;
const cacheBarFillEl = document.getElementById("cache-bar-fill") as HTMLDivElement;
const cacheUsageDetailEl = document.getElementById("cache-usage-detail") as HTMLDivElement;
const cacheStatusEl = document.getElementById("cache-status") as HTMLParagraphElement;

const usageTotalTokensEl = document.getElementById("usage-total-tokens") as HTMLElement;
const usageTotalRequestsEl = document.getElementById("usage-total-requests") as HTMLSpanElement;
const usageInputTokensEl = document.getElementById("usage-input-tokens") as HTMLElement;
const usageCacheRateEl = document.getElementById("usage-cache-rate") as HTMLSpanElement;
const usageOutputTokensEl = document.getElementById("usage-output-tokens") as HTMLElement;
const usageReasoningSubEl = document.getElementById("usage-reasoning-sub") as HTMLSpanElement;
const usagePageCountEl = document.getElementById("usage-page-count") as HTMLElement;
const usageModelCountEl = document.getElementById("usage-model-count") as HTMLSpanElement;
const usageEmptyEl = document.getElementById("usage-empty") as HTMLDivElement;
const usageModelTableWrapEl = document.getElementById("usage-model-table-wrap") as HTMLDivElement;
const usageModelTbodyEl = document.getElementById("usage-model-tbody") as HTMLTableSectionElement;
const usageUpdatedEl = document.getElementById("usage-updated") as HTMLSpanElement;
const btnClearUsageEl = document.getElementById("btn-clear-usage") as HTMLButtonElement;

let currentVerificationUri = "https://github.com/login/device";
let currentUserCode = "";
let pollTimer: ReturnType<typeof setInterval> | null = null;

async function callBackground<T>(req: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(req);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      // Fallback directly to chrome.storage if the MV3 Service Worker is temporarily wedged
      // so the options UI remains responsive for settings & usage inspection.
      switch (req.type) {
        case "GET_SETTINGS":
          return (await getSettings()) as unknown as T;
        case "GET_DEVICE_FLOW_STATE":
          return (await getDeviceFlowState()) as unknown as T;
        case "GET_TOKEN_USAGE":
          return (await getTokenUsageStore()) as unknown as T;
        case "CLEAR_TOKEN_USAGE":
          return (await clearTokenUsageStore()) as unknown as T;
        case "SET_MODEL":
          return (await saveSettings({ selectedModel: req.modelId })) as unknown as T;
        case "SET_TARGET_LANGUAGE": {
          const lang = getTargetLanguage(req.languageCode);
          const next = await saveSettings({ targetLanguage: lang.code });
          try {
            await chrome.contextMenus?.update("youcanread-translate-page", {
              title: formatContextMenuTitle(lang.code)
            });
          } catch {
            // Context menu sync will catch up once SW restarts
          }
          return next as unknown as T;
        }
        case "SET_ENABLE_NOTIFICATIONS":
          return (await saveSettings({ enableNotifications: Boolean(req.enabled) })) as unknown as T;
        case "GET_CACHE_STATS": {
          const s = await getSettings();
          return (await getPersistentCache().getStats(s.cacheMaxSizeMb)) as unknown as T;
        }
        case "SET_CACHE_MAX_SIZE_MB": {
          const limitMb = normalizeCacheMaxSizeMb(req.maxSizeMb);
          const next = await saveSettings({ cacheMaxSizeMb: limitMb });
          const stats = await getPersistentCache().enforceLimit(next.cacheMaxSizeMb);
          return { settings: next, stats } as unknown as T;
        }
        case "CLEAR_PERSISTENT_CACHE": {
          const s = await getSettings();
          return (await getPersistentCache().clearAll(s.cacheMaxSizeMb)) as unknown as T;
        }
        default:
          break;
      }
    }
    throw error;
  }
}

function showStatus(el: HTMLParagraphElement, message: string, isOk = false, autoHideMs = 0): void {
  el.textContent = message;
  el.className = isOk ? "status-text ok" : "status-text";
  el.hidden = !message;
  if (autoHideMs > 0) {
    setTimeout(() => {
      if (el.textContent === message) {
        el.hidden = true;
      }
    }, autoHideMs);
  }
}

function showAuthError(message: string): void {
  authErrorEl.textContent = message;
  authErrorEl.hidden = !message;
}

function stopPollingDeviceState(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function renderLanguageOptions(selectedCode: string): void {
  if (selectLanguageEl.options.length === 0) {
    for (const lang of TARGET_LANGUAGES) {
      const option = document.createElement("option");
      option.value = lang.code;
      option.textContent =
        lang.menuLabel === lang.nativeName
          ? lang.menuLabel
          : `${lang.menuLabel} (${lang.nativeName})`;
      selectLanguageEl.appendChild(option);
    }
  }
  selectLanguageEl.value = selectedCode;
  menuPreviewEl.textContent = formatContextMenuTitle(selectedCode);
}

function renderNotificationToggle(enabled: boolean): void {
  toggleNotificationsEl.checked = enabled;
  toggleNotificationsEl.setAttribute("aria-checked", enabled ? "true" : "false");
  notificationsLabelEl.textContent = enabled ? "已开启" : "已关闭";
}

function formatCachePresetLabel(mb: number): string {
  switch (mb) {
    case 0:
      return "关闭持久化（仅会话内临时缓存）";
    case 10:
      return "10 MB（轻量，约 12–20 万条译文）";
    case 25:
      return "25 MB（标准，约 30–50 万条译文）";
    case 50:
      return "50 MB（推荐默认，约 60–100 万条译文）";
    case 100:
      return "100 MB（较大，适合重度阅读）";
    case 200:
      return "200 MB（性能安全上限）";
    default:
      return `${mb} MB`;
  }
}

function renderCacheLimitOptions(selectedMb: number): void {
  const normalized = normalizeCacheMaxSizeMb(selectedMb);
  if (selectCacheLimitEl.options.length === 0) {
    for (const preset of CACHE_SIZE_PRESETS_MB) {
      const opt = document.createElement("option");
      opt.value = String(preset);
      opt.textContent = formatCachePresetLabel(preset);
      selectCacheLimitEl.appendChild(opt);
    }
  }
  const hasOption = Array.from(selectCacheLimitEl.options).some(
    (o) => Number(o.value) === normalized
  );
  if (!hasOption) {
    const custom = document.createElement("option");
    custom.value = String(normalized);
    custom.textContent = formatCachePresetLabel(normalized);
    selectCacheLimitEl.appendChild(custom);
  }
  selectCacheLimitEl.value = String(normalized);
}

function renderCacheStats(stats: PersistentCacheStats): void {
  renderCacheLimitOptions(stats.maxSizeMb);

  const hasStoredData =
    stats.totalBytes > 0 || stats.bundleCount > 0 || stats.contentEntryCount > 0;
  btnClearCacheEl.disabled = !hasStoredData && stats.hitCount === 0;

  if (!stats.enabled || stats.maxBytes <= 0) {
    cacheUsageSummaryEl.textContent = "持久化缓存已关闭（仅使用当前会话内存缓存）";
    cacheUsageRatioEl.textContent = "";
    cacheBarFillEl.style.width = "0%";
    cacheBarFillEl.className = "cache-bar-fill";
    cacheUsageDetailEl.textContent =
      "开启后可在关闭浏览器后继续复用历史页面译文、站点 UI 与跨页长文句库。";
    return;
  }

  const pct = stats.maxBytes > 0 ? Math.min(100, (stats.totalBytes / stats.maxBytes) * 100) : 0;
  cacheUsageSummaryEl.textContent = `已用 ${formatCacheBytes(stats.totalBytes)} / ${stats.maxSizeMb} MB (${pct.toFixed(1)}%)`;

  if (stats.totalRawBytes > stats.totalBytes && stats.totalBytes > 0) {
    const ratio = stats.totalRawBytes / stats.totalBytes;
    const saved = stats.totalRawBytes - stats.totalBytes;
    cacheUsageRatioEl.textContent = `压缩 ${ratio.toFixed(1)}× · 省 ${formatCacheBytes(saved)}`;
  } else {
    cacheUsageRatioEl.textContent = "";
  }

  cacheBarFillEl.style.width = `${Math.max(stats.totalBytes > 0 ? 1.5 : 0, pct)}%`;
  cacheBarFillEl.className = pct >= 85 ? "cache-bar-fill warn" : "cache-bar-fill";

  const parts: string[] = [
    `页面 ${formatExactTokens(stats.routeBundleCount)}`,
    `站点 UI ${formatExactTokens(stats.originUiBundleCount)}`,
    `跨页句库 ${formatExactTokens(stats.contentEntryCount)}`,
    `上下文 ${formatExactTokens(stats.briefCount)}`
  ];
  if (stats.hitCount > 0) {
    parts.push(`累计命中 ${formatExactTokens(stats.hitCount)} 次`);
  }
  cacheUsageDetailEl.textContent = parts.join(" · ");
}

async function refreshCacheStats(): Promise<void> {
  try {
    const stats = await callBackground<PersistentCacheStats>({ type: "GET_CACHE_STATS" });
    renderCacheStats(stats);
  } catch {
    // Ignore transient refresh errors
  }
}

function renderTokenUsage(store: TokenUsageStore): void {
  const { totals } = store;
  const models = Object.values(store.byModel).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount
  );
  const pageCount = Object.keys(store.pages).length;
  const cacheRate = computeCacheHitRate(totals.inputTokens, totals.cachedInputTokens);

  usageTotalTokensEl.textContent = formatCompactTokens(totals.totalTokens);
  usageTotalTokensEl.title = `${formatExactTokens(totals.totalTokens)} tokens`;
  usageTotalRequestsEl.textContent = `${formatExactTokens(totals.requestCount)} 次请求`;

  usageInputTokensEl.textContent = formatCompactTokens(totals.inputTokens);
  usageInputTokensEl.title = `总输入 ${formatExactTokens(totals.inputTokens)} · 缓存命中 ${formatExactTokens(totals.cachedInputTokens)}`;
  usageCacheRateEl.textContent =
    totals.cachedInputTokens > 0
      ? `缓存命中 ${formatCompactTokens(totals.cachedInputTokens)} (${formatPercent(cacheRate)})`
      : "缓存命中 0%";
  usageCacheRateEl.className = totals.cachedInputTokens > 0 ? "kpi-sub hit" : "kpi-sub";

  usageOutputTokensEl.textContent = formatCompactTokens(totals.outputTokens);
  usageOutputTokensEl.title = `总输出 ${formatExactTokens(totals.outputTokens)}${
    totals.reasoningTokens > 0 ? ` · 含思考 ${formatExactTokens(totals.reasoningTokens)}` : ""
  }`;
  usageReasoningSubEl.textContent =
    totals.reasoningTokens > 0
      ? `含思考 ${formatCompactTokens(totals.reasoningTokens)}`
      : "正文与摘要输出";

  usagePageCountEl.textContent = formatExactTokens(pageCount);
  usageModelCountEl.textContent = `${models.length} 个模型`;

  const hasData = totals.requestCount > 0 || models.length > 0;
  usageEmptyEl.hidden = hasData;
  usageModelTableWrapEl.hidden = !hasData;
  btnClearUsageEl.hidden = !hasData;
  usageUpdatedEl.textContent =
    hasData && store.updatedAt > 0
      ? `最近更新：${formatDateTime(store.updatedAt)}`
      : "尚未产生统计记录";

  usageModelTbodyEl.textContent = "";
  if (!hasData) return;

  const grandTotal = Math.max(1, totals.totalTokens);

  for (const m of models) {
    const tr = document.createElement("tr");
    tr.className = "model-row-clickable";
    tr.title = `点击查看「${m.modelName || m.modelId}」的各网页消耗详情`;
    tr.addEventListener("click", () => {
      window.open(`usage.html?model=${encodeURIComponent(m.modelId)}`, "_blank", "noopener");
    });

    // Column 1: Model name + share bar
    const tdModel = document.createElement("td");
    const modelCell = document.createElement("div");
    modelCell.className = "model-cell";

    const topRow = document.createElement("div");
    topRow.className = "model-cell-top";
    const nameEl = document.createElement("span");
    nameEl.className = "model-name";
    nameEl.textContent = m.modelName || m.modelId;
    topRow.appendChild(nameEl);

    if (m.modelName && m.modelName !== m.modelId) {
      const idEl = document.createElement("span");
      idEl.className = "model-id-tag";
      idEl.textContent = m.modelId;
      topRow.appendChild(idEl);
    }
    modelCell.appendChild(topRow);

    const sharePct = Math.min(100, Math.max(0, (m.totalTokens / grandTotal) * 100));
    const bar = document.createElement("div");
    bar.className = "share-bar";
    bar.title = `占比 ${formatPercent(sharePct)}`;
    const fill = document.createElement("div");
    fill.className = "share-bar-fill";
    fill.style.width = `${Math.max(m.totalTokens > 0 ? 2 : 0, sharePct)}%`;
    bar.appendChild(fill);
    modelCell.appendChild(bar);
    tdModel.appendChild(modelCell);
    tr.appendChild(tdModel);

    // Column 2: Input + cached
    const tdInput = document.createElement("td");
    tdInput.className = "num";
    tdInput.title = `输入 ${formatExactTokens(m.inputTokens)} · 缓存命中 ${formatExactTokens(m.cachedInputTokens)}${
      m.cacheCreationTokens > 0
        ? ` · 缓存写入 ${formatExactTokens(m.cacheCreationTokens)}`
        : ""
    }`;
    tdInput.append(document.createTextNode(formatExactTokens(m.inputTokens)));
    if (m.cachedInputTokens > 0) {
      const sub = document.createElement("span");
      sub.className = "cell-sub cache-hit";
      const rate = computeCacheHitRate(m.inputTokens, m.cachedInputTokens);
      sub.textContent = `缓存 ${formatCompactTokens(m.cachedInputTokens)} (${formatPercent(rate)})`;
      tdInput.appendChild(sub);
    }
    tr.appendChild(tdInput);

    // Column 3: Output (+ reasoning)
    const tdOutput = document.createElement("td");
    tdOutput.className = "num";
    tdOutput.title = `输出 ${formatExactTokens(m.outputTokens)}${
      m.reasoningTokens > 0 ? ` · 含思考 ${formatExactTokens(m.reasoningTokens)}` : ""
    }`;
    tdOutput.append(document.createTextNode(formatExactTokens(m.outputTokens)));
    if (m.reasoningTokens > 0) {
      const sub = document.createElement("span");
      sub.className = "cell-sub";
      sub.textContent = `思考 ${formatCompactTokens(m.reasoningTokens)}`;
      tdOutput.appendChild(sub);
    }
    tr.appendChild(tdOutput);

    // Column 4: Total
    const tdTotal = document.createElement("td");
    tdTotal.className = "num";
    const strong = document.createElement("strong");
    strong.textContent = formatExactTokens(m.totalTokens);
    tdTotal.appendChild(strong);
    const shareSub = document.createElement("span");
    shareSub.className = "cell-sub";
    shareSub.textContent = formatPercent(sharePct);
    tdTotal.appendChild(shareSub);
    tr.appendChild(tdTotal);

    // Column 5: Requests
    const tdReqs = document.createElement("td");
    tdReqs.className = "num";
    tdReqs.title = `上下文分析 ${m.contextRequests} 次 · 正文翻译 ${m.translationRequests} 次`;
    tdReqs.textContent = formatExactTokens(m.requestCount);
    tr.appendChild(tdReqs);

    usageModelTbodyEl.appendChild(tr);
  }
}

async function refreshTokenUsage(): Promise<void> {
  try {
    const store = await callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" });
    renderTokenUsage(store);
  } catch {
    // Ignore transient refresh errors
  }
}

function renderSettings(settings: ExtensionSettings, deviceState?: DeviceFlowState): void {
  renderLanguageOptions(settings.targetLanguage);
  renderNotificationToggle(Boolean(settings.enableNotifications));
  renderCacheLimitOptions(settings.cacheMaxSizeMb);

  const isLoggedIn = Boolean(settings.auth?.accessToken);
  const isPending = !isLoggedIn && deviceState?.status === "pending";

  authSignedInEl.hidden = !isLoggedIn;
  authDeviceFlowEl.hidden = !isPending;
  authSignedOutEl.hidden = isLoggedIn || isPending;

  if (isLoggedIn && settings.auth) {
    const { user, provider } = settings.auth;
    userAvatarEl.src = user.avatarUrl || "icons/icon-48.png";
    userAvatarEl.alt = user.login;
    userNameEl.textContent = user.name ? `${user.name} (@${user.login})` : `@${user.login}`;
    userProviderEl.textContent =
      provider === "copilot" ? "GitHub Copilot" : "GitHub Models";
    showAuthError("");
  } else if (isPending && deviceState) {
    currentUserCode = deviceState.userCode || "";
    currentVerificationUri = deviceState.verificationUri || "https://github.com/login/device";
    deviceCodeEl.textContent = currentUserCode;
    deviceStatusEl.textContent = "等待在 GitHub 页面完成设备授权…";
    showAuthError("");
  } else if (deviceState?.status === "error" && deviceState.error) {
    showAuthError(deviceState.error);
  }

  // Model selector (Setting 2)
  selectModelEl.innerHTML = "";
  if (!isLoggedIn) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "请先登录 GitHub";
    selectModelEl.appendChild(opt);
    selectModelEl.disabled = true;
    btnRefreshModelsEl.disabled = true;
    return;
  }

  btnRefreshModelsEl.disabled = false;
  if (settings.cachedModels.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无可用模型，请点击刷新";
    selectModelEl.appendChild(opt);
    selectModelEl.disabled = true;
    return;
  }

  selectModelEl.disabled = false;
  for (const model of settings.cachedModels) {
    const opt = document.createElement("option");
    opt.value = model.id;
    opt.textContent = model.vendor ? `${model.name} (${model.vendor})` : model.name;
    selectModelEl.appendChild(opt);
  }
  if (settings.selectedModel) {
    selectModelEl.value = settings.selectedModel;
  }
}

function startPollingDeviceState(): void {
  stopPollingDeviceState();
  pollTimer = setInterval(() => {
    void (async () => {
      try {
        const state = await callBackground<DeviceFlowState>({ type: "GET_DEVICE_FLOW_STATE" });
        if (state.status === "authorized") {
          stopPollingDeviceState();
          const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
          renderSettings(settings, { status: "idle" });
          showStatus(modelStatusEl, "已同步账号可用模型列表", true, 2500);
        } else if (state.status === "error") {
          stopPollingDeviceState();
          const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
          renderSettings(settings, state);
        } else if (state.status === "idle") {
          stopPollingDeviceState();
          const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
          renderSettings(settings, state);
        }
      } catch {
        // Retry on next tick
      }
    })();
  }, 1500);
}

btnLoginEl.addEventListener("click", () => {
  void (async () => {
    btnLoginEl.disabled = true;
    showAuthError("");
    try {
      const flow = await callBackground<{
        userCode: string;
        verificationUri: string;
        expiresAt: number;
      }>({ type: "START_GITHUB_LOGIN" });

      const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
      renderSettings(settings, {
        status: "pending",
        userCode: flow.userCode,
        verificationUri: flow.verificationUri,
        expiresAt: flow.expiresAt
      });
      startPollingDeviceState();
    } catch (error) {
      showAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      btnLoginEl.disabled = false;
    }
  })();
});

btnOpenVerifyEl.addEventListener("click", () => {
  void (async () => {
    if (currentUserCode && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(currentUserCode);
        deviceStatusEl.textContent = `已复制授权码 ${currentUserCode}，请在新打开的 GitHub 页面中粘贴确认…`;
      } catch {
        // Ignore clipboard failure
      }
    }
    window.open(currentVerificationUri, "_blank", "noopener,noreferrer");
  })();
});

btnCancelLoginEl.addEventListener("click", () => {
  void (async () => {
    stopPollingDeviceState();
    await callBackground({ type: "CANCEL_GITHUB_LOGIN" });
    const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
    renderSettings(settings, { status: "idle" });
  })();
});

btnLogoutEl.addEventListener("click", () => {
  void (async () => {
    btnLogoutEl.disabled = true;
    try {
      const next = await callBackground<ExtensionSettings>({ type: "LOGOUT_GITHUB" });
      renderSettings(next, { status: "idle" });
      showStatus(modelStatusEl, "");
    } finally {
      btnLogoutEl.disabled = false;
    }
  })();
});

btnRefreshModelsEl.addEventListener("click", () => {
  void (async () => {
    btnRefreshModelsEl.disabled = true;
    showStatus(modelStatusEl, "正在获取可用模型列表…");
    try {
      const next = await callBackground<ExtensionSettings>({ type: "REFRESH_MODELS" });
      renderSettings(next);
      showStatus(modelStatusEl, `已加载 ${next.cachedModels.length} 个可用模型`, true, 2500);
    } catch (error) {
      showStatus(modelStatusEl, "");
      showAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      btnRefreshModelsEl.disabled = false;
    }
  })();
});

selectModelEl.addEventListener("change", () => {
  void (async () => {
    const modelId = selectModelEl.value;
    if (!modelId) return;
    await callBackground<ExtensionSettings>({ type: "SET_MODEL", modelId });
    showStatus(modelStatusEl, "已保存模型设置", true, 2000);
  })();
});

selectLanguageEl.addEventListener("change", () => {
  void (async () => {
    const languageCode = selectLanguageEl.value;
    const next = await callBackground<ExtensionSettings>({
      type: "SET_TARGET_LANGUAGE",
      languageCode
    });
    menuPreviewEl.textContent = formatContextMenuTitle(next.targetLanguage);
    showStatus(
      languageStatusEl,
      `已保存，右键菜单已更新为「${formatContextMenuTitle(next.targetLanguage)}」`,
      true,
      2500
    );
  })();
});

toggleNotificationsEl.addEventListener("change", () => {
  void (async () => {
    const enabled = toggleNotificationsEl.checked;
    toggleNotificationsEl.disabled = true;
    try {
      const next = await callBackground<ExtensionSettings>({
        type: "SET_ENABLE_NOTIFICATIONS",
        enabled
      });
      renderNotificationToggle(Boolean(next.enableNotifications));
      showStatus(
        notificationsStatusEl,
        next.enableNotifications ? "已开启 Chrome 原生进度通知" : "已关闭 Chrome 原生进度通知",
        true,
        2500
      );
    } catch (error) {
      renderNotificationToggle(!enabled);
      showStatus(
        notificationsStatusEl,
        error instanceof Error ? error.message : String(error),
        false,
        3500
      );
    } finally {
      toggleNotificationsEl.disabled = false;
    }
  })();
});

selectCacheLimitEl.addEventListener("change", () => {
  void (async () => {
    const maxSizeMb = normalizeCacheMaxSizeMb(Number(selectCacheLimitEl.value));
    selectCacheLimitEl.disabled = true;
    try {
      const result = await callBackground<{
        settings: ExtensionSettings;
        stats: PersistentCacheStats;
      }>({
        type: "SET_CACHE_MAX_SIZE_MB",
        maxSizeMb
      });
      renderCacheStats(result.stats);
      showStatus(
        cacheStatusEl,
        maxSizeMb === 0
          ? "已关闭持久化缓存并清理本地缓存"
          : `已更新持久化缓存上限为 ${maxSizeMb} MB`,
        true,
        2500
      );
    } catch (error) {
      showStatus(
        cacheStatusEl,
        error instanceof Error ? error.message : String(error),
        false,
        3500
      );
    } finally {
      selectCacheLimitEl.disabled = false;
    }
  })();
});

btnClearCacheEl.addEventListener("click", () => {
  void (async () => {
    const confirmed = window.confirm(
      "确定要清空所有本地持久化的译文、站点 UI 与上下文缓存吗？后续访问网页将重新调用模型翻译。"
    );
    if (!confirmed) return;
    btnClearCacheEl.disabled = true;
    try {
      const stats = await callBackground<PersistentCacheStats>({
        type: "CLEAR_PERSISTENT_CACHE"
      });
      renderCacheStats(stats);
      showStatus(cacheStatusEl, "已清空全部持久化缓存", true, 2500);
    } catch (error) {
      showStatus(
        cacheStatusEl,
        error instanceof Error ? error.message : String(error),
        false,
        3500
      );
    } finally {
      await refreshCacheStats();
    }
  })();
});

btnClearUsageEl.addEventListener("click", () => {
  void (async () => {
    const confirmed = window.confirm(
      "确定要清空所有模型与网页的 Token 消耗统计吗？此操作不可撤销。"
    );
    if (!confirmed) return;
    btnClearUsageEl.disabled = true;
    try {
      const empty = await callBackground<TokenUsageStore>({ type: "CLEAR_TOKEN_USAGE" });
      renderTokenUsage(empty);
    } finally {
      btnClearUsageEl.disabled = false;
    }
  })();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "local" && changes[TOKEN_USAGE_STORAGE_KEY]) {
    void refreshTokenUsage();
    void refreshCacheStats();
  }
});

async function init(): Promise<void> {
  const [settings, deviceState, usageStore, cacheStats] = await Promise.all([
    callBackground<ExtensionSettings>({ type: "GET_SETTINGS" }),
    callBackground<DeviceFlowState>({ type: "GET_DEVICE_FLOW_STATE" }),
    callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" }),
    callBackground<PersistentCacheStats>({ type: "GET_CACHE_STATS" })
  ]);
  renderSettings(settings, deviceState);
  renderTokenUsage(usageStore);
  renderCacheStats(cacheStats);
  if (!settings.auth?.accessToken && deviceState.status === "pending") {
    startPollingDeviceState();
  }
}

void init();
