"use client";

import { AlertTriangle, Info, Lightbulb, ShieldAlert } from "lucide-react";
import type { ReactNode } from "react";

type Type = "info" | "warning" | "tip" | "danger";

type NoteStyle = {
  Icon: typeof Info;
  bg: string;
  border: string;
  iconColor: string;
  label: string;
};

const STYLES: Record<Type, NoteStyle> = {
  info: {
    Icon: Info,
    bg: "bg-sky-50 dark:bg-sky-950/40",
    border: "border-sky-200 dark:border-sky-900",
    iconColor: "text-sky-600 dark:text-sky-400",
    label: "Note",
  },
  warning: {
    Icon: AlertTriangle,
    bg: "bg-amber-50 dark:bg-amber-950/40",
    border: "border-amber-200 dark:border-amber-900",
    iconColor: "text-amber-600 dark:text-amber-400",
    label: "Warning",
  },
  tip: {
    Icon: Lightbulb,
    bg: "bg-emerald-50 dark:bg-emerald-950/40",
    border: "border-emerald-200 dark:border-emerald-900",
    iconColor: "text-emerald-600 dark:text-emerald-400",
    label: "Tip",
  },
  danger: {
    Icon: ShieldAlert,
    bg: "bg-red-50 dark:bg-red-950/40",
    border: "border-red-200 dark:border-red-900",
    iconColor: "text-red-600 dark:text-red-400",
    label: "Danger",
  },
};

function isNoteType(value: string): value is Type {
  return Object.hasOwn(STYLES, value);
}

/**
 * Style set for a `type`, falling back to `info` for anything off-vocabulary.
 * MDX props are agent-authored strings that no gate ever inspects — the
 * allowlist scan only reads tag names and the compile gate stubs every
 * component — so `type="caution"` reaches this component at render time. A bad
 * prop must degrade, never throw: there is no boundary between here and the
 * reader shell that could keep the page navigable.
 */
export function noteStyle(type: string | undefined): NoteStyle {
  return type !== undefined && isNoteType(type) ? STYLES[type] : STYLES.info;
}

export function Note({
  type = "info",
  title,
  children,
}: {
  type?: Type;
  title?: string;
  children: ReactNode;
}) {
  const s = noteStyle(type);
  return (
    <div className={`my-5 flex gap-3 rounded-lg border ${s.border} ${s.bg} p-4`}>
      <s.Icon className={`mt-0.5 size-4 shrink-0 ${s.iconColor}`} />
      <div className="flex-1 text-sm">
        <p className={`font-semibold ${s.iconColor}`}>{title ?? s.label}</p>
        <div className="mt-1 leading-relaxed text-foreground/90 [&>p]:m-0">
          {children}
        </div>
      </div>
    </div>
  );
}
