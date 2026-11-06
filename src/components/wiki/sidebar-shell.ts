"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useDialogPanel } from "./modal-shell";

/**
 * The Sidebar's responsive shell (COD-203): the drag-resizable desktop rail
 * with its persisted width, and the mobile drawer with its focus trap and
 * scroll lock.
 *
 * Layout only. It holds no page data and no forest, so a change to how the
 * rail is sized cannot disturb what the rail lists — and the drawer's focus
 * and scroll behavior can be tested without a corpus.
 */

// Resizable sidebar width: a fixed width clips long/nested titles with no
// recourse, so the user can widen the rail and the choice is remembered.
const SIDEBAR_WIDTH_KEY = "codewiki:sidebarWidth";
const SIDEBAR_MIN_W = 200;
const SIDEBAR_MAX_W = 480;
const SIDEBAR_DEFAULT_W = 256;

/**
 * Drag-to-resize the sidebar, persisted to localStorage. SSR renders the
 * default width and the saved value is applied after mount, so first paint
 * matches the server (no hydration mismatch). Returns the current width plus a
 * pointer-down handler for the resize gutter.
 */
export function useSidebarWidth(): {
  width: number;
  startResize: (e: React.PointerEvent) => void;
} {
  const [width, setWidth] = useState(SIDEBAR_DEFAULT_W);

  useEffect(() => {
    // Read the saved width *after* mount, not during render: the server has no
    // localStorage, so initializing from it in render would make the client's
    // first paint (the saved width) disagree with the server's (the default)
    // and trip a hydration mismatch on the inline width. Post-mount setState is
    // the intended pattern for hydrating from an external store.
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_W && saved <= SIDEBAR_MAX_W) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage
      setWidth(saved);
    }
  }, []);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let latest = startW;
    // A high-rate pointer fires several moves per frame, and each setWidth
    // re-renders the whole page forest. Coalesce to one update per frame — the
    // rail can't move faster than it paints anyway.
    let frame = 0;
    const onMove = (ev: PointerEvent) => {
      latest = Math.min(
        SIDEBAR_MAX_W,
        Math.max(SIDEBAR_MIN_W, startW + (ev.clientX - startX)),
      );
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setWidth(latest);
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (frame !== 0) cancelAnimationFrame(frame);
      setWidth(latest);
      document.body.style.userSelect = "";
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest));
      } catch {
        // ignore — width just won't persist
      }
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return { width, startResize };
}
/**
 * The mobile drawer: open state, focus trap, and the body scroll lock that
 * keeps the page behind it from scrolling under the user's finger.
 */
export function useMobileSidebar(): {
  open: boolean;
  setOpen: (open: boolean) => void;
  close: () => void;
  /** Ref for the close button, which takes focus when the drawer opens. */
  closeRef: React.RefObject<HTMLButtonElement | null>;
  panelRef: ReturnType<typeof useDialogPanel>["panelRef"];
  dialogProps: ReturnType<typeof useDialogPanel>["dialogProps"];
} {
  const [open, setOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const { panelRef, dialogProps } = useDialogPanel({
    open,
    onClose: close,
    initialFocus: closeRef,
  });

  useEffect(() => {
    if (!open) return;
    const prior = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prior;
    };
  }, [open]);

  return { open, setOpen, close, closeRef, panelRef, dialogProps };
}
