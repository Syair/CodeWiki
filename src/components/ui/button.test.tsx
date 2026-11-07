import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button, buttonVariants, actionButtonVariants } from "./button";

describe("button class choices", () => {
  it("uses defaults for omitted choices and suppresses explicitly null choices", () => {
    const defaults = buttonVariants();
    expect(buttonVariants({ variant: undefined, size: undefined })).toBe(defaults);
    expect(defaults).toContain("bg-primary text-primary-foreground");
    expect(defaults).toContain("h-8 gap-1.5 px-2.5");
    expect(buttonVariants({ variant: null })).not.toContain("bg-primary");
    expect(buttonVariants({ size: null })).not.toContain("h-8");
  });

  it.each([
    ["default", "bg-primary"], ["outline", "border-border"],
    ["secondary", "bg-secondary"], ["ghost", "dark:hover:bg-muted/50"],
    ["destructive", "bg-destructive/10"], ["link", "underline-offset-4"],
  ] as const)("selects %s styling independently of size", (variant, token) => {
    for (const size of ["default", "xs", "sm", "lg", "icon", "icon-xs", "icon-sm", "icon-lg"] as const) {
      expect(buttonVariants({ variant, size }).split(" ")).toContain(token);
    }
  });

  it.each([
    ["default", "h-8"], ["xs", "h-6"], ["sm", "h-7"], ["lg", "h-9"],
    ["icon", "size-8"], ["icon-xs", "size-6"], ["icon-sm", "size-7"], ["icon-lg", "size-9"],
  ] as const)("selects %s dimensions", (size, token) => {
    expect(buttonVariants({ size }).split(" ")).toContain(token);
  });

  it("appends class then className without merging helper output", () => {
    expect(buttonVariants({ class: "one", className: "two h-20" }))
      .toBe(`${buttonVariants()} one two h-20`);
    expect(actionButtonVariants({ class: "one", className: "two" }))
      .toBe(`${actionButtonVariants()} one two`);
  });

  it("preserves both action styles, omitted defaults, and null suppression", () => {
    expect(actionButtonVariants()).toContain("bg-primary text-primary-foreground hover:bg-primary/90");
    expect(actionButtonVariants({ variant: undefined })).toBe(actionButtonVariants());
    expect(actionButtonVariants({ variant: "secondary" })).toContain("border border-border hover:bg-muted");
    expect(actionButtonVariants({ variant: null })).not.toContain("bg-primary");
  });

  it("lets caller classes override dimensions on the rendered button and forwards clicks", () => {
    const onClick = vi.fn();
    render(<Button size="sm" className="h-20" onClick={onClick}>Save</Button>);
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toHaveClass("h-20");
    expect(button).not.toHaveClass("h-7");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("preserves static wrapper classes when Base UI's optional callback is supplied", () => {
    const className = vi.fn(() => "h-20");
    render(<Button className={className}>Save</Button>);
    expect(screen.getByRole("button", { name: "Save" })).toHaveClass("h-8");
    expect(className).not.toHaveBeenCalled();
  });
});
