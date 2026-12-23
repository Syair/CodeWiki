import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InlineCode } from "./inline-code";

describe("InlineCode", () => {
  it("sets each backticked name as code and drops its backticks", () => {
    const { container } = render(<InlineCode text="the `codewiki` commands and `x-y`" />);
    expect(container.textContent).toBe("the codewiki commands and x-y");
    expect([...container.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["codewiki", "x-y"]);
  });

  it("leaves text with no complete pair as it is", () => {
    const { container } = render(<InlineCode text="a lone ` stays" />);
    expect(container.innerHTML).toBe("a lone ` stays");
  });
});
