import { playTranslationSound } from "../shared/translationSound.js";
import type { BackgroundResponse, TranslationSound, TranslationSoundMessage } from "../shared/types.js";

let playback: {
  tabId: number;
  sound: TranslationSound;
  controller: AbortController;
  result: Promise<void>;
} | null = null;

function stopProgress(tabId?: number): void {
  if (playback?.sound === "progress" && (tabId === undefined || playback.tabId === tabId)) {
    playback.controller.abort();
    playback = null;
  }
}

chrome.runtime.onMessage.addListener((
  message: TranslationSoundMessage,
  sender,
  respond: (response: BackgroundResponse) => void
) => {
  if (message?.type !== "TRANSLATION_SOUND" || sender.id !== chrome.runtime.id || sender.tab) {
    return;
  }

  const { action, tabId } = message;
  if (action === "stop-progress") {
    stopProgress(tabId);
    respond({ ok: true });
    return;
  }

  if (action === "progress" && playback) {
    respond({ ok: true });
    return;
  }
  if (action === "completion") {
    stopProgress();
  }

  if (!playback) {
    const controller = new AbortController();
    const result = playTranslationSound(action, controller.signal).finally(() => {
      if (playback?.result === result) playback = null;
    });
    playback = { tabId, sound: action, controller, result };
  }
  void playback.result.then(
    () => respond({ ok: true }),
    (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) })
  );
  return true;
});
