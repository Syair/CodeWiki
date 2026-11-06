"use client";

import { useState } from "react";
import {
  confirmationFor,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";

/**
 * The Missing-evidence confirm flow (ADR-0059), once for every surface that
 * offers it: an action is refused `evidence-missing`, the refusal waits as a
 * pending step, and confirming it re-sends the same action carrying exactly
 * the refusal's values and read time (`confirmationFor`). The reader's
 * freshness dialog, both reformat surfaces and the repair panel each supply
 * only the re-send, keyed however they tell their actions apart.
 *
 * A refusal no human can confirm is never kept: `settle` reports it as not
 * pending, so the caller shows it as an ordinary failure. A second refusal
 * for the same key replaces the first, read time and all, so the step always
 * answers the latest read.
 */
export function useConfirmableAction<K>() {
  const [pending, setPending] = useState<ReadonlyMap<K, CheckoutRemedyRefusal>>(
    () => new Map(),
  );

  /**
   * Record how `key`'s action ended: a confirmable refusal becomes its
   * pending step, anything else clears it. True when a step now waits.
   */
  const settle = (key: K, refusal?: CheckoutRemedyRefusal | null): boolean => {
    const step = refusal && confirmationFor(refusal) ? refusal : null;
    setPending((current) => {
      if (!step && !current.has(key)) return current;
      const next = new Map(current);
      if (step) next.set(key, step);
      else next.delete(key);
      return next;
    });
    return step !== null;
  };

  /**
   * Re-send `key`'s refused action, through `send`, with the human's
   * confirmation. The step stays until that action's own outcome settles it.
   */
  const confirm = (key: K, send: (confirmation: MissingEvidenceConfirmation) => void) => {
    const refusal = pending.get(key);
    const confirmation = refusal ? confirmationFor(refusal) : null;
    if (confirmation) send(confirmation);
  };

  return {
    /** Every waiting step, by key. */
    pending,
    refusalFor: (key: K): CheckoutRemedyRefusal | null => pending.get(key) ?? null,
    settle,
    confirm,
    /** Forget every waiting step, as closing a dialog does. */
    reset: () => setPending(new Map()),
  };
}
