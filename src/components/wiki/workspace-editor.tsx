"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";

export const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

const LOCATION_PLACEHOLDER = "/home/you/workspaces/checkout  or  C:\\Users\\you\\workspaces\\checkout";
const LOCATION_HELP =
  "The exact absolute path of a folder on this machine. It is created if missing and must not already hold a workspace.json. The workspace's name and members are saved there; this machine keeps only the path.";

/** What the form holds; a field the form does not show is handed back as it came in. */
export type WorkspaceDraft = { name: string; picked: string[]; location: string };

/**
 * Which parts of a Workspace the form edits. A new one needs all three; an
 * existing one is renamed in its Settings and given members in its Projects,
 * so neither edit sends what it did not show (`members` left out of an edit
 * keeps the list, unregistered members included).
 */
export type EditorMode = "create" | "rename" | "members";

const TITLES: Record<EditorMode, string> = {
  create: "New workspace",
  rename: "Rename workspace",
  members: "Edit projects",
};
const SUBMITS: Record<EditorMode, string> = {
  create: "Create workspace",
  rename: "Save",
  members: "Save",
};

/**
 * The form that creates a **Workspace** or edits one, over the projects
 * registered on this machine.
 */
export function WorkspaceEditor({
  mode,
  initial,
  projects,
  unregistered = 0,
  error,
  onSubmit,
  onCancel,
}: {
  mode: EditorMode;
  initial: WorkspaceDraft;
  /** Every registered project, for the member picker. */
  projects: { path: string; name: string }[];
  /** Members that are no longer registered, which a members edit removes. */
  unregistered?: number;
  error: string | null;
  onSubmit: (draft: WorkspaceDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const ids = useId();
  const showsName = mode !== "members";
  const showsMembers = mode !== "rename";
  return (
    <form
      className="mt-4 rounded-lg border border-border bg-card p-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(draft);
      }}
    >
      <h2 className="text-sm font-semibold">{TITLES[mode]}</h2>
      {showsName && (
        <>
          <label htmlFor={`${ids}-name`} className="mt-3 block text-xs font-medium">
            Name
          </label>
          <input
            id={`${ids}-name`}
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder="Checkout product"
            className={`${FIELD} mt-1`}
          />
        </>
      )}
      {mode === "create" && (
        <LocationField
          id={`${ids}-location`}
          value={draft.location}
          onChange={(location) => setDraft({ ...draft, location })}
        />
      )}
      {showsMembers && (
        <fieldset className="mt-4">
          <legend className="text-xs font-medium">Projects</legend>
          {projects.length === 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">
              No project is registered yet. Add one from the project switcher first.
            </p>
          ) : (
            <ul className="mt-1 space-y-1">
              {projects.map((project) => {
                const checked = draft.picked.includes(project.path);
                return (
                  <li key={project.path}>
                    <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 text-sm hover:bg-muted/50">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setDraft({
                            ...draft,
                            picked: checked
                              ? draft.picked.filter((path) => path !== project.path)
                              : [...draft.picked, project.path],
                          })
                        }
                        className="mt-1"
                      />
                      <span className="min-w-0">
                        <span className="font-medium">{project.name}</span>
                        <span className="block break-all font-mono text-xs text-muted-foreground">{project.path}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </fieldset>
      )}
      {mode === "members" && (
        <p className="mt-3 text-xs text-muted-foreground" data-keeps-member-data>
          Taking a project out of this workspace changes only the workspace&rsquo;s list. The project stays
          registered, with its wiki, Pages and Feature map as they are, and the Connections and Hand-overs this
          workspace stores about it are kept.
        </p>
      )}
      {mode === "members" && unregistered > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          Saving removes {unregistered} member{unregistered === 1 ? "" : "s"} that{" "}
          {unregistered === 1 ? "is" : "are"} no longer registered.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="mt-4 flex gap-2">
        <Button type="submit" size="sm">
          {SUBMITS[mode]}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * A save location typed as an exact absolute path: a browser cannot hand the
 * server the path of a folder it picked.
 */
export function LocationField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <>
      <label htmlFor={id} className="mt-3 block text-xs font-medium">
        Save location
      </label>
      <input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={LOCATION_PLACEHOLDER}
        aria-describedby={`${id}-help`}
        spellCheck={false}
        autoComplete="off"
        className={`${FIELD} mt-1 font-mono text-foreground`}
      />
      <p id={`${id}-help`} className="mt-1 text-xs opacity-80">
        {LOCATION_HELP}
      </p>
    </>
  );
}

export function LocationForm({
  id,
  submitLabel,
  error,
  onSubmit,
  onCancel,
}: {
  id: string;
  submitLabel: string;
  error: string | null;
  onSubmit: (location: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [location, setLocation] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        await onSubmit(location);
        setSaving(false);
      }}
    >
      <LocationField id={`${id}-location`} value={location} onChange={setLocation} />
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button type="submit" size="sm" disabled={saving || location.trim() === ""}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
