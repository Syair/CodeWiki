"use client";

import { createContext, useContext } from "react";
import { BookOpen } from "lucide-react";

/** The props off the authored tag: the bound target id (ADR-0013) when the
 * link has been bound, and the visible title. Navigation resolves id-first
 * so a link survives its target being retitled on regen. */
export type CrossLinkTarget = { id?: string; page: string };

type CrossLinkContextValue = {
  onNavigate?: (target: CrossLinkTarget) => void;
};

const CrossLinkContext = createContext<CrossLinkContextValue>({});

export const CrossLinkProvider = CrossLinkContext.Provider;

export function CrossLink({ id, page }: { id?: string; page: string }) {
  const { onNavigate } = useContext(CrossLinkContext);
  return (
    <button
      type="button"
      onClick={onNavigate ? () => onNavigate({ id, page }) : undefined}
      className="inline-flex items-center gap-1 rounded-md border border-dashed border-primary/40 px-1.5 py-0.5 align-baseline text-[0.85em] text-primary transition-colors hover:border-primary hover:bg-primary/10"
    >
      <BookOpen className="size-3 shrink-0" />
      {page}
    </button>
  );
}
