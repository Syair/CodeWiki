import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  OutlineProgressCard,
  type OutlineProgress,
} from "./OutlineProgressCard";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

const NOW = Date.parse("2026-08-02T20:00:00.000Z");

function makeState({
  progress,
  scouts = [],
}: {
  progress?: OutlineProgress;
  scouts?: NonNullable<OutlineStateSnapshot["scouts"]>;
} = {}) {
  return {
    phase: "outlining",
    startedAt: "2026-08-02T19:45:00.000Z",
    updatedAt: "2026-08-02T19:59:55.000Z",
    surveyMarkdown: "",
    scouts,
    ...(progress ? { progress } : {}),
  } as unknown as OutlineStateSnapshot & { progress?: OutlineProgress };
}

describe("OutlineProgressCard", () => {
  it("shows determinate stage progress when both bounds are reported", () => {
    render(
      <OutlineProgressCard
        state={makeState({
          progress: {
            stage: "proposing",
            completed: 3,
            total: 10,
            stageStartedAt: "2026-08-02T19:45:00.000Z",
            lastActivityAt: "2026-08-02T19:59:55.000Z",
            heartbeatAt: "2026-08-02T19:59:58.000Z",
          },
        })}
        now={NOW}
      />,
    );

    expect(screen.getByText("Proposing pages")).toBeInTheDocument();
    expect(screen.getByText("3 / 10")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "3");
    expect(screen.getByText("Stage elapsed 15m 0s")).toBeInTheDocument();
  });

  it("does not invent a bar or count when one bound is missing", () => {
    render(
      <OutlineProgressCard
        state={makeState({
          progress: {
            stage: "merging",
            completed: 3,
            stageStartedAt: "2026-08-02T19:55:00.000Z",
            lastActivityAt: "2026-08-02T19:59:55.000Z",
            heartbeatAt: "2026-08-02T19:59:58.000Z",
          },
        })}
        now={NOW}
      />,
    );

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(/3 \/ /)).not.toBeInTheDocument();
  });

  it("distinguishes a fresh heartbeat from quiet output", () => {
    render(
      <OutlineProgressCard
        state={makeState({
          progress: {
            stage: "scouting",
            stageStartedAt: "2026-08-02T19:45:00.000Z",
            lastActivityAt: "2026-08-02T19:58:00.000Z",
            heartbeatAt: "2026-08-02T19:59:55.000Z",
          },
        })}
        now={NOW}
      />,
    );

    expect(screen.getByTestId("planning-liveness")).toHaveTextContent("Agent running");
    expect(screen.getByRole("status")).toHaveTextContent(
      "The agent is still running; waiting for output",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("stalled");
  });

  it("warns when the worker heartbeat is stale", () => {
    render(
      <OutlineProgressCard
        state={makeState({
          progress: {
            stage: "validating",
            stageStartedAt: "2026-08-02T19:45:00.000Z",
            lastActivityAt: "2026-08-02T19:55:00.000Z",
            heartbeatAt: "2026-08-02T19:59:20.000Z",
          },
        })}
        now={NOW}
      />,
    );

    expect(screen.getByTestId("planning-liveness")).toHaveTextContent("Heartbeat stale");
    expect(screen.getByRole("status")).toHaveTextContent("agent may be stalled");
  });

  it("derives scout status and candidate totals and lists each scout", () => {
    render(
      <OutlineProgressCard
        state={makeState({
          scouts: [
            {
              sliceId: "slice-a",
              kind: "area",
              areaTitles: ["Accounts"],
              status: "done",
              candidates: 2,
            },
            {
              sliceId: "slice-b",
              kind: "boundary",
              areaTitles: ["Accounts", "Billing"],
              status: "running",
            },
            {
              sliceId: "slice-c",
              kind: "area",
              areaTitles: ["Reports"],
              status: "queued",
            },
            {
              sliceId: "slice-d",
              kind: "area",
              areaTitles: ["Search"],
              status: "failed",
              error: "timed out",
            },
          ],
          progress: {
            stage: "scouting",
            stageStartedAt: "2026-08-02T19:45:00.000Z",
            lastActivityAt: "2026-08-02T19:59:55.000Z",
            heartbeatAt: "2026-08-02T19:59:58.000Z",
          },
        })}
        now={NOW}
      />,
    );

    expect(screen.getByTestId("scout-progress")).toHaveTextContent(
      "1 done · 1 running · 1 queued · 1 failed",
    );
    expect(screen.getByTestId("scout-progress")).toHaveTextContent("2 candidate pages found");
    expect(screen.getByRole("list", { name: "Scout details" })).toHaveTextContent(
      "Accounts ↔ Billing",
    );
    expect(screen.getByRole("list", { name: "Scout details" })).toHaveTextContent("timed out");
  });
});

