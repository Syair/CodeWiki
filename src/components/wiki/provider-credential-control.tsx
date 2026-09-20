"use client";

import { useState, type FormEvent } from "react";
import { KeyRound, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { fetchJson, type ActionFailure } from "@/lib/http/action-result";


/**
 * The credential endpoint answers `{ error }` like every other route, so the
 * shared reader already has the message. What stays local is the fallback: a
 * status-only failure names *this* request, not a generic one.
 */
function credentialError(failure: ActionFailure): string {
  if (failure.status === undefined) return failure.error;
  return failure.error === `Request failed (${failure.status})`
    ? `Credential request failed (${failure.status})`
    : failure.error;
}

export function ProviderCredentialControl({
  providerId, name, endpoint, environmentVariable, source, description, onRefresh, loading = false,
}: {
  providerId: string;
  name: string;
  endpoint: string;
  environmentVariable: string;
  source: "environment" | "stored" | null;
  description: string;
  onRefresh: () => Promise<void>;
  loading?: boolean;
}) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const environmentManaged = source === "environment";
  const stored = source === "stored";

  async function refreshAfterMutation() {
    setApiKey("");
    await onRefresh();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!apiKey.trim() || environmentManaged) return;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const result = await fetchJson(endpoint, {
        method: "PUT",
        body: { apiKey },
      });
      if (!result.ok) throw new Error(credentialError(result));
      await refreshAfterMutation();
      setNotice(stored ? `${name} API key replaced.` : `${name} API key saved.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the API key");
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!stored) return;
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      const result = await fetchJson(endpoint, {
        method: "DELETE",
      });
      if (!result.ok) throw new Error(credentialError(result));
      await refreshAfterMutation();
      setNotice(`${name} API key removed.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove the API key");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="mt-6 rounded-xl border border-border bg-card shadow-sm" aria-labelledby={`${providerId}-credential-title`}>
      <div className="flex items-start gap-3 border-b border-border bg-muted/20 px-5 py-4 sm:px-6">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <KeyRound className="size-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id={`${providerId}-credential-title`} className="text-base font-semibold">
            {name} API credential
          </h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {description}
          </p>
        </div>
        <span
          className={`rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide ${
            source
              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {loading ? "Checking" : source ? "Configured" : "Not configured"}
        </span>
      </div>

      <div className="px-5 py-5 sm:px-6">
        {environmentManaged ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-sm text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-100">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>
              Managed by <code>{environmentVariable}</code>. Environment configuration
              takes precedence; change it outside CodeWiki and restart the app.
            </p>
          </div>
        ) : (
          <form onSubmit={save} className="space-y-3">
            <label htmlFor={`${providerId}-api-key`} className="block text-xs font-medium text-foreground">
              {stored ? "Replace stored key" : "API key"}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={`${providerId}-api-key`}
                name={`${providerId}ApiKey`}
                type="password"
                autoComplete="off"
                data-1p-ignore="true"
                data-lpignore="true"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={stored ? "Enter a replacement key" : "Enter API key"}
                disabled={loading || busy !== null}
                className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-3 font-mono text-sm outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={loading || !apiKey.trim() || busy !== null}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
              >
                {busy === "save" ? <Loader2 className="size-4 animate-spin" /> : null}
                {stored ? "Replace key" : "Save key"}
              </button>
              {stored ? (
                <button
                  type="button"
                  onClick={remove}
                  disabled={loading || busy !== null}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-red-300 px-4 text-sm font-medium text-red-700 hover:bg-red-50 disabled:pointer-events-none disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/30"
                >
                  {busy === "remove" ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Trash2 className="size-4" />
                  )}
                  Remove key
                </button>
              ) : null}
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              The key is sent only to this local CodeWiki server and stored for
              the current OS user. It is never saved in browser preferences or
              returned by an API.
            </p>
          </form>
        )}

        {stored ? (
          <p className="mt-3 text-xs text-muted-foreground">
              Stored locally in <code>~/.codewiki/secrets.json</code> with restricted permissions.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mt-3 text-sm text-emerald-700 dark:text-emerald-300">
            {notice}
          </p>
        ) : null}
      </div>
    </section>
  );
}
