import { StepList, Step } from "@syair/codewiki";

export function GettingStarted() {
  return (
    <div style={{ maxWidth: 560 }}>
      <StepList>
        <Step number={1} title="Point CodeWiki at a repository">
          Run <code>codewiki init</code> inside your project root. CodeWiki clones
          the working tree and indexes every source file it can parse.
        </Step>
        <Step number={2} title="Generate the outline">
          The model drafts a page hierarchy from the module graph. Reorder or prune
          sections before any prose is written.
        </Step>
        <Step number={3} title="Review the citations">
          Each generated paragraph links back to the exact files it describes. Open
          a page and confirm the citations point at code that still exists.
        </Step>
      </StepList>
    </div>
  );
}
