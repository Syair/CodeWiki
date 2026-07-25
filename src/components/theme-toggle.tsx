"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Sun, Moon, Monitor, Check, type LucideIcon } from "lucide-react";

type Theme = "light" | "dark" | "system";

const STORAGE_KEY = "theme";
const THEME_CHANGE_EVENT = "codewiki-theme-change";

const OPTIONS: { value: Theme; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

/** Resolve a theme choice to the concrete class on <html>. The no-flash
 *  script in the root layout applies the same logic on first paint; this keeps
 *  it in sync on every change. */
function apply(theme: Theme) {
  const dark =
    theme === "dark" ||
    (theme === "system" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

function readStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

function subscribeTheme(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(THEME_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(THEME_CHANGE_EVENT, onChange);
  };
}

/**
 * Light / Dark / System theme switcher. "System" (the default) follows the OS
 * preference and tracks it live; an explicit Light/Dark choice persists in
 * localStorage under the same `theme` key the root-layout boot script reads to
 * avoid a flash of the wrong theme.
 */
export function ThemeToggle() {
  // The server snapshot keeps hydration deterministic; React reads the stored
  // value after hydration without a mount-effect state cascade. The custom
  // event covers same-tab writes while `storage` keeps other tabs in sync.
  const theme = useSyncExternalStore(
    subscribeTheme,
    readStoredTheme,
    () => "system" as Theme,
  );
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Reconcile <html> with whatever the store now says. `choose` applies its own
  // pick, but a `storage` event from another tab changes this snapshot without
  // going through it — without this the toggle's icon flipped while the page
  // stayed in the old theme. Idempotent, and the boot script has already set the
  // same class before first paint, so this never causes a flash.
  useEffect(() => {
    apply(theme);
  }, [theme]);

  // Keep "system" live — re-apply when the OS flips light/dark.
  useEffect(() => {
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => apply("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const choose = (t: Theme) => {
    try {
      if (t === "system") localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, t);
    } catch {
      // private mode / storage disabled — apply for the session anyway
    }
    apply(t);
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
    setOpen(false);
  };

  const CurrentIcon =
    OPTIONS.find((o) => o.value === theme)?.icon ?? Monitor;

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        title="Theme"
        aria-label="Change theme"
        className="flex size-8 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <CurrentIcon className="size-4" />
      </button>

      {open && (
        <div className="absolute right-0 top-9 z-50 w-36 rounded-lg border border-border bg-popover p-1 shadow-xl">
          {OPTIONS.map((o) => {
            const active = o.value === theme;
            return (
              <button
                key={o.value}
                onClick={() => choose(o.value)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
                  active ? "font-medium text-foreground" : "text-muted-foreground"
                }`}
              >
                <o.icon className="size-3.5" />
                <span className="flex-1">{o.label}</span>
                {active && <Check className="size-3.5 text-primary" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
