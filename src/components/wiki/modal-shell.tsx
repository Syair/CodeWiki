"use client";

import { useEffect } from "react";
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
 */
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !closeDisabled) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [closeDisabled, onClose]);

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={() => {
          if (!closeDisabled) onClose();
        }}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            {icon}
            <div className="min-w-0 flex-1">{title}</div>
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
    </>
  );
}
