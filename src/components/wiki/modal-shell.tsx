"use client";

import { useEffect, useId, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/**
 * Shared chrome for the generation modals: dimmed overlay, centered panel,
 * icon+title header with a close button, scrollable body, and a footer split
 * into a status line (left) and action buttons (right). Esc and the overlay
 * click both close — unless `closeDisabled` (a run is in flight), matching the
 * close button's own disabled state so no path dismisses a running modal.
 *
 * GenerateModal and RegenerateModal render inside this; what remains in each
 * is only what genuinely differs — the idle view and the per-phase footer
 * content.
 *
 * This module also owns {@link useDialogPanel}, the one modal-behaviour
 * primitive every reader overlay shares — see its own docstring.
 */

/**
 * Shared entrance motion for reader overlays. Search opens immediately.
 * Enter-only: overlays unmount on close, and an exit would mean holding them
 * mounted past `onClose`, which the focus-return in {@link useDialogPanel}
 * assumes has already happened. Reduced motion is handled globally.
 */
export const BACKDROP_ENTER = "animate-in fade-in-0 duration-150";
export const PANEL_ENTER = "animate-in fade-in-0 zoom-in-95 duration-150 ease-out";

/** What counts as a stop on the Tab cycle inside a dialog. */
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** Rendered, focusable descendants of `panel`, in document order. */
function focusableIn(panel: HTMLElement): HTMLElement[] {
  return Array.from(
    panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => el.getClientRects().length > 0);
}

/**
 * Where Tab should land inside a trapped dialog: the neighbour of `current`,
 * wrapping at both ends so focus can never step out onto the covered page.
 * Focus sitting outside the list (on the panel itself, or nowhere) enters at
 * the near end. Null means there is nothing to focus.
 */
export function trapTabTarget<T>(
  items: readonly T[],
  current: T | null,
  backwards: boolean,
): T | null {
  if (items.length === 0) return null;
  const i = current === null ? -1 : items.indexOf(current);
  if (i === -1) return backwards ? items[items.length - 1] : items[0];
  return items[(i + (backwards ? -1 : 1) + items.length) % items.length];
}

/**
 * Modal-dialog behaviour, shared by every overlay in the reader: focus moves
 * into the panel on open, Tab cycles within it, Escape closes it wherever focus
 * sits, and focus returns to whatever opened it on close. Returns the ref for
 * the panel element plus the ARIA props that make it a dialog — the caller
 * still supplies the name (`aria-labelledby` or `aria-label`), the way
 * GlobalAgentControl does.
 *
 * Without this, a keyboard user could Tab straight off a "modal" onto the
 * controls it covers, and Escape only worked where a component happened to
 * bind it.
 */
export function useDialogPanel({
  open = true,
  closeDisabled = false,
  onClose,
  initialFocus,
}: {
  /** False while the dialog is unmounted-but-hooked (callers that early-return). */
  open?: boolean;
  /** True while a run is in flight: Escape is inert, matching the X button. */
  closeDisabled?: boolean;
  onClose: () => void;
  /** Control to focus on open; the panel itself when omitted. */
  initialFocus?: RefObject<HTMLElement | null>;
}): {
  panelRef: RefObject<HTMLDivElement | null>;
  dialogProps: {
    role: "dialog";
    "aria-modal": true;
    tabIndex: -1;
  };
} {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // A control with `autoFocus` has already claimed focus by the time effects
    // run, which also means the opener is no longer knowable. Leave that dialog
    // alone rather than yanking focus back; prefer `initialFocus`, which runs
    // here and so keeps the restore working.
    if (panel !== null && active !== null && panel.contains(active)) return;
    (initialFocus?.current ?? panel)?.focus();
    return () => active?.focus();
  }, [open, initialFocus]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!closeDisabled) onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = focusableIn(panel);
      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const target = trapTabTarget(items, active, e.shiftKey);
      e.preventDefault();
      (target ?? panel).focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, closeDisabled, onClose]);

  return {
    panelRef,
    dialogProps: { role: "dialog", "aria-modal": true, tabIndex: -1 },
  };
}

export function ModalShell({
  icon,
  title,
  onClose,
  closeDisabled = false,
  footerStatus,
  footerActions,
  children,
}: {
  icon: React.ReactNode;
  /** Header content beside the icon — a plain string or a two-line block. */
  title: React.ReactNode;
  onClose: () => void;
  /** True while a run is in flight: Esc, overlay, and the X are all inert. */
  closeDisabled?: boolean;
  footerStatus: React.ReactNode;
  footerActions: React.ReactNode;
  children: React.ReactNode;
}) {
  const { panelRef, dialogProps } = useDialogPanel({ onClose, closeDisabled });
  const titleId = useId();

  // The app header blurs what scrolls under it, and an element with a
  // backdrop-filter is the box its `fixed` descendants are placed in. A dialog
  // opened from the header would be centred on the header, half off the screen.
  return createPortal(
    <>
      <div
        className={`fixed inset-0 z-40 bg-black/50 ${BACKDROP_ENTER}`}
        onClick={() => {
          if (!closeDisabled) onClose();
        }}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className={`flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl outline-none ${PANEL_ENTER}`}
        >
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            {icon}
            <div id={titleId} className="min-w-0 flex-1">
              {title}
            </div>
            <button
              className="rounded p-1 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              onClick={onClose}
              disabled={closeDisabled}
              aria-label="Close"
            >
              <X className="size-4 text-muted-foreground" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto">{children}</div>

          <footer className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3">
            <p className="text-[11px] text-muted-foreground">{footerStatus}</p>
            <div className="flex gap-2">{footerActions}</div>
          </footer>
        </div>
      </div>
    </>,
    document.body,
  );
}
