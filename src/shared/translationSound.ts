import type { TranslationSound } from "./types.js";

export async function playTranslationSound(sound: TranslationSound, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;

  const audio = new Audio(`audio/translation-${sound}.wav`);
  const listeners = new AbortController();
  const options = { once: true, signal: listeners.signal };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      audio.addEventListener("ended", () => resolve(), options);
      audio.addEventListener("error", () => {
        reject(new Error(audio.error?.message || "Audio playback failed"));
      }, options);
      signal?.addEventListener("abort", () => resolve(), options);
      timeout = setTimeout(() => reject(new Error("Audio playback timed out")), 5000);
      void audio.play().catch(reject);
    });
  } finally {
    clearTimeout(timeout);
    listeners.abort();
    audio.pause();
  }
}
