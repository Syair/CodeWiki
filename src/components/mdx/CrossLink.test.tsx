import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { CrossLink, CrossLinkProvider } from "./CrossLink";

/**
 * A cross-link sits inside prose, which is exactly where a reader expects to be
 * able to Cmd-click, middle-click, or copy the address. It used to be a
 * `<button>` calling `router.push` (AUD-011): visually identical, and capable of
 * none of that.
 */
describe("CrossLink", () => {
  it("renders an anchor pointing at the resolved page", () => {
    render(
      <CrossLinkProvider value={{ resolveHref: () => "/wiki/auth-flow-abc123" }}>
        <CrossLink id="p-auth" page="Auth flow" />
      </CrossLinkProvider>,
    );

    const link = screen.getByRole("link", { name: "Auth flow" });
    expect(link).toHaveAttribute("href", "/wiki/auth-flow-abc123");
  });

  it("resolves through the reader, id and title both", () => {
    // Id-first with a title fallback is the CrossLink rule, and it lives in the
    // reader because that is what holds the page list. This only checks that both
    // halves of the authored tag get there.
    const seen: { id?: string; page: string }[] = [];
    render(
      <CrossLinkProvider
        value={{
          resolveHref: (target) => {
            seen.push(target);
            return "/wiki/x";
          },
        }}
      >
        <CrossLink id="p-auth" page="Auth flow" />
      </CrossLinkProvider>,
    );

    expect(seen).toEqual([{ id: "p-auth", page: "Auth flow" }]);
  });

  it("is not a link when the target cannot be resolved", () => {
    // An unbound cross-link, or one whose target was deleted. Rendering an <a>
    // with nowhere to go is worse than rendering text: it invites the click.
    render(
      <CrossLinkProvider value={{ resolveHref: () => null }}>
        <CrossLink page="Deleted page" />
      </CrossLinkProvider>,
    );

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Deleted page")).toBeInTheDocument();
  });

  it("is not a link outside a reader either", () => {
    // Some surfaces render page MDX without providing the context.
    render(<CrossLink page="Auth flow" />);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Auth flow")).toBeInTheDocument();
  });
});
