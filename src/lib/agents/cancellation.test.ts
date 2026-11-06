import { describe, expect, it } from "vitest";
import {
  AgentCancelledError,
  cancelledResult,
  isCancellation,
  terminalReasonOfExit,
} from "./cancellation";

describe("isCancellation", () => {
  it("recognises a cancelled result and a thrown cancellation", () => {
    expect(isCancellation(cancelledResult())).toBe(true);
    expect(isCancellation(new AgentCancelledError())).toBe(true);
  });

  it("does not read a failure, or an error merely worded like a cancel, as one", () => {
    expect(isCancellation({ stdout: "", stderr: "", code: 1 })).toBe(false);
    expect(isCancellation(new Error("Cancelled"))).toBe(false);
    expect(isCancellation(null)).toBe(false);
  });

  it("reads anything as cancelled once the run's signal has aborted", () => {
    const controller = new AbortController();
    controller.abort();
    expect(isCancellation({ code: 1 }, controller.signal)).toBe(true);
  });
});

describe("terminalReasonOfExit", () => {
  it("maps the exit codes every transport converges on", () => {
    expect(terminalReasonOfExit(0)).toBe("completed");
    expect(terminalReasonOfExit(cancelledResult().code)).toBe("cancelled");
    expect(terminalReasonOfExit(1)).toBe("error");
    expect(terminalReasonOfExit(null)).toBe("error");
  });
});
