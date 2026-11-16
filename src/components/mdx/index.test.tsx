import { describe, expect, it } from "vitest";
import { READABLE_COMPONENT_NAMES } from "@/lib/wiki/page/component-vocabulary";
import { MDX_COMPONENTS } from "./index";

describe("MDX_COMPONENTS", () => {
  it("renders every name a Page may hold", () => {
    // Validation accepts exactly the vocabulary; a name it accepts with no
    // component here would pass the gate and then fail to render.
    expect(Object.keys(MDX_COMPONENTS)).toEqual(expect.arrayContaining([...READABLE_COMPONENT_NAMES]));
  });
});
