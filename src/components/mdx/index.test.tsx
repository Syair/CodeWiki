import { describe, expect, it } from "vitest";
import { ALLOWED_COMPONENT_NAMES } from "@/lib/wiki/page/component-vocabulary";
import { MDX_COMPONENTS } from "./index";

describe("MDX_COMPONENTS", () => {
  it("renders every name the authoring vocabulary allows (ADR-0004)", () => {
    // Validation accepts exactly the vocabulary; a name it accepts with no
    // component here would pass the gate and then fail to render.
    expect(Object.keys(MDX_COMPONENTS)).toEqual(expect.arrayContaining([...ALLOWED_COMPONENT_NAMES]));
  });
});
