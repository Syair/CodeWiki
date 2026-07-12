"use client";

import { createClient, type Session } from "@supabase/supabase-js";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CloudProjectInvitation,
  CloudProjectMember,
  CloudProjectSummary,
  CloudPublicConfig,
  CloudWorkspaceStorageUsage,
} from "@/lib/cloud/contracts";
import {
  acceptCloudProjectInvitation,
  createPersonalCloudProject,
  deleteCloudProject,
  exportCloudProject,
  getWorkspaceStorageUsage,
  inviteCloudProjectViewer,
  listCloudProjectMembers,
  listMyCloudProjectInvitations,
  listOwnedCloudProjects,
  revokeCloudProjectMember,
} from "@/lib/cloud/rpc";
import { readActionResponse } from "@/lib/http/action-result";

type LocalProject = {
  name: string;
  sourceRoot: string;
  wikiDir: string;
  cloudProjectId: string | null;
  pages: Array<{ slug: string; title: string }>;
};

type PublishResponse = {
  snapshotId: string;
  created: boolean;
  hostedPath: string;
  wikiRevision: string;
};

type CompletePublishResponse = PublishResponse & {
  pageCount: number;
  assetCount: number;
  insertedBlobs: number;
  reusedBlobs: number;
};

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}

export function CloudPanel({
  config,
  localProject,
}: {
  config: CloudPublicConfig | null;
  localProject: LocalProject | null;
}) {
  const client = useMemo(
    () =>
      config
        ? createClient(config.url, config.publishableKey, {
            auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true },
          })
        : null,
    [config],
  );
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [projects, setProjects] = useState<CloudProjectSummary[]>([]);
  const [invitations, setInvitations] = useState<CloudProjectInvitation[]>([]);
  const [members, setMembers] = useState<CloudProjectMember[]>([]);
  const [canManageMembers, setCanManageMembers] = useState(false);
  const [storageUsage, setStorageUsage] =
    useState<CloudWorkspaceStorageUsage | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [sourceRoot, setSourceRoot] = useState(localProject?.sourceRoot ?? "");
  const [wikiDir, setWikiDir] = useState(localProject?.wikiDir ?? "");
  const [confirmMismatch, setConfirmMismatch] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [binding, setBinding] = useState(localProject?.cloudProjectId ?? null);
  const [reconnectProjectId, setReconnectProjectId] = useState(localProject?.cloudProjectId ?? "");
  const [selectedSlug, setSelectedSlug] = useState(localProject?.pages[0]?.slug ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [published, setPublished] = useState<PublishResponse | null>(null);
  const [completePublished, setCompletePublished] =
    useState<CompletePublishResponse | null>(null);

  const refreshProjects = useCallback(
    async (token: string) => {
      if (!config) return;
      const [nextProjects, nextInvitations] = await Promise.all([
        listOwnedCloudProjects(config, token),
        listMyCloudProjectInvitations(config, token),
      ]);
      setProjects(nextProjects);
      setInvitations(nextInvitations);
    },
    [config],
  );

  const refreshMembers = useCallback(
    async (token: string, cloudProjectId: string | null) => {
      if (!config || !cloudProjectId) {
        setMembers([]);
        setCanManageMembers(false);
        setStorageUsage(null);
        return;
      }
      try {
        const [nextMembers, nextUsage] = await Promise.all([
          listCloudProjectMembers(config, token, cloudProjectId),
          getWorkspaceStorageUsage(config, token, cloudProjectId),
        ]);
        setMembers(nextMembers);
        setStorageUsage(nextUsage);
        setCanManageMembers(true);
      } catch {
        setMembers([]);
        setCanManageMembers(false);
        setStorageUsage(null);
      }
    },
    [config],
  );

  useEffect(() => {
    if (!client) return;
    void client.auth.getSession().then(({ data }) => {
      setSession(data.session);
      if (data.session) {
        void refreshProjects(data.session.access_token).catch((error: unknown) => {
          setMessage(error instanceof Error ? error.message : String(error));
        });
        void refreshMembers(data.session.access_token, binding);
      }
    });
    const { data } = client.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      if (next) {
        void refreshProjects(next.access_token).catch((error: unknown) => {
          setMessage(error instanceof Error ? error.message : String(error));
        });
        void refreshMembers(next.access_token, binding);
      }
    });
    return () => data.subscription.unsubscribe();
  }, [binding, client, refreshMembers, refreshProjects]);

  if (!config) {
    return (
      <section className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <h1 className="text-xl font-semibold">CodeWiki Cloud</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Local CodeWiki is unchanged. To enable the opt-in Cloud tracer, set
          CODEWIKI_CLOUD_URL and CODEWIKI_CLOUD_PUBLISHABLE_KEY when starting
          the local server.
        </p>
      </section>
    );
  }

  const authenticate = async (mode: "sign-in" | "sign-up") => {
    if (!client) return;
    setBusy(mode);
    setMessage(null);
    const result =
      mode === "sign-up"
        ? await client.auth.signUp({ email, password })
        : await client.auth.signInWithPassword({ email, password });
    setBusy(null);
    setMessage(result.error?.message ?? (mode === "sign-up" ? "Account created." : "Signed in."));
  };

  const bind = async (cloudProjectId: string) => {
    setBusy("bind");
    setMessage(null);
    const response = await fetch("/api/cloud/binding", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cloudProjectId }),
    });
    const result = await readActionResponse<{ cloudProjectId: string }>(response);
    setBusy(null);
    if (!result.ok) return setMessage(result.error);
    setBinding(result.data.cloudProjectId);
    if (session) await refreshMembers(session.access_token, result.data.cloudProjectId);
    setMessage("Local source root and wiki dir are bound to the Cloud project.");
  };

  const createAndBind = async () => {
    if (!session || !config || !localProject) return;
    setBusy("create");
    setMessage(null);
    try {
      const id = await createPersonalCloudProject(
        config,
        session.access_token,
        localProject.name,
      );
      await refreshProjects(session.access_token);
      await bind(id);
    } catch (error) {
      setBusy(null);
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const publish = async () => {
    if (!session || !selectedSlug || !config || !binding) return;
    setBusy("publish");
    setMessage(null);
    setPublished(null);
    const response = await fetch("/api/cloud/publish-one", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ slug: selectedSlug }),
    });
    const result = await readActionResponse<PublishResponse>(response);
    setBusy(null);
    if (!result.ok) return setMessage(result.error);
    setPublished(result.data);
    let quotaMessage = "";
    try {
      const nextUsage = await getWorkspaceStorageUsage(
        config, session.access_token, binding,
      );
      setStorageUsage(nextUsage);
      if (nextUsage.warning) {
        quotaMessage = ` Storage warning: ${formatBytes(nextUsage.usedBytes)} of ${formatBytes(nextUsage.storageLimitBytes)} used.`;
      }
    } catch {
      // Publication succeeded; a usage refresh must not turn it into a failure.
    }
    setMessage(`${result.data.created ? "Private snapshot published." : "Identical snapshot already exists; reused it."}${quotaMessage}`);
  };

  const publishComplete = async () => {
    if (!session || !config || !binding) return;
    setBusy("publish-complete");
    setMessage(null);
    setCompletePublished(null);
    const response = await fetch("/api/cloud/publish", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.access_token}`,
      },
      body: "{}",
    });
    const result = await readActionResponse<CompletePublishResponse>(response);
    setBusy(null);
    if (!result.ok) return setMessage(result.error);
    setCompletePublished(result.data);
    let quotaMessage = "";
    try {
      const nextUsage = await getWorkspaceStorageUsage(
        config, session.access_token, binding,
      );
      setStorageUsage(nextUsage);
      if (nextUsage.warning) {
        quotaMessage = ` Storage warning: ${formatBytes(nextUsage.usedBytes)} of ${formatBytes(nextUsage.storageLimitBytes)} used.`;
      }
    } catch {
      // Publication succeeded; a usage refresh must not turn it into a failure.
    }
    setMessage(`${result.data.created ? "Complete immutable wiki snapshot published." : "Identical complete snapshot already exists; reused it."}${quotaMessage}`);
  };

  const acceptInvitation = async (invitationId: string) => {
    if (!session || !config) return;
    setBusy(`accept-${invitationId}`);
    setMessage(null);
    try {
      await acceptCloudProjectInvitation(config, session.access_token, invitationId);
      await refreshProjects(session.access_token);
      setMessage("Invitation accepted. The private project is now available.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const inviteViewer = async () => {
    if (!session || !config || !binding) return;
    setBusy("invite");
    setMessage(null);
    try {
      await inviteCloudProjectViewer(
        config,
        session.access_token,
        binding,
        inviteEmail,
      );
      setInviteEmail("");
      await refreshMembers(session.access_token, binding);
      setMessage("Private viewer invitation created.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const revokeViewer = async (userId: string) => {
    if (!session || !config || !binding) return;
    setBusy(`revoke-${userId}`);
    setMessage(null);
    try {
      await revokeCloudProjectMember(
        config,
        session.access_token,
        binding,
        userId,
      );
      await refreshMembers(session.access_token, binding);
      setMessage("Viewer access revoked immediately.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const reconnect = async () => {
    if (!session) return;
    const cloudProjectId = reconnectProjectId || binding || projects[0]?.id;
    if (!cloudProjectId) return;
    setBusy("reconnect");
    setMessage(null);
    const response = await fetch("/api/cloud/reconnect", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({
        cloudProjectId,
        sourceRoot,
        wikiDir,
        confirmMismatch,
      }),
    });
    const result = await readActionResponse<{
      cloudProjectId: string;
      matchedCurrentSnapshot: boolean;
      pageCount: number;
    }>(response);
    setBusy(null);
    if (!result.ok) return setMessage(result.error);
    setBinding(result.data.cloudProjectId);
    setConfirmMismatch(false);
    setMessage(`Reconnected the same Cloud project to this machine (${result.data.pageCount} Pages verified${result.data.matchedCurrentSnapshot ? ", exact wiki match" : ", mismatch confirmed"}).`);
  };

  const boundProject = projects.find((project) => project.id === binding) ?? null;
  const requiredDeleteConfirmation = boundProject
    ? `DELETE ${boundProject.name}`
    : "";

  const downloadExport = async () => {
    if (!session || !config || !binding || !boundProject) return;
    setBusy("export");
    setMessage(null);
    try {
      const exported = await exportCloudProject(
        config,
        session.access_token,
        binding,
      );
      const blob = new Blob([`${JSON.stringify(exported, null, 2)}\n`], {
        type: "application/json",
      });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${boundProject.name.replace(/[^A-Za-z0-9._-]+/g, "-") || "codewiki-cloud"}-export.json`;
      link.click();
      window.URL.revokeObjectURL(url);
      setMessage(`Portable export prepared with ${exported.snapshots.length} immutable snapshots.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const deleteProject = async () => {
    if (!session || !config || !binding || !boundProject) return;
    setBusy("delete");
    setMessage(null);
    try {
      const receipt = await deleteCloudProject(
        config,
        session.access_token,
        binding,
        deleteConfirmation,
      );
      const response = await fetch("/api/cloud/binding", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cloudProjectId: null }),
      });
      const unbound = await readActionResponse<{ cloudProjectId: null }>(response);
      if (!unbound.ok) {
        throw new Error(`Cloud deletion completed, but local unbinding failed: ${unbound.error}`);
      }
      setBinding(null);
      setReconnectProjectId("");
      setDeleteConfirmation("");
      setMembers([]);
      setCanManageMembers(false);
      setStorageUsage(null);
      setPublished(null);
      setCompletePublished(null);
      await refreshProjects(session.access_token);
      setMessage(`Cloud project deleted and local paths preserved. Audit ${receipt.auditId}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="space-y-5">
      <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold">CodeWiki Cloud</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Publish immutable private wikis and share them with explicitly invited viewers. Local-only use remains available when signed out.
            </p>
          </div>
          {session ? (
            <button className="text-sm text-muted-foreground hover:text-foreground" onClick={() => client?.auth.signOut()}>
              Sign out
            </button>
          ) : null}
        </div>
      </div>

      {!session ? (
        <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
          <h2 className="font-semibold">Sign in</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <input className="rounded-md border bg-background px-3 py-2 text-sm" type="email" placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
            <input className="rounded-md border bg-background px-3 py-2 text-sm" type="password" placeholder="Password (8+ characters)" value={password} onChange={(event) => setPassword(event.target.value)} />
          </div>
          <div className="mt-3 flex gap-2">
            <button className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" disabled={busy !== null} onClick={() => authenticate("sign-in")}>Sign in</button>
            <button className="rounded-md border px-3 py-2 text-sm" disabled={busy !== null} onClick={() => authenticate("sign-up")}>Create account</button>
            <button className="rounded-md border px-3 py-2 text-sm" disabled={busy !== null} onClick={() => client?.auth.signInWithOAuth({ provider: "github", options: { redirectTo: `${location.origin}/cloud` } })}>Continue with GitHub</button>
          </div>
        </div>
      ) : (
        <>
          {invitations.length > 0 ? (
            <div className="rounded-xl border border-primary/30 bg-primary/5 p-6 shadow-sm">
              <h2 className="font-semibold">Pending private wiki invitations</h2>
              <div className="mt-3 space-y-2">
                {invitations.map((invitation) => (
                  <div key={invitation.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card p-3 text-sm">
                    <div>
                      <p className="font-medium">{invitation.projectName}</p>
                      <p className="text-xs text-muted-foreground">{invitation.role} access</p>
                    </div>
                    <button className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground" disabled={busy !== null} onClick={() => acceptInvitation(invitation.id)}>
                      Accept invitation
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
            <h2 className="font-semibold">1. Bind the local target</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {localProject ? `Local project: ${localProject.name}` : "No local project selected."}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {projects.map((project) => (
                <button key={project.id} className={`rounded-md border px-3 py-2 text-sm ${binding === project.id ? "border-primary bg-primary/10" : ""}`} disabled={!localProject || busy !== null} onClick={() => bind(project.id)}>
                  {project.name}{binding === project.id ? " · bound" : ""}
                </button>
              ))}
              <button className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" disabled={!localProject || busy !== null} onClick={createAndBind}>Create personal Cloud project</button>
            </div>
            {projects.length > 0 ? (
              <div className="mt-5 space-y-3 rounded-md border p-4">
                <h3 className="text-sm font-medium">Reconnect an existing Cloud project on this machine</h3>
                <p className="text-xs text-muted-foreground">Source root and wiki dir are independent, machine-local paths. Only the Cloud project id and path-independent wiki digest are checked remotely.</p>
                <select className="w-full rounded-md border bg-background px-3 py-2 text-sm" aria-label="Cloud project to reconnect" value={reconnectProjectId || binding || projects[0]?.id || ""} onChange={(event) => setReconnectProjectId(event.target.value)}>
                  {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                </select>
                <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" aria-label="Source root" value={sourceRoot} onChange={(event) => setSourceRoot(event.target.value)} />
                <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" aria-label="Wiki dir" value={wikiDir} onChange={(event) => setWikiDir(event.target.value)} />
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={confirmMismatch} onChange={(event) => setConfirmMismatch(event.target.checked)} />
                  Confirm replacing the binding if the selected wiki revision differs
                </label>
                <button className="rounded-md border px-3 py-2 text-sm" disabled={!sourceRoot || !wikiDir || busy !== null} onClick={reconnect}>Verify and reconnect</button>
              </div>
            ) : null}
          </div>

          <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
            <h2 className="font-semibold">2. Publish one validated Page</h2>
            <div className="mt-4 flex flex-wrap gap-2">
              <select className="min-w-64 rounded-md border bg-background px-3 py-2 text-sm" value={selectedSlug} onChange={(event) => setSelectedSlug(event.target.value)}>
                {localProject?.pages.map((page) => <option key={page.slug} value={page.slug}>{page.title}</option>)}
              </select>
              <button className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" disabled={!binding || !canManageMembers || !selectedSlug || busy !== null} onClick={publish}>Publish private snapshot</button>
            </div>
            {published ? (
              <div className="mt-4 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
                <p className="font-medium">Snapshot {published.snapshotId}</p>
                <p className="mt-1 font-mono text-xs text-muted-foreground">Wiki revision {published.wikiRevision}</p>
                <Link className="mt-2 inline-block font-medium text-primary underline" href={published.hostedPath}>Open private hosted Page</Link>
              </div>
            ) : null}
          </div>

          <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
            <h2 className="font-semibold">3. Publish the complete wiki atomically</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Validates every Page, the Routing map, and referenced image assets before atomically advancing the current snapshot.
            </p>
            <button className="mt-4 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" disabled={!binding || !canManageMembers || busy !== null} onClick={publishComplete}>
              Publish complete wiki snapshot
            </button>
            {completePublished ? (
              <div className="mt-4 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
                <p className="font-medium">
                  {completePublished.pageCount} Pages · {completePublished.assetCount} assets
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {completePublished.insertedBlobs} new blobs · {completePublished.reusedBlobs} reused
                </p>
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  Wiki revision {completePublished.wikiRevision}
                </p>
                <Link className="mt-2 inline-block font-medium text-primary underline" href={completePublished.hostedPath}>
                  Open complete private snapshot
                </Link>
              </div>
            ) : null}
          </div>

          {binding ? (
            <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
              <h2 className="font-semibold">4. Share this private wiki</h2>
              {canManageMembers ? (
                <>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Invitations grant viewer access only after the intended authenticated account accepts.
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <input
                      className="min-w-72 rounded-md border bg-background px-3 py-2 text-sm"
                      type="email"
                      placeholder="teammate@example.com"
                      value={inviteEmail}
                      onChange={(event) => setInviteEmail(event.target.value)}
                    />
                    <button className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" disabled={!inviteEmail || busy !== null} onClick={inviteViewer}>
                      Invite private viewer
                    </button>
                  </div>
                  <div className="mt-4 space-y-2">
                    {members.map((member) => (
                      <div key={`${member.email}-${member.status}`} className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
                        <div>
                          <p className="font-medium">{member.email}</p>
                          <p className="text-xs text-muted-foreground">{member.role} · {member.status}</p>
                        </div>
                        {member.role !== "owner" && member.status === "accepted" && member.userId ? (
                          <button className="rounded-md border px-3 py-1.5 text-xs text-destructive" disabled={busy !== null} onClick={() => revokeViewer(member.userId!)}>
                            Revoke access
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <p className="mt-1 text-sm text-muted-foreground">
                  Viewer access is active. Only the project owner can invite or revoke members.
                </p>
              )}
            </div>
          ) : null}

          {binding && canManageMembers && boundProject ? (
            <div className="rounded-xl border border-destructive/30 bg-card p-6 shadow-sm">
              <h2 className="font-semibold">5. Export or delete this Cloud project</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Export all immutable snapshots and collaboration data before deletion. Local source and wiki directories are never deleted.
              </p>
              {storageUsage ? (
                <div className="mt-4 rounded-md border p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium">Workspace storage</span>
                    <span className={storageUsage.warning ? "text-destructive" : "text-muted-foreground"}>
                      {formatBytes(storageUsage.usedBytes)} / {formatBytes(storageUsage.storageLimitBytes)}
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full ${storageUsage.warning ? "bg-destructive" : "bg-primary"}`}
                      style={{ width: `${Math.min(100, (storageUsage.usedBytes / storageUsage.storageLimitBytes) * 100)}%` }}
                    />
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {formatBytes(storageUsage.pageBytes)} Pages · {formatBytes(storageUsage.assetBytes)} assets · {formatBytes(storageUsage.routingBytes)} routing · {storageUsage.snapshotCount}/{storageUsage.snapshotLimit} retained snapshots
                  </p>
                </div>
              ) : null}
              <button
                className="mt-4 rounded-md border px-3 py-2 text-sm"
                disabled={busy !== null}
                onClick={downloadExport}
              >
                Download portable JSON export
              </button>
              <div className="mt-5 space-y-2 border-t pt-4">
                <label className="block text-xs font-medium" htmlFor="delete-cloud-project-confirmation">
                  Type <span className="font-mono">{requiredDeleteConfirmation}</span> to delete permanently
                </label>
                <input
                  id="delete-cloud-project-confirmation"
                  className="w-full rounded-md border border-destructive/40 bg-background px-3 py-2 text-sm"
                  value={deleteConfirmation}
                  onChange={(event) => setDeleteConfirmation(event.target.value)}
                />
                <button
                  className="rounded-md bg-destructive px-3 py-2 text-sm font-medium text-destructive-foreground"
                  disabled={deleteConfirmation !== requiredDeleteConfirmation || busy !== null}
                  onClick={deleteProject}
                >
                  Delete Cloud project
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
      {message ? <p className="rounded-md border bg-card px-4 py-3 text-sm">{message}</p> : null}
    </section>
  );
}
