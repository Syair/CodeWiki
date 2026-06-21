import { StepList, Step } from "@syair/codewiki";

// Step renders meaningfully only inside a StepList, so it is shown in context.
export function SingleStep() {
  return (
    <div style={{ maxWidth: 560 }}>
      <StepList>
        <Step number={1} title="Connect a repository">
          Authorize CodeWiki to read the repository. Only the source tree is
          indexed — no commit history leaves your machine.
        </Step>
      </StepList>
    </div>
  );
}

export function StepWithFollowOn() {
  return (
    <div style={{ maxWidth: 560 }}>
      <StepList>
        <Step number={2} title="Generate the outline">
          CodeWiki proposes a page hierarchy derived from the module graph.
        </Step>
        <Step number={3} title="Publish the wiki">
          Approve the outline and the reader becomes available to your team.
        </Step>
      </StepList>
    </div>
  );
}
