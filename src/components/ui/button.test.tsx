import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { Button } from "./button";

/**
 * Controls change their contrast-relevant properties at once (COD-314): a
 * transition on opacity or on a foreground/background swap lets a reader, and
 * axe, see a frame below contrast between two states that both pass.
 */
describe("controls keep contrast while they change state (COD-314)", () => {
  it("eases only the Button's focus ring and press, never its opacity or colours", () => {
    render(
      <Button disabled variant="outline">
        Run
      </Button>,
    );
    const classes = screen.getByRole("button", { name: "Run" }).className.split(/\s+/);
    expect(classes).toContain("transition-[box-shadow,translate]");
    expect(classes).toContain("motion-reduce:transition-none");
    expect(classes.filter((name) => /^transition(-all|-colors|-opacity)?$/.test(name))).toEqual([]);
    // Disabled still dims it; it is the change between the two that is no longer animated.
    expect(classes).toContain("disabled:opacity-50");
  });

  it.each([
    ["the tooltip", "src/components/ui/tooltip.tsx", /fade-(in|out)-0/],
    ["the raw API-call arrows switch", "src/components/wiki/workspace-call-folds.tsx", /transition-colors/],
    ["the map's line filters", "src/components/wiki/workspace-map-panel.tsx", /transition-colors/],
    ["Workspace Ask's panel", "src/components/wiki/workspace-ask.tsx", /fade-in-0/],
    ["an answer's sources", "src/components/wiki/ask-turns.tsx", /fade-in-0/],
  ])("animates no opacity or colour swap in %s", (_name, file, forbidden) => {
    expect(readFileSync(join(process.cwd(), file), "utf8")).not.toMatch(forbidden);
  });
});
