"use client";

/**
 * The display half of a click-to-edit field: shows the current value and swaps
 * in the editor when activated.
 *
 * It has to be a real `<button>`. A bare `onClick` on an `<h1>`/`<p>` is
 * reachable by a pointer and not by a keyboard: no tab stop, no Enter or
 * Space, and nothing telling a screen-reader user the text does anything at
 * all — which would leave renaming a proposed page, the whole point of the
 * review step, mouse-only (AUD-005).
 *
 * The value stays the accessible *name* (so the field still announces what it
 * holds) and `action` becomes the description, which is the pairing a
 * click-to-edit control wants: "Auth flow, Rename this page", not "Rename this
 * page" with the value lost. `cursor-text` keeps the "this is editable prose"
 * affordance a button would otherwise take away.
 */
export function EditTrigger({
  action,
  onEdit,
  className,
  children,
}: {
  /** What activating this does, e.g. "Rename this page". */
  action: string;
  onEdit: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onEdit}
      title={action}
      className={`w-full cursor-text text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className ?? ""}`}
    >
      {children}
    </button>
  );
}
