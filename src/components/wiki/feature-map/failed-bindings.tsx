"use client";

import { useState } from "react";
import { Loader2, RefreshCw, TriangleAlert } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import { retryFailedBinding } from "@/lib/wiki/map-integrator/binding-client";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";

/**
 * The bindings of one Feature that were refused. The Page each names is
 * published and stays; only its link to the Feature is still pending. A retry
 * writes the Feature map and nothing else.
 */
export function FailedBindings({ failed }: { failed: readonly FailedBinding[] }) {
  if (failed.length === 0) return null;
  return (
    <ul className="mt-3 space-y-2" data-failed-bindings>
      {failed.map((entry) => (
        <FailedBindingRow key={entry.id} entry={entry} />
      ))}
    </ul>
  );
}

function FailedBindingRow({ entry }: { entry: FailedBinding }) {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const retry = async () => {
    setRetrying(true);
    setError(null);
    const result = await retryFailedBinding(entry.id);
    setRetrying(false);
    if (!result.ok) {
      setError(describeFailure(result, "Binding"));
      return;
    }
    // The Feature is read again, and shows the link in place of this notice.
    router.refresh();
  };

  return (
    <li className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm dark:border-amber-900 dark:bg-amber-950/40">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-amber-900 dark:text-amber-100">
          {entry.linkPage ? "A Page" : "A State chart"} was published and is not linked to this Feature
        </p>
        <p className="mt-0.5 text-[13px] text-amber-900 dark:text-amber-100">
          The Page <code className="break-all rounded bg-amber-100 px-1 py-px font-mono text-[12px] dark:bg-amber-900/60">{entry.slug}</code>{" "}
          is on disk. {error ?? entry.message}
        </p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => void retry()} disabled={retrying}>
          {retrying ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <RefreshCw className="size-3.5" aria-hidden />
          )}
          Retry binding
        </Button>
      </div>
    </li>
  );
}
