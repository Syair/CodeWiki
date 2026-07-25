import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditTrigger } from "./edit-trigger";

/**
 * Review's title, purpose, and topic all enter edit mode through this. The
 * regression it guards is specific: they used to be `onClick` on an `<h1>`/`<p>`,
 * so the whole review step — renaming and re-scoping proposed pages — was
 * reachable by mouse and by nothing else.
 */
describe("EditTrigger", () => {
  it("enters edit mode from the keyboard", async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn();
    render(
      <EditTrigger action="Rename this page" onEdit={onEdit}>
        Auth flow
      </EditTrigger>,
    );

    // Tab has to reach it at all — a div with an onClick never does.
    await user.tab();
    expect(screen.getByRole("button", { name: "Auth flow" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(onEdit).toHaveBeenCalledOnce();

    await user.keyboard(" ");
    expect(onEdit).toHaveBeenCalledTimes(2);
  });

  it("still enters edit mode from a click", async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn();
    render(
      <EditTrigger action="Rename this page" onEdit={onEdit}>
        Auth flow
      </EditTrigger>,
    );

    await user.click(screen.getByRole("button", { name: "Auth flow" }));

    expect(onEdit).toHaveBeenCalledOnce();
  });

  it("announces the value, with the action as its description", () => {
    // An aria-label here would be the tempting fix and the wrong one: it would
    // replace the accessible name, so the field would announce "Rename this
    // page" and never say what it currently holds.
    render(
      <EditTrigger action="Rename this page" onEdit={() => {}}>
        Auth flow
      </EditTrigger>,
    );

    const trigger = screen.getByRole("button", { name: "Auth flow" });
    expect(trigger).toHaveAttribute("title", "Rename this page");
  });

  it("does not submit a surrounding form", () => {
    // Review's fields sit inside interactive panes; a default-type button would
    // submit whatever form it ended up in.
    render(
      <EditTrigger action="Rename this page" onEdit={() => {}}>
        Auth flow
      </EditTrigger>,
    );

    expect(screen.getByRole("button", { name: "Auth flow" })).toHaveAttribute(
      "type",
      "button",
    );
  });
});
