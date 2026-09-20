"use client";

import { useCallback, useEffect, useState } from "react";
import { fetchJson, getJson } from "@/lib/http/action-result";
import type { DecisionSettings } from "@/lib/decisions/settings";
import type { DecisionReviewReport } from "@/lib/decisions/report";
import { ProviderCredentialControl } from "./provider-credential-control";

type Setup = {
  settings: DecisionSettings;
  providers: { id: string; name: string; credentialEnv: string; models: { id: string; name: string }[] }[];
  credential: { configured: boolean; source: "environment" | "stored" | null };
  history: DecisionReviewReport[];
};

export function DecisionSetup() {
  const [data, setData] = useState<Setup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const result = await getJson<Setup>("/api/decisions");
    if (!result.ok) throw new Error(result.error);
    setData(result.data);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void getJson<Setup>("/api/decisions", { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) setData(result.data);
      else setError(result.error);
    });
    return () => controller.abort();
  }, []);

  async function save(settings: DecisionSettings) {
    setBusy(true);
    setError(null);
    try {
      const result = await fetchJson<{ settings: DecisionSettings }>("/api/decisions", { method: "PUT", body: settings });
      if (!result.ok) throw new Error(result.error);
      setData((current) => current ? { ...current, settings: result.data.settings } : current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save decision settings");
    } finally {
      setBusy(false);
    }
  }
  const provider = data?.providers.find((p) => p.id === data.settings.provider);
  const history = data?.history ?? [];
  return <section className="mt-6 rounded-xl border border-border bg-card p-5 shadow-sm sm:p-6" aria-labelledby="decision-setup-title">
    <h2 id="decision-setup-title" className="text-base font-semibold">Decision acceleration</h2>
    <p className="mt-1 text-xs leading-5 text-muted-foreground">
      Pilot for Consolidate review. Evaluate existing candidates using their titles, purposes, and Category shelves.
      Structural changes still require your approval. Settings apply to this CodeWiki server and are fixed when a review starts.
    </p>
    {data ? <>
      <label className="mt-4 flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" role="switch" checked={data.settings.enabled}
          disabled={busy || (!data.credential.configured && !data.settings.enabled)}
          onChange={(event) => void save({ ...data.settings, enabled: event.target.checked })} />
        Enable decision acceleration
      </label>
      {!data.credential.configured ? <p className="mt-2 text-xs text-muted-foreground">
        Add an API key below to enable the pilot. If a configured key is removed, reviews use the Maintenance Agent.
      </p> : null}
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        <label className="text-xs font-medium">Provider
          <select aria-label="Decision provider" value={data.settings.provider} disabled={busy}
            onChange={(event) => {
              const next = data.providers.find((p) => p.id === event.target.value)!;
              void save({ ...data.settings, provider: next.id, model: next.models[0].id });
            }} className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
            {data.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium">Model
          <select aria-label="Decision model" value={data.settings.model} disabled={busy}
            onChange={(event) => void save({ ...data.settings, model: event.target.value })}
            className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
            {provider?.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium">Mode
          <select aria-label="Decision mode" value={data.settings.mode} disabled={busy}
            onChange={(event) => void save({ ...data.settings, mode: event.target.value as "shadow" | "active" })}
            className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
            <option value="shadow">Compare with Agent</option>
            <option value="active">Use judgments (pilot)</option>
          </select>
        </label>
      </div>
      <p className="mt-3 text-xs leading-5 text-muted-foreground">
        {data.settings.mode === "shadow"
          ? "Comparison mode runs both reviewers and keeps the Maintenance Agent's verdicts. It adds evaluation cost; it does not accelerate the review."
          : "Use judgments skips the Maintenance Agent only when every candidate passes the pilot's confidence gate. Uncertain answers and service failures fall back to the Agent. The thresholds have not been calibrated on your wiki."}
      </p>
      {provider ? <ProviderCredentialControl providerId={provider.id} name={provider.name}
        endpoint={`/api/decisions/${provider.id}-credential`} environmentVariable={provider.credentialEnv}
        description="Used only for enabled decision reviews. No repository tools or source files are sent."
        source={data.credential.source} onRefresh={refresh} loading={busy} /> : null}
      {history.length ? <div className="mt-5 border-t border-border pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium">Recent decision reviews</h3>
          <button type="button" className="text-xs text-primary underline" onClick={() => void refresh().catch(() => setError("Could not refresh review history"))}>Refresh history</button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">Across this server. Agreement compares reviewers; it is not an accuracy score.</p>
        <ul className="mt-2 space-y-2 text-xs text-muted-foreground">
          {history.slice(0, 5).map((row, i) => <li key={`${row.at}-${i}`}>
            <span className="font-medium text-foreground">{row.model} · {row.outcome}</span>
            {" · "}{row.candidates} candidates · {row.accepted} passed gate · {row.decisionMs} ms
            {row.compared ? ` · ${row.disagreements}/${row.compared} disagreements` : ""}
            {row.reason ? ` · ${row.reason}` : ""}
            {` · ${row.avoidedAgentCalls} Agent calls avoided`}
          </li>)}
        </ul>
      </div> : null}
    </> : !error ? <p role="status" className="mt-4 text-sm text-muted-foreground">Loading decision settings…</p> : null}
    {busy ? <p role="status" className="mt-3 text-xs text-muted-foreground">Saving decision settings…</p> : null}
    {error ? <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p> : null}
  </section>;
}
