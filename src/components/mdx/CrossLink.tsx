"use client";

import { createContext, useContext } from "react";
import { BookOpen } from "lucide-react";

type CrossLinkContextValue = {
  onNavigate?: (page: string) => void;
};

const CrossLinkContext = createContext<CrossLinkContextValue>({});

export const CrossLinkProvider = CrossLinkContext.Provider;

export function CrossLink({ page }: { page: string }) {
  const { onNavigate } = useContext(CrossLinkContext);
  return (
    <button
      type="button"
      onClick={onNavigate ? () => onNavigate(page) : undefined}
      className="inline-flex items-center gap-1 rounded-md border border-dashed border-primary/40 px-1.5 py-0.5 align-baseline text-[0.85em] text-primary transition-colors hover:border-primary hover:bg-primary/10"
    >
      <BookOpen className="size-3 shrink-0" />
      {page}
    </button>
  );
}
