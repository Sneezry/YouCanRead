import { getSettings } from "../shared/storage.js";
import type { BackgroundResponse, TranslationSoundMessage } from "../shared/types.js";

const SOUND_DOCUMENT = "translation-sound.html";
const PROGRESS_SOUND_COOLDOWN_MS = 8000;
let soundDocumentReady: Promise<void> | null = null;
let progressPlayback: { tabId: number; dispatched: boolean } | null = null;
let nextProgressSoundAt = 0;

function ensureSoundDocument(): Promise<void> {
  soundDocumentReady ??= (async () => {
    if (!chrome.offscreen?.createDocument || !chrome.runtime.getContexts) {
      throw new Error("Offscreen audio is not supported by this browser");
    }

    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(SOUND_DOCUMENT)]
    });
    if (contexts.length === 0) {
      await chrome.offscreen.createDocument({
        url: SOUND_DOCUMENT,
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play optional brief cues for translation progress and completion"
      });
    }
  })().finally(() => {
    soundDocumentReady = null;
  });
  return soundDocumentReady;
}

async function sendSoundMessage(tabId: number, action: TranslationSoundMessage["action"]): Promise<void> {
  const response = await chrome.runtime.sendMessage<BackgroundResponse | undefined>({
    type: "TRANSLATION_SOUND",
    action,
    tabId
  } satisfies TranslationSoundMessage);
  if (!response?.ok) {
    throw new Error(response?.error ?? "The offscreen document did not acknowledge the audio request");
  }
}

export async function playTranslationCompletionSound(tabId: number): Promise<void> {
  if (!(await getSettings()).completionSoundEnabled) return;

  await ensureSoundDocument();
  await sendSoundMessage(tabId, "completion");
}

export async function playTranslationProgressSound(tabId: number): Promise<void> {
  if (progressPlayback || performance.now() < nextProgressSoundAt) return;

  const playback = { tabId, dispatched: false };
  progressPlayback = playback;
  try {
    if (!(await getSettings()).progressSoundEnabled || progressPlayback !== playback) return;

    await ensureSoundDocument();
    if (progressPlayback !== playback) return;

    playback.dispatched = true;
    nextProgressSoundAt = performance.now() + PROGRESS_SOUND_COOLDOWN_MS;
    await sendSoundMessage(tabId, "progress");
  } finally {
    if (progressPlayback === playback) progressPlayback = null;
  }
}

export async function stopTranslationProgressSound(tabId?: number): Promise<void> {
  const playback = progressPlayback;
  if (!playback || (tabId !== undefined && playback.tabId !== tabId)) return;

  progressPlayback = null;
  if (playback.dispatched) {
    await sendSoundMessage(playback.tabId, "stop-progress");
  }
}
