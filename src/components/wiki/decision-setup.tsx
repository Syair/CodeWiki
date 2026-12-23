"use client";

import { useCallback, useEffect, useState } from "react";
import type { DecisionSettings } from "@/lib/decisions/settings";
import {
  decisionCredentialClient,
  readDecisionSetup,
  saveDecisionSettings,
} from "@/lib/decisions/decisions-client";
import type { DecisionSetupView } from "@/lib/decisions/store";
import { describeFailure } from "@/lib/http/action-result";
import { ProviderCredentialControl } from "./provider-credential-control";

const tasks = [
  { id: "consolidation", label: "Consolidate review", description: "Review proposed placements; structural changes still require approval." },
  { id: "frontierAlias", label: "Planning · Handoff matching", description: "Compare endpoint identities. Uncertain judgments use the Planning Agent." },
  { id: "scoutContext", label: "Planning · Scout context", description: "Experiment with omitting unrelated purpose summaries. Keep page identities, target gaps and source scope." },
] as const;

type Setup = DecisionSetupView;

export function DecisionSetup() {
  const [data, setData] = useState<Setup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Re-read the setup; answers the failure, worded, or null. */
  const refresh = useCallback(async () => {
    const result = await readDecisionSetup();
    if (!result.ok) return describeFailure(result, "Reading decision settings");
    setData(result.data);
    return null;
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void readDecisionSetup(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) setData(result.data);
      else setError(describeFailure(result, "Reading decision settings"));
    });
    return () => controller.abort();
  }, []);

  async function save(settings: DecisionSettings) {
    setBusy(true);
    setError(null);
    const result = await saveDecisionSettings(settings);
    if (result.ok) {
      setData((current) => current ? { ...current, settings: result.data.settings } : current);
    } else {
      setError(describeFailure(result, "Saving decision settings"));
    }
    setBusy(false);
  }
  const provider = data?.providers.find((p) => p.id === data.settings.provider);
  const history = data?.history ?? [];
  return <section className="mt-6 rounded-xl border border-border bg-card p-5 shadow-sm sm:p-6" aria-labelledby="decision-setup-title">
    <h2 id="decision-setup-title" className="scroll-mt-10 text-base font-semibold">Decision acceleration</h2>
    <p className="mt-1 text-xs leading-5 text-muted-foreground">
      Choose each step independently. Provider and model apply across enabled steps on this server.
      Planning snapshots settings per batch; running work keeps its snapshot.
    </p>
    {data ? <>
      {!data.credential.configured ? <p className="mt-2 text-xs text-muted-foreground">
        Add an API key below to enable a step. Missing credentials preserve the original Agent path.
      </p> : null}
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="text-xs font-medium">Provider
          <select aria-label="Decision provider" value={data.settings.provider} disabled={busy}
            onChange={(event) => {
              const next = data.providers.find((p) => p.id === event.target.value)!;
              void save({ ...data.settings, provider: next.id, model: next.models[0].id });
            }} className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
            {data.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      </div>
      <div className="mt-4 divide-y divide-border rounded-md border border-border px-3">
        {tasks.map((task) => <div key={task.id} className="py-3">
          <label className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
            {task.label}
            <select aria-label={task.label} value={data.settings.tasks[task.id]} disabled={busy}
              onChange={(event) => void save({ ...data.settings, tasks: { ...data.settings.tasks,
                [task.id]: event.target.value as DecisionSettings["tasks"][typeof task.id] } })}
              className="h-9 rounded-md border border-input bg-background px-2 text-sm">
              <option value="off">Off</option>
              <option value="shadow" disabled={!data.credential.configured}>{task.id === "scoutContext" ? "Observe selection" : "Compare with Agent"}</option>
              <option value="active" disabled={!data.credential.configured}>Use judgments (experimental)</option>
            </select>
          </label>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{task.description}</p>
        </div>)}
      </div>
      <p className="mt-3 text-xs leading-5 text-muted-foreground">
        Compare and Observe keep the original results and add evaluation cost. Use judgments may save work,
        but thresholds have not been calibrated on your wiki. Scout context observations measure possible
        context reduction, not answer accuracy or proven speedup. Turning off a step restores its original path.
      </p>
      {provider ? <ProviderCredentialControl providerId={provider.id} name={provider.name}
        credential={decisionCredentialClient(provider.id)} environmentVariable={provider.credentialEnv}
        description="Enabled steps send bounded titles, summaries, endpoint names and source path metadata. No source bodies or repository tools are sent."
        source={data.credential.source} onRefresh={refresh} loading={busy} /> : null}
      {history.length ? <div className="mt-5 border-t border-border pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium">Recent decision reviews</h3>
          <button type="button" className="text-xs text-primary underline" onClick={() => void refresh().then((failure) => setError(failure))}>Refresh history</button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">Across this server. Agreement compares reviewers; it is not an accuracy score.</p>
        <ul className="mt-2 space-y-2 text-xs text-muted-foreground">
          {history.slice(0, 5).map((row, i) => <li key={`${row.at}-${i}`}>
            <span className="font-medium text-foreground">{tasks.find((task) => task.id === row.task)?.label ?? row.task} · {row.model} · {row.outcome}</span>
            {" · "}{row.candidates} candidates · {row.accepted} passed gate · {row.decisionMs} ms
            {row.compared ? ` · ${row.disagreements}/${row.compared} disagreements` : ""}
            {row.reason ? ` · ${row.reason}` : ""}
            {` · ${row.avoidedAgentCalls} Agent calls avoided`}
            {row.baselineModel ? ` · Agent: ${row.baselineModel}${row.baselineEffort ? ` / ${row.baselineEffort}` : ""}` : ""}
            {row.contextCharsBefore !== undefined && row.contextCharsAfter !== undefined
              ? ` · ${row.mode === "shadow" ? "possible " : ""}context reduction: ${row.contextCharsBefore - row.contextCharsAfter} chars` : ""}
            {row.decisionCacheHit ? " · selection reused" : ""}
          </li>)}
        </ul>
      </div> : null}
    </> : !error ? <p role="status" className="mt-4 text-sm text-muted-foreground">Loading decision settings…</p> : null}
    {busy ? <p role="status" className="mt-3 text-xs text-muted-foreground">Saving decision settings…</p> : null}
    {error ? <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p> : null}
  </section>;
}
