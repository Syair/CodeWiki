"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronsUpDown,
  Check,
  FolderPlus,
  Folder,
  Trash2,
} from "lucide-react";
import type { Project, Registry } from "@/lib/projects/registry";

type Props = {
  initial: Registry;
};

export function ProjectSwitcher({ initial }: Props) {
  const router = useRouter();
  const [registry, setRegistry] = useState<Registry>(initial);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const panelRef = useRef<HTMLDivElement>(null);

  const current =
    registry.projects.find((p) => p.path === registry.currentPath) ??
    registry.projects[0] ??
    null;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false);
        setAdding(false);
        setError(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const refresh = async () => {
    const res = await fetch("/api/projects", { cache: "no-store" });
    if (res.ok) setRegistry((await res.json()) as Registry);
  };

  const switchTo = async (path: string) => {
    setError(null);
    const res = await fetch("/api/projects/current", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    await refresh();
    setOpen(false);
    // Land on / — it resolves to the *new* project's overview/first page.
    // Staying on the current URL would 404: the old project's slug almost
    // never exists in the new project's wiki.
    startTransition(() => {
      router.push("/");
      router.refresh();
    });
  };

  const addAndSwitch = async () => {
    setError(null);
    const path = newPath.trim();
    if (!path) {
      setError("Path required");
      return;
    }
    const add = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!add.ok) {
      setError(await add.text());
      return;
    }
    const project = (await add.json()) as Project;
    setNewPath("");
    setAdding(false);
    await switchTo(project.path);
  };

  const remove = async (path: string) => {
    if (!confirm(`Remove ${path} from the project list?`)) return;
    setError(null);
    const wasCurrent = path === registry.currentPath;
    const res = await fetch("/api/projects", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    await refresh();
    startTransition(() => {
      // Removing the current project silently switches to another one —
      // same stale-slug problem as switchTo, so re-land on /.
      if (wasCurrent) router.push("/");
      router.refresh();
    });
  };

  return (
    <div className="relative" ref={panelRef}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
        disabled={isPending}
      >
        <Folder className="size-3.5 text-muted-foreground" />
        <span className="max-w-[180px] truncate">
          {current?.name ?? "No project"}
        </span>
        <ChevronsUpDown className="size-3 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute right-0 top-9 z-50 w-80 rounded-lg border border-border bg-popover shadow-xl">
          <div className="border-b border-border p-2">
            <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Projects
            </p>
            <ul className="space-y-0.5">
              {registry.projects.map((p) => {
                const isCurrent = p.path === registry.currentPath;
                return (
                  <li
                    key={p.path}
                    className="group flex items-center gap-1 focus-within:bg-muted/30 rounded-md"
                  >
                    <button
                      onClick={() => switchTo(p.path)}
                      className={`flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/60 ${
                        isCurrent ? "bg-muted/40" : ""
                      }`}
                    >
                      <span className="flex size-3.5 items-center justify-center">
                        {isCurrent ? (
                          <Check className="size-3.5 text-primary" />
                        ) : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium">
                          {p.name}
                        </span>
                        <span className="block truncate font-mono text-[10px] text-muted-foreground">
                          {p.path}
                        </span>
                      </span>
                    </button>
                    <button
                      onClick={() => remove(p.path)}
                      title={`Remove ${p.name} from the project list`}
                      className="rounded p-1 opacity-0 transition-opacity hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                      aria-label={`Remove ${p.name}`}
                    >
                      <Trash2 className="size-3 text-destructive" />
                    </button>
                  </li>
                );
              })}
              {registry.projects.length === 0 && (
                <li className="px-2 py-1.5 text-xs text-muted-foreground">
                  No projects yet.
                </li>
              )}
            </ul>
          </div>

          <div className="p-2">
            {adding ? (
              <div className="space-y-2">
                <input
                  autoFocus
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder="/absolute/path/to/codebase"
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addAndSwitch();
                    if (e.key === "Escape") {
                      setAdding(false);
                      setNewPath("");
                      setError(null);
                    }
                  }}
                />
                {error && (
                  <p className="text-[11px] text-destructive">{error}</p>
                )}
                <div className="flex gap-2">
                  <button
                    onClick={addAndSwitch}
                    className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    Add &amp; switch
                  </button>
                  <button
                    onClick={() => {
                      setAdding(false);
                      setNewPath("");
                      setError(null);
                    }}
                    className="rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setAdding(true)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              >
                <FolderPlus className="size-3.5" />
                Add project…
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
