"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import type { FeatureChange } from "@/lib/wiki/map-integrator/diff";
import type { StructuralRepair, StructuralRepairPreview } from "@/lib/wiki/map-integrator/structural-repair";
import { applyRepair, previewRepair } from "@/lib/wiki/map-integrator/structural-repair-client";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";
import { useMapFeatures } from "./map-features";

/** One Reference of the Feature: its citation unit, how it reads, and whether it reads Broken. */
export type RepairEvidence = { unit: string; label: string; broken: boolean; lineRange: boolean };

type Choice = StructuralRepair["kind"];

const neverChanges = () => () => {};

const CHOICE_LABEL: Record<Choice, string> = {
  add: "Add a Reference",
  replace: "Replace a Broken Reference",
  remove: "Remove a Broken Reference",
  retire: "Retire the Feature",
};

/**
 * Opens a Feature's repair on Add a Reference, from elsewhere on its detail:
 * a Feature update that finds the Feature needs code it does not cite says so
 * and hands over here. `detail` is the Feature id.
 */
export const OPEN_ADD_REFERENCE_EVENT = "codewiki:open-add-reference";

const FIELD = "mt-0.5 w-full max-w-full rounded-md border border-border bg-background px-2 py-1 text-sm";

/**
 * The structural repair of one Feature. Every Feature can take a Reference
 * the reader names or replace a line range after its code moved. A
 * Feature whose evidence reads Broken can also have a Broken Reference
 * replaced or removed, or be retired. The reader picks the repair: nothing
 * reconnects a Broken Reference to a symbol with a similar name. The review
 * shows the change as the Map integrator would write it, built on the map
 * revision it names, and applying writes it only against that revision. No
 * Agent is called.
 */
export function StructuralRepairPanel({
  featureId,
  name,
  evidence,
}: {
  featureId: string;
  name: string;
  evidence: readonly RepairEvidence[];
}) {
  const router = useRouter();
  // The server can show the control before its click handler is attached.
  // Keep it disabled through hydration. Client-only navigations are ready.
  const interactive = useSyncExternalStore(neverChanges, () => true, () => false);
  const id = useId();
  const others = useMapFeatures().filter((feature) => feature.featureId !== featureId);
  const broken = evidence.filter((entry) => entry.broken);
  const onlyOne = evidence.length === 1;
  const replaceable = evidence.filter(entry => entry.broken || entry.lineRange);
  const hasRange = evidence.some(entry => entry.lineRange);
  const choices: readonly Choice[] = broken.length > 0
    ? ["replace", "remove", "retire", "add"]
    : hasRange ? ["replace", "add"] : ["add"];

  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Choice>(choices[0]!);
  const [picked, setTarget] = useState(broken[0]?.unit ?? replaceable[0]?.unit);
  const targets = choice === "remove" ? broken : replaceable;
  const target = targets.find(entry => entry.unit === picked)?.unit ?? targets[0]?.unit ?? "";
  const [replacement, setReplacement] = useState("");
  const [addition, setAddition] = useState("");
  const [successor, setSuccessor] = useState("");
  const [review, setReview] = useState<({ repair: StructuralRepair } & Omit<StructuralRepairPreview, "ok">) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [written, setWritten] = useState<Choice | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const addField = useRef<HTMLInputElement>(null);
  // Counts hand-overs, so each one moves the reader to the field once, after it renders.
  const [handOvers, setHandOvers] = useState(0);

  useEffect(() => {
    const onOpen = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== featureId) return;
      setWritten(null);
      setOpen(true);
      setChoice("add");
      setReview(null);
      setError(null);
      setHandOvers((count) => count + 1);
    };
    window.addEventListener(OPEN_ADD_REFERENCE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ADD_REFERENCE_EVENT, onOpen);
  }, [featureId]);

  useEffect(() => {
    if (handOvers === 0) return;
    panel.current?.scrollIntoView?.({ block: "nearest" });
    addField.current?.focus();
  }, [handOvers]);

  // Any edit after a review drops it: what is applied is what was reviewed.
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setReview(null);
    setError(null);
  };

  const repair = (): StructuralRepair =>
    choice === "add"
      ? { kind: "add", reference: addition }
      : choice === "retire"
        ? { kind: "retire", successors: successor ? [successor] : [] }
        : choice === "remove"
          ? { kind: "remove", reference: target }
          : { kind: "replace", reference: target, with: replacement };

  const ready =
    choice === "add"
      ? addition.trim() !== ""
      : choice === "retire" || (target !== "" && (choice === "remove" || replacement.trim() !== ""));

  const showReview = async () => {
    const asked = repair();
    setBusy(true);
    setError(null);
    const result = await previewRepair(featureId, asked);
    setBusy(false);
    if (!result.ok) {
      setError(describeFailure(result, "The repair"));
      return;
    }
    setReview({ ...result.data, repair: asked });
  };

  const apply = async () => {
    if (!review) return;
    setBusy(true);
    setError(null);
    const result = await applyRepair(featureId, review.repair, review.revision);
    setBusy(false);
    if (!result.ok) {
      setError(describeFailure(result, "The repair"));
      return;
    }
    setWritten(review.repair.kind);
    setReview(null);
    router.refresh();
  };

  if (written) {
    return (
      <p role="status" className="mt-2 flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        {written === "retire"
          ? `"${name}" was retired. Its id is kept, so old links say it was removed. The map is on disk and uncommitted.`
          : written === "add"
            ? "The Reference was added and captured. A Stale Reference beside it stays Stale until a Feature " +
              "update judges it. The map is on disk and uncommitted."
            : "The repair was written. The map is on disk and uncommitted."}
      </p>
    );
  }

  if (!open) {
    return (
      <Button variant="outline" size="sm" className="mt-2" disabled={!interactive} onClick={() => setOpen(true)}>
        {replaceable.length > 0 ? "Repair this Feature" : "Add a Reference"}
      </Button>
    );
  }

  return (
    <div
      ref={panel}
      className="mt-2 rounded-md border border-border bg-background px-3 py-3 text-sm"
      data-structural-repair={review ? "review" : "choose"}
    >
      <p className="text-xs leading-5 text-muted-foreground">
        {broken.length > 0 && "A Reference no longer resolves. Choose which repair to make. "}
        {hasRange && "You can replace a line range even when it still resolves. "}
        {replaceable.length === 0 && "Add a Reference when the Feature now uses code it does not cite. "}
        You choose the code and review the change before anything is written.
      </p>

      <fieldset className="mt-2 space-y-1">
        <legend className="text-xs font-medium">Repair</legend>
        {choices.map((kind) => {
          const disabled = kind === "remove" && onlyOne;
          return (
            <label key={kind} className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-choice`}
                className="mt-1"
                checked={choice === kind}
                disabled={disabled || busy}
                onChange={() => edit(setChoice)(kind)}
              />
              <span>
                {kind === "replace" && hasRange
                  ? broken.length > 0 ? "Replace a Broken Reference or line range" : "Replace a line range"
                  : CHOICE_LABEL[kind]}
                {disabled && (
                  <span className="block text-[11px] text-muted-foreground">
                    It is the Feature&apos;s only Reference, and a Feature is asserted only on evidence. Replace it, or
                    retire the Feature.
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </fieldset>

      {choice === "add" && (
        <div className="mt-2">
          <label htmlFor={`${id}-add`} className="block text-xs font-medium">
            Reference to add
          </label>
          <input
            ref={addField}
            id={`${id}-add`}
            value={addition}
            disabled={busy}
            onChange={(event) => edit(setAddition)(event.target.value)}
            placeholder="src/path/file.ts#symbol"
            aria-describedby={`${id}-add-hint`}
            className={`${FIELD} font-mono text-[12px]`}
          />
          <p id={`${id}-add-hint`} className="mt-0.5 text-[11px] text-muted-foreground">
            A symbol as path#symbol, a line range as path#L10-20, or a whole file as its path. It must resolve.
          </p>
        </div>
      )}

      {(choice === "replace" || choice === "remove") && (
        <div className="mt-2">
          <label htmlFor={`${id}-target`} className="block text-xs font-medium">
            {choice === "replace" && hasRange ? "Reference to replace" : "Broken Reference"}
          </label>
          <select
            id={`${id}-target`}
            value={target}
            disabled={busy}
            onChange={(event) => edit(setTarget)(event.target.value)}
            className={`${FIELD} font-mono text-[12px]`}
          >
            {targets.map((entry) => (
              <option key={entry.unit} value={entry.unit}>
                {entry.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {choice === "replace" && (
        <div className="mt-2">
          <label htmlFor={`${id}-with`} className="block text-xs font-medium">
            New Reference
          </label>
          <input
            id={`${id}-with`}
            value={replacement}
            disabled={busy}
            onChange={(event) => edit(setReplacement)(event.target.value)}
            placeholder="src/path/file.ts#symbol"
            aria-describedby={`${id}-with-hint`}
            className={`${FIELD} font-mono text-[12px]`}
          />
          <p id={`${id}-with-hint`} className="mt-0.5 text-[11px] text-muted-foreground">
            A symbol as path#symbol, a line range as path#L10-20, or a whole file as its path. It must resolve.
          </p>
        </div>
      )}

      {choice === "retire" && (
        <div className="mt-2">
          <label htmlFor={`${id}-successor`} className="block text-xs font-medium">
            Feature that takes its place
          </label>
          <select
            id={`${id}-successor`}
            value={successor}
            disabled={busy}
            onChange={(event) => edit(setSuccessor)(event.target.value)}
            className={FIELD}
          >
            <option value="">None: the behaviour is gone from the product</option>
            {others.map((feature) => (
              <option key={feature.featureId} value={feature.featureId}>
                {feature.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {review && (
        <div className="mt-3" data-structural-repair-review>
          <h5 className="text-sm font-semibold">Review the repair</h5>
          <ul className="mt-1 space-y-1.5 text-xs">
            {review.changes.map((change) => (
              <RepairChange key={change.item} change={change} />
            ))}
          </ul>
          {review.capture && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              {review.capture.clean ? "Captured at HEAD " : "Captured with local changes at HEAD "}
              <code className="break-all">{review.capture.commit}</code>.
              Apply captures the new Reference again against the current checkout.
            </p>
          )}
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            Every other capture, of this Feature or another, stays as it is.
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {review ? (
          <Button size="sm" onClick={() => void apply()} disabled={busy}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {review.repair.kind === "retire" ? "Retire the Feature" : "Apply the repair"}
          </Button>
        ) : (
          <Button size="sm" onClick={() => void showReview()} disabled={!ready || busy}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Review the repair
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
          Close
        </Button>
      </div>
    </div>
  );
}

/** One Feature's change as the review shows it. */
function RepairChange({ change }: { change: FeatureChange }) {
  if (change.kind === "removed") {
    return (
      <li>
        <span className="font-medium">“{change.name}” leaves the map.</span>{" "}
        {change.successors.length > 0
          ? `Its old links lead to ${change.successors.map((successor) => `“${successor}”`).join(", ")}.`
          : "Its old links say it was removed."}
      </li>
    );
  }
  if (change.kind === "added") return <li>“{change.name}” is added.</li>;
  return (
    <li>
      <span className="font-medium">“{change.name}”</span>
      {change.evidence.removed.map((unit) => (
        <span key={`-${unit}`} className="block break-words font-mono text-[11px]">
          <span className="sr-only">Removed: </span>
          <del className="decoration-red-500/70">{unit}</del>
        </span>
      ))}
      {change.evidence.added.map((unit) => (
        <span key={`+${unit}`} className="block break-words font-mono text-[11px]">
          <span className="sr-only">Added, captured now: </span>
          <ins className="no-underline">+ {unit}</ins>
        </span>
      ))}
    </li>
  );
}
