import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Screenshot, ScreenshotAnnotation } from "./Screenshot";

/**
 * A screenshot embedded mid-page with no declared size occupies zero height
 * until it loads, then shoves everything below it down (AUD-015). On a long wiki
 * page that is the reader losing their place mid-sentence, and it is invisible on
 * a fast local connection — which is every developer running CodeWiki.
 */
describe("Screenshot layout reservation", () => {
  it("reserves the box from the declared pixel size", () => {
    render(
      <Screenshot src="/plan.png" alt="The Plan workspace" width={1200} height={750} />,
    );

    const img = screen.getByRole("img", { name: "The Plan workspace" });
    // Both attributes, or the browser derives no ratio and reserves nothing.
    expect(img).toHaveAttribute("width", "1200");
    expect(img).toHaveAttribute("height", "750");
  });

  it("falls back to a declared aspect ratio, without stretching the image", () => {
    render(
      <Screenshot src="/plan.png" alt="The Plan workspace" aspectRatio="16 / 10" />,
    );

    const img = screen.getByRole("img", { name: "The Plan workspace" });
    expect(img.style.aspectRatio).toBe("16 / 10");
    // Nothing corrects a declared ratio against the real image once it loads, so
    // without this a wrong ratio would distort a screenshot of a UI.
    expect(img).toHaveClass("object-contain");
  });

  it("prefers pixel dimensions over a ratio when both are given", () => {
    render(
      <Screenshot
        src="/plan.png"
        alt="The Plan workspace"
        width={1200}
        height={750}
        aspectRatio="4 / 3"
      />,
    );

    const img = screen.getByRole("img", { name: "The Plan workspace" });
    expect(img.style.aspectRatio).toBe("");
    expect(img).not.toHaveClass("object-contain");
  });

  it("only defers the load once the space is reserved", () => {
    // Lazy-loading an unsized image moves the reflow later rather than removing
    // it, which is strictly worse than loading eagerly.
    render(<Screenshot src="/plan.png" alt="Unsized" />);
    expect(screen.getByRole("img", { name: "Unsized" })).not.toHaveAttribute(
      "loading",
    );

    render(<Screenshot src="/p.png" alt="Sized" width={800} height={600} />);
    expect(screen.getByRole("img", { name: "Sized" })).toHaveAttribute(
      "loading",
      "lazy",
    );
  });

  it("still renders annotation markers over the image", () => {
    // The sizing work threads new props through the same element the overlay is
    // positioned against, so keep the overlay in the same test file.
    render(
      <Screenshot src="/plan.png" alt="The Plan workspace" width={1200} height={750}>
        <ScreenshotAnnotation x={50} y={30} marker="1" label="The scope banner" />
      </Screenshot>,
    );

    expect(
      screen.getByRole("button", { name: "The scope banner" }),
    ).toHaveTextContent("1");
  });
});
