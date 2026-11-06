"use client";

import type { ReactNode } from "react";
import { AlertTriangle, Loader2, ShieldCheck } from "lucide-react";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import { confirmMissingEvidenceLabel } from "./vocab";

/**
 * The step a human answers an `evidence-missing` refusal from (ADR-0059): the
 * refusal's own message, built once in `monotone-capture.ts`, which names
 * this clone's one fetch that counts (in the code repository's main
 * checkout, or `git --git-dir=<common dir> fetch` where it has none), and the
 * values it lists, exactly as the Page stores them. Nothing here is reworded,
 * so the dialog and the repair panel show the bytes get_page and every other
 * surface show.
 *
 * The confirm control ({@link MissingEvidenceConfirmButton}) sits below this
 * step, since its label points up at the fetch the message names: the dialog
 * puts it in its footer and the reformat of a Page that will not render in
 * its toolbar, while the repair panel and the malformed-pages list put it
 * right under the step ({@link MissingEvidenceConfirm}). A second refusal
 * replaces the one shown, message and read time alike, so the step always
 * answers the latest read. `useConfirmableAction` holds the pending refusal
 * and re-sends the action.
 */
export function MissingEvidenceStep({
  refusal,
  trunk,
}: {
  refusal: CheckoutRemedyRefusal;
  trunk: string | null;
}) {
  const one = refusal.values.length === 1;
  return (
    <section aria-label="Missing-evidence confirmation" className="space-y-3">
      <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          <p className="font-medium">Confirm the missing evidence</p>
          <p className="mt-1 text-xs opacity-90">{refusal.message}</p>
        </div>
      </div>
      <div>
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Missing from this clone ({refusal.values.length})
        </p>
        <ul className="mt-1 space-y-0.5">
          {refusal.values.map((value) => (
            <li key={value} className="font-mono text-xs">
              {value}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-xs text-muted-foreground">
        Run that fetch now, after this refusal, and confirm only if{" "}
        {one ? "this commit is" : "these commits are"} still missing: you attest{" "}
        {one ? "it was" : "they were"} never on {trunk ?? "the trunk"}. CodeWiki counts only a
        fetch recorded since this refusal, and judges the Page&apos;s other evidence as usual.
      </p>
    </section>
  );
}

/** The one control that sends a Missing-evidence confirmation, in the caller's button style. */
export function MissingEvidenceConfirmButton({
  refusal,
  trunk,
  onConfirm,
  disabled = false,
  busy = false,
  busyLabel,
  className,
}: {
  refusal: CheckoutRemedyRefusal;
  trunk: string | null;
  onConfirm: () => void;
  disabled?: boolean;
  /** The re-sent action is running: a spinner, and `busyLabel` when given. */
  busy?: boolean;
  busyLabel?: string;
  className: string;
}) {
  return (
    <button onClick={onConfirm} disabled={disabled} className={className}>
      {busy ? <Loader2 className="size-3 animate-spin" /> : <ShieldCheck className="size-3" />}
      {busy && busyLabel ? busyLabel : confirmMissingEvidenceLabel(trunk, refusal.values.length)}
    </button>
  );
}

/**
 * The step with its confirm control right under it, for a surface that
 * answers the refusal where it was met. `children` sits between the two, for
 * what the confirmation applies to (the repair panel's proposal).
 */
export function MissingEvidenceConfirm({
  children,
  ...button
}: Parameters<typeof MissingEvidenceConfirmButton>[0] & { children?: ReactNode }) {
  return (
    <div className="mt-2 space-y-2">
      <MissingEvidenceStep refusal={button.refusal} trunk={button.trunk} />
      {children}
      <MissingEvidenceConfirmButton {...button} />
    </div>
  );
}
