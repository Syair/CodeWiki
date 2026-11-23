import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORT,
  FALLBACK_PORT,
  chooseDevPort,
  hasExplicitPort,
} from "./dev-port.mjs";

describe("hasExplicitPort", () => {
  it.each([["-p", "5000"], ["--port", "3210"], ["--port=3210"], ["-p5000"]])(
    "sees %s as explicit",
    (...args) => {
      expect(hasExplicitPort(args, {})).toBe(true);
    },
  );

  it("sees a PORT env as explicit", () => {
    expect(hasExplicitPort([], { PORT: "5000" })).toBe(true);
  });

  it("ignores unrelated flags", () => {
    expect(hasExplicitPort(["--turbopack", "--hostname", "0.0.0.0"], {})).toBe(false);
  });
});

describe("chooseDevPort", () => {
  it("keeps 3000 when it can be bound", async () => {
    expect(await chooseDevPort([], {}, async () => true)).toBe(DEFAULT_PORT);
  });

  it("falls back to 4000 when 3000 cannot be bound", async () => {
    expect(await chooseDevPort([], {}, async () => false)).toBe(FALLBACK_PORT);
  });

  it("never probes when the port is explicit", async () => {
    const probe = async () => {
      throw new Error("probed");
    };
    expect(await chooseDevPort(["--port", "3210"], {}, probe)).toBeNull();
  });
});
