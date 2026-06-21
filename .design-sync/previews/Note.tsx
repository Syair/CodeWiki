import { Note } from "@syair/codewiki";

const col = { display: "flex", flexDirection: "column", gap: 4, maxWidth: 560 } as const;

export function Types() {
  return (
    <div style={col}>
      <Note type="info">
        Pages are generated from the current state of the repository and cite the
        exact files they describe.
      </Note>
      <Note type="tip" title="Keep citations fresh">
        Run drift detection after large refactors so every page points at code that
        still exists.
      </Note>
      <Note type="warning">
        Editing a generated page by hand will be overwritten the next time it is
        regenerated.
      </Note>
      <Note type="danger" title="Destructive">
        Deleting a wiki project removes all generated pages and cannot be undone.
      </Note>
    </div>
  );
}
