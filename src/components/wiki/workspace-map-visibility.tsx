"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

/**
 * Which relationships the Workspace Feature map's canvas draws (COD-303),
 * apart from the canvas and its captions so that both read one answer: the
 * filter bar sets it, and every caption that says how a request or a
 * Connection is drawn (`workspace-call-folds.tsx`) says it of the map the
 * reader actually sees.
 */
export const RELATION_KINDS = ["hand-over", "connection", "call"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

/** Each kind as its switch names it: what a caption tells the reader to turn on. */
export const RELATION_WORDS: Record<RelationKind, string> = {
  "hand-over": "Hand-overs",
  connection: "Connections",
  call: "API calls",
};

export type HiddenRelations = ReadonlySet<RelationKind>;

const Visibility = createContext<{ hidden: HiddenRelations; toggle: (kind: RelationKind) => void }>({
  hidden: new Set(),
  toggle: () => {},
});

/**
 * Held in this tab's memory and nowhere else: it reads and writes nothing,
 * and a reload draws every relationship again.
 */
export function RelationVisibility({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState<HiddenRelations>(new Set());
  const toggle = (kind: RelationKind) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  return <Visibility.Provider value={{ hidden, toggle }}>{children}</Visibility.Provider>;
}

/** The kinds the canvas leaves out now, and the switch that changes them. */
export function useRelationVisibility() {
  return useContext(Visibility);
}

/** The words that bring a hidden kind back: “turn on “API calls””. */
export const turnOn = (kind: RelationKind) => `turn on “${RELATION_WORDS[kind]}”`;
