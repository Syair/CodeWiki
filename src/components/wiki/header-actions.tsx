"use client";

import { useState } from "react";
import Link from "next/link";
import { Cloud, Search, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button";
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
        className="flex h-8 w-full max-w-md items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 text-sm text-muted-foreground transition-colors hover:border-ring/40 hover:bg-muted hover:text-foreground"
      >
        <Search className="size-4" />
        <span className="flex-1 text-left">Search wiki…</span>
        <kbd className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px]">
          ⌘K
        </kbd>
      </button>

      <Button className="shrink-0" onClick={() => setGenerateOpen(true)}>
        <Sparkles className="size-3.5" />
        New page
      </Button>

      <Link href="/cloud" className={buttonVariants({ variant: "outline" })}>
        <Cloud className="size-3.5" />
        Cloud
      </Link>

      <GenerateModal open={generateOpen} onClose={() => setGenerateOpen(false)} />
    </div>
  );
}
