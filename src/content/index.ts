import type { ContentMessage } from "../shared/types.js";
import { PageTranslationController } from "./pageController.js";

declare global {
  interface Window {
    __youCanReadController?: PageTranslationController;
  }
}

if (!window.__youCanReadController) {
  const controller = new PageTranslationController();
  window.__youCanReadController = controller;

  chrome.runtime.onMessage.addListener((message: ContentMessage, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return;

    if (message.type === "TRIGGER_PAGE_TRANSLATION") {
      void controller.handleTrigger(
        message.targetLanguage,
        message.targetLanguageLabel,
        message.sessionId,
        message.modelId
      );
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "CONTEXT_PROGRESS") {
      controller.handleContextProgress(message.sessionId, message.stage);
      sendResponse({ ok: true });
    }
  });
}
