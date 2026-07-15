import { describe, expect, it } from "vitest";
import { fitDiagramToViewport } from "./Mermaid";

describe("fitDiagramToViewport", () => {
  it("fits a wide diagram to the available width and its content height", () => {
    expect(
      fitDiagramToViewport(
        { width: 2400, height: 800 },
        { width: 720, maxHeight: 640 },
      ),
    ).toEqual({
      scale: 0.3,
      x: 0,
      y: 0,
      height: 240,
    });
  });

  it("keeps a small diagram at actual size without a tall empty canvas", () => {
    expect(
      fitDiagramToViewport(
        { width: 400, height: 100 },
        { width: 720, maxHeight: 640 },
      ),
    ).toEqual({
      scale: 1,
      x: 160,
      y: 30,
      height: 160,
    });
  });

  it("caps a tall diagram to the maximum viewport height", () => {
    expect(
      fitDiagramToViewport(
        { width: 400, height: 1600 },
        { width: 720, maxHeight: 640 },
      ),
    ).toEqual({
      scale: 0.4,
      x: 280,
      y: 0,
      height: 640,
    });
  });
});
