import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  playTranslationCompletionSound,
  playTranslationProgressSound,
  stopTranslationProgressSound
} from "../src/background/translationSound.js";
import { saveSettings } from "../src/shared/storage.js";
import type { TranslationSoundMessage } from "../src/shared/types.js";

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

function installChromeMock(onMessage: (message: TranslationSoundMessage) => Promise<void> = async () => {}) {
  const storage: Record<string, unknown> = {};
  let documentExists = false;
  const createDocument = mock(async () => { documentExists = true; });
  const sendMessage = mock(async (message: TranslationSoundMessage) => {
    await onMessage(message);
    return { ok: true };
  });
  (globalThis as { chrome?: unknown }).chrome = {
    offscreen: { createDocument },
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getContexts: async () => documentExists ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [],
      sendMessage
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] }),
        set: async (items: Record<string, unknown>) => { Object.assign(storage, items); }
      }
    }
  };
  return { createDocument, sendMessage };
}

describe("translation sound", () => {
  it("does not create an audio document for muted completion and opt-out progress", async () => {
    const { createDocument, sendMessage } = installChromeMock();
    await saveSettings({ completionSoundEnabled: false });
    await saveSettings({ targetLanguage: "fr" });

    await playTranslationCompletionSound(1);
    await playTranslationProgressSound(1);

    expect(createDocument).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("shares the audio document across concurrent and later completions", async () => {
    const { createDocument, sendMessage } = installChromeMock();

    await Promise.all([playTranslationCompletionSound(1), playTranslationCompletionSound(2)]);
    await playTranslationCompletionSound(1);

    expect(createDocument).toHaveBeenCalledTimes(1);
    expect(createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ url: "translation-sound.html", reasons: ["AUDIO_PLAYBACK"] })
    );
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage).toHaveBeenCalledWith({ type: "TRANSLATION_SOUND", action: "completion", tabId: 2 });
  });

  it("does not start a pending progress cue after its tab finishes", async () => {
    const { createDocument, sendMessage } = installChromeMock();
    await saveSettings({ progressSoundEnabled: true });

    const playback = playTranslationProgressSound(1);
    await stopTranslationProgressSound(1);
    await playback;

    expect(createDocument).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("stops only the owning tab's cue and throttles progress without delaying completion", async () => {
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const playing = new Promise<void>((resolve) => { finish = resolve; });
    const { sendMessage } = installChromeMock(async ({ action }) => {
      if (action === "progress") {
        start();
        await playing;
      } else if (action === "stop-progress") {
        finish();
      }
    });
    await saveSettings({ progressSoundEnabled: true });

    const playback = playTranslationProgressSound(1);
    try {
      await started;
      await playTranslationProgressSound(2);
      await stopTranslationProgressSound(2);
      expect(sendMessage).toHaveBeenCalledTimes(1);

      await stopTranslationProgressSound(1);
    } finally {
      finish();
      await playback;
    }
    await playTranslationProgressSound(2);
    await playTranslationCompletionSound(2);

    expect(sendMessage.mock.calls.map(([{ action, tabId }]) => [action, tabId])).toEqual([
      ["progress", 1],
      ["stop-progress", 1],
      ["completion", 2]
    ]);
  });
});
