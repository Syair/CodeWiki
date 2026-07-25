"use client";

import { useState } from "react";
import { Search, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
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
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <button
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))}
        aria-label="Search wiki"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-sm text-muted-foreground transition-colors hover:border-ring/40 hover:bg-muted hover:text-foreground sm:w-full sm:max-w-md sm:flex-1 sm:justify-start sm:gap-2 sm:px-3"
      >
        <Search className="size-4" aria-hidden="true" />
        <span className="hidden flex-1 text-left sm:inline">Search wiki…</span>
        <kbd className="hidden rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] lg:inline">
          ⌘K
        </kbd>
      </button>

      <Button
        className="shrink-0 px-0 sm:w-auto sm:px-2.5"
        size="icon"
        aria-label="Create a new page"
        onClick={() => setGenerateOpen(true)}
      >
        <Sparkles className="size-3.5" aria-hidden="true" />
        <span className="hidden sm:inline">New page</span>
      </Button>

      <GenerateModal open={generateOpen} onClose={() => setGenerateOpen(false)} />
    </div>
  );
}
