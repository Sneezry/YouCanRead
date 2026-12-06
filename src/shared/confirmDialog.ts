import { t } from "./i18n.js";

export interface ConfirmDialogOptions {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

/**
 * Accessible native <dialog role="alertdialog"> confirmation helper.
 * Focuses the safe cancel action on open, supports Escape to dismiss,
 * and restores focus to the triggering element on close.
 */
export function openConfirmDialog(
  dialog: HTMLDialogElement | null,
  options: ConfirmDialogOptions
): Promise<boolean> {
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve(window.confirm(options.description));
  }

  const titleEl = dialog.querySelector<HTMLElement>("[data-dialog-title]");
  const descEl = dialog.querySelector<HTMLElement>("[data-dialog-desc]");
  const cancelBtn = dialog.querySelector<HTMLButtonElement>("[data-dialog-cancel]");
  const confirmBtn = dialog.querySelector<HTMLButtonElement>("[data-dialog-confirm]");

  if (!cancelBtn || !confirmBtn) {
    return Promise.resolve(window.confirm(options.description));
  }

  if (titleEl) titleEl.textContent = options.title;
  if (descEl) descEl.textContent = options.description;
  cancelBtn.textContent = options.cancelLabel ?? t("actionCancel");
  confirmBtn.textContent = options.confirmLabel ?? t("actionConfirm");
  confirmBtn.className = options.destructive
    ? "ui-btn ui-btn--danger"
    : "ui-btn ui-btn--primary";

  const triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  return new Promise<boolean>((resolve) => {
    let settled = false;

    const cleanup = (result: boolean) => {
      if (settled) return;
      settled = true;
      cancelBtn.removeEventListener("click", onCancel);
      confirmBtn.removeEventListener("click", onConfirm);
      dialog.removeEventListener("cancel", onDialogCancel);
      dialog.removeEventListener("click", onBackdropClick);
      if (dialog.open) {
        dialog.close(result ? "confirm" : "cancel");
      }
      if (triggerEl && triggerEl.isConnected) {
        triggerEl.focus();
      }
      resolve(result);
    };

    const onCancel = () => cleanup(false);
    const onConfirm = () => cleanup(true);
    const onDialogCancel = (ev: Event) => {
      ev.preventDefault();
      cleanup(false);
    };
    const onBackdropClick = (ev: MouseEvent) => {
      if (ev.target === dialog) {
        cleanup(false);
      }
    };

    cancelBtn.addEventListener("click", onCancel);
    confirmBtn.addEventListener("click", onConfirm);
    dialog.addEventListener("cancel", onDialogCancel);
    dialog.addEventListener("click", onBackdropClick);

    dialog.showModal();
    cancelBtn.focus();
  });
}
