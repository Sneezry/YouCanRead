export function isExtensionContextInvalidation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Extension context invalidated/i.test(message);
}
