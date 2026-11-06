import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { emptyUsage } from "@/lib/agents/token-usage";
import { ErrorView } from "./plan-shell-views";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

/**
 * The error screen is the only place a failed run explains itself, and a failing
 * Agent usually says why in its own output. These pin both halves: the phase the
 * run reports, and that the phase's captured log is reachable.
 */
function failedState(over: Partial<OutlineStateSnapshot> = {}): OutlineStateSnapshot {
  return {
    phase: "error",
    errorMessage: "Categorizing agent exited with code 1",
    categoryStdout: "",
    outlineStdout: "",
    batch: [],
    draftPages: [],
    surveyMarkdown: "",
    tokenUsage: emptyUsage(),
    ...over,
  } as unknown as OutlineStateSnapshot;
}

describe("ErrorView", () => {
  it("names the phase it was given", () => {
    render(
      <ErrorView
        state={failedState()}
        phaseAtError="categorizing"
        onStartOver={async () => {}}
      />,
    );

    // The run failed in `categorizing`; reporting `batching` sent readers to the
    // wrong stage entirely.
    expect(screen.getByText("categorizing")).toBeVisible();
    expect(screen.getByText("Categorizing agent exited with code 1")).toBeVisible();
  });

  it("exposes the failing phase's Agent output", () => {
    render(
      <ErrorView
        state={failedState({
          categoryStdout:
            "Reading roots…\nAPI Error: 529 Overloaded. This is a server-side issue.",
        })}
        phaseAtError="categorizing"
        onStartOver={async () => {}}
      />,
    );

    // Collapsed by default — the reason itself is in the message above; this is
    // the full tail for when it isn't enough.
    expect(screen.getByText("Agent output (categorizing)")).toBeVisible();
    expect(screen.getByText(/529 Overloaded/)).toBeInTheDocument();
  });

  it("shows no log block when the phase captured nothing", () => {
    render(
      <ErrorView
        state={failedState({ categoryStdout: "   \n\n" })}
        phaseAtError="categorizing"
        onStartOver={async () => {}}
      />,
    );

    expect(screen.queryByText(/^Agent output/)).toBeNull();
  });

  it("reads the planning log for a phase that failed before generation", () => {
    render(
      <ErrorView
        state={failedState({ outlineStdout: "proposing pages…\nrefused: unknown model" })}
        phaseAtError="outlining"
        onStartOver={async () => {}}
      />,
    );

    expect(screen.getByText("Agent output (outlining)")).toBeVisible();
    expect(screen.getByText(/unknown model/)).toBeInTheDocument();
  });
});
