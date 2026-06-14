"use client";

import { useState } from "react";
import { Search, Sparkles } from "lucide-react";
import { OPEN_SEARCH_EVENT } from "./command-palette";
import { GenerateModal } from "./generate-modal";

/**
 * The wiki's two global actions — search and "New page" — promoted into the
 * top app header (the nav-only sidebar holds views + the page tree). Search
 * dispatches the same event the command palette listens for; New page owns the
 * generate modal here so the sidebar no longer has to.
 */
export function HeaderActions() {
  const [generateOpen, setGenerateOpen] = useState(false);

  return (
    <div className="flex flex-1 items-center gap-2">
      <button
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))}
        className="flex w-full max-w-xs items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Search className="size-3.5" />
        <span className="flex-1 text-left">Search…</span>
        <kbd className="rounded border border-border px-1 py-0.5 text-[10px]">
          Ctrl K
        </kbd>
      </button>

      <button
        onClick={() => setGenerateOpen(true)}
        className="flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
      >
        <Sparkles className="size-3.5" />
        New page
      </button>

      <GenerateModal open={generateOpen} onClose={() => setGenerateOpen(false)} />
    </div>
  );
}
