"use client";

import { useRef, useState } from "react";
import { MAX_PROPOSED_TITLE_CHARS } from "@/lib/wiki/planning/planning-contract";
import { normalizedTitle } from "@/lib/wiki/search/title-match";
import type { FeaturePlan, FeaturePlanRequest } from "@/lib/wiki/planning/feature-plan";
import { AgentModelField } from "../agent-model-control";
import { Link, useRouter } from "../project-link";
import type { AgentChoice } from "../use-agents";

export function FeaturePlanView({ plan, writing, submit }: {
  plan: FeaturePlan | null;
  writing: AgentChoice;
  submit: (request: FeaturePlanRequest) => Promise<boolean>;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(plan?.title ?? "");
  const [pageId, setPageId] = useState("");
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  if (!plan) {
    return (
      <section className="m-auto max-w-lg p-6 text-sm">
        <h1 className="text-xl font-semibold">Feature unavailable</h1>
        <p className="my-3">This Feature is missing or the map could not be read. No run has started.</p>
        <Link className="underline" href="/wiki/features">Return to the Feature map</Link>
      </section>
    );
  }
  const { featureId, token, candidates, href } = plan;
  const rename = plan.canRename;
  const selected = candidates.find(p => p.id === pageId);
  const run = async (mode: "reuse" | "review") => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const accepted = await submit(mode === "reuse"
        ? { featureId, token, mode, pageId } : { featureId, token, mode, ...(rename && { title: title.trim() }) });
      if (accepted && mode === "reuse") {
        router.replace(href);
        router.refresh();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" role="region" aria-label="Plan this Feature" tabIndex={0}>
      <div className="mx-auto max-w-2xl space-y-5 px-5 pt-8 pb-24 text-sm [overflow-wrap:anywhere]">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">{plan.name}</h1>
          <p className="mt-2">{plan.goal}</p>
          <p className="mt-1 text-muted-foreground">{plan.boundary}</p>
          {plan.task !== plan.goal && <p className="mt-2">{plan.task}</p>}
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer font-medium">Map evidence ({plan.evidence.length})</summary>
            <ul className="mt-2 space-y-1 font-mono">
              {plan.evidence.map((label, i) => <li key={i}>{label}</li>)}
            </ul>
          </details>
        </header>
        {!plan.complete && candidates.length > 0 && (
          <section className="space-y-3 border-y py-4">
            <h2 className="font-semibold">Reuse an existing Page</h2>
            <p className="text-xs text-muted-foreground">
              Exact titles, similar titles and shared evidence come first. Linking updates the map without calling an Agent.
            </p>
            <select aria-label="Existing Page" value={pageId} disabled={busy}
              onChange={e => setPageId(e.target.value)}
              className="block w-full rounded-md border bg-background px-2 py-2">
              <option value="">Choose a Page…</option>
              {candidates.map(p => (
                <option key={p.id} value={p.id}>
                  {p.title} · {p.id.slice(-6)}{p.exact ? " · same title" : p.near ? " · similar title" : ""}
                  {p.sharedFiles ? ` · ${p.sharedFiles} shared files` : ""}
                </option>
              ))}
            </select>
            {selected && (
              <div className="flex flex-wrap items-center gap-3">
                <Link href={selected.href} target="_blank" rel="noopener" className="underline">Read {selected.title}</Link>
                <button type="button" disabled={busy} onClick={() => void run("reuse")}
                  className="rounded-md border border-primary px-3 py-2 font-medium disabled:opacity-50">
                  Link this Page
                </button>
              </div>
            )}
          </section>
        )}
        {plan.blocked && <p role="status">{plan.blocked}</p>}
        {(!plan.blocked || rename) && (
          <section className="space-y-3">
            <h2 className="font-semibold">Propose a new Page</h2>
            <p>Review a draft based on the Feature and its evidence. Writing starts only after approval.</p>
            {rename && (
              <label className="block space-y-1">
                <span>New Page title</span>
                <input value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)}
                  maxLength={MAX_PROPOSED_TITLE_CHARS} className="block w-full rounded-md border bg-background px-2 py-2" />
              </label>
            )}
            <AgentModelField choice={writing} availableOnly label="Page writing profile" />
            <Link className="block text-xs font-medium underline" href="/wiki/models">Open Model setup</Link>
            <button type="button" disabled={busy || (rename && (!title.trim() || normalizedTitle(title) === normalizedTitle(plan.title)))} onClick={() => void run("review")}
              className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50">
              Review proposed Page
            </button>
          </section>
        )}
      </div>
    </div>
  );
}
