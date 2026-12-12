"use client";

import { useId, useState } from "react";
import { FolderGit2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ModalShell } from "@/components/wiki/modal-shell";
import { describeFailure } from "@/lib/http/action-result";
import { bindProjectCheckout } from "@/lib/projects/projects-client";
import type { Project, ProjectWikiState } from "@/lib/projects/registry";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { inProject } from "@/lib/wiki/placement/reader-url";

type Holder = Project & Partial<ProjectWikiState>;

/** The initial choice for an ambiguous id belongs to ProjectUnavailable. */
export function ProjectBinding({
  projectId,
  projects,
}: {
  projectId: ProjectId;
  projects: Holder[];
}) {
  const [open, setOpen] = useState(false);
  const holders = projects.filter(p => p.projectId === projectId);
  const current = holders.find(p => p.projectIdOpens?.kind === "self");
  if (!current || holders.length < 2) return null;

  return (
    <div className="mb-2 rounded-md bg-muted/50 p-2 text-xs">
      <p>Project links open this checkout on this machine</p>
      <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{current.path}</p>
      <button
        type="button"
        className="mt-2 font-medium text-primary hover:underline"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        Change checkout for links
      </button>
      {open && (
        <BindingDialog
          key={current.path}
          projectId={projectId}
          current={current}
          choices={holders.filter(p => p.path !== current.path)}
          close={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function BindingDialog({
  projectId,
  current,
  choices,
  close,
}: {
  projectId: ProjectId;
  current: Project;
  choices: Project[];
  close: () => void;
}) {
  const group = useId();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = choices.find(choice => choice.path === path);
  const confirm = async () => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    const result = await bindProjectCheckout({ projectId, path: selected.path, expectedPath: current.path });
    if (!result.ok) {
      setBusy(false);
      setError(describeFailure(result, "Changing the checkout"));
      return;
    }
    // Reader caches and the old Page URL can both belong to the old checkout.
    window.location.assign(inProject(projectId, "/wiki/features"));
  };

  return (
    <ModalShell
      icon={<FolderGit2 aria-hidden="true" className="size-4 shrink-0" />}
      title={<h2 className="text-sm font-semibold">Change checkout for project links</h2>}
      onClose={close}
      closeDisabled={busy}
      footerStatus={null}
      footerActions={
        <>
          <Button size="sm" variant="ghost" onClick={close} disabled={busy}>Cancel</Button>
          <Button size="sm" onClick={() => void confirm()} disabled={!selected || busy}>
            {busy ? "Opening…" : "Use this checkout"}
          </Button>
        </>
      }
    >
      <div className="space-y-4 p-5 text-sm">
        <div>
          <p>Links to Project id <code className="break-all text-xs">{projectId}</code> currently open</p>
          <p className="mt-1 break-all font-mono text-xs">{current.path}</p>
        </div>
        <fieldset disabled={busy}>
          <legend className="mb-1 font-medium">Choose a different checkout</legend>
          {choices.map(choice => (
            <label key={choice.path} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-2 hover:bg-muted">
              <input
                type="radio"
                name={group}
                className="mt-1"
                checked={path === choice.path}
                onChange={() => { setPath(choice.path); setError(null); }}
              />
              <span className="min-w-0 break-all">
                {choice.name}
                <span className="block font-mono text-xs text-muted-foreground">{choice.path}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="text-xs text-muted-foreground">
          This changes where links open on this machine. Your default project and wiki files stay the same.
          This tab will open the selected checkout’s Feature map.
        </p>
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      </div>
    </ModalShell>
  );
}
