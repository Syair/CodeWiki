import { describe, expect, it } from "vitest";
import { vscodeFileUri } from "./editor-uri";

describe("vscodeFileUri", () => {
  it("builds an absolute Windows editor URI with an optional line", () => {
    expect(
      vscodeFileUri(
        "C:\\Users\\Yang\\Code Wiki\\src\\file #1.ts",
        42,
      ),
    ).toBe(
      "vscode://file/C:/Users/Yang/Code%20Wiki/src/file%20%231.ts:42",
    );
  });

  it("preserves the leading slash of an absolute POSIX path", () => {
    expect(vscodeFileUri("/home/yang/Code Wiki/src/index.ts")).toBe(
      "vscode://file//home/yang/Code%20Wiki/src/index.ts",
    );
  });
});
