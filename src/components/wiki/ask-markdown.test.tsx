import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AskMarkdown } from "./ask-markdown";

describe("AskMarkdown", () => {
  it("renders bold, italic, and inline code without their markers", () => {
    render(
      <AskMarkdown text="CodeWiki supports three **Agents**, each *detected* via `PATH`." />,
    );
    expect(screen.getByText("Agents").tagName).toBe("STRONG");
    expect(screen.getByText("detected").tagName).toBe("EM");
    expect(screen.getByText("PATH").tagName).toBe("CODE");
    // The markers themselves never reach the reader.
    expect(document.body.textContent).not.toContain("**");
    expect(document.body.textContent).not.toContain("`");
  });

  it("lets a long unbroken path break anywhere, in prose and in inline code (COD-305 review)", () => {
    const path = "src/" + "very-long-directory-name/".repeat(40) + "file.ts";
    render(<AskMarkdown text={`See ${path} and \`${path}\`.`} />);
    const code = screen.getByText(path, { selector: "code" });
    // jsdom lays nothing out: the wrapping is asserted as the classes that apply it.
    expect(code.className).toContain("[overflow-wrap:anywhere]");
    expect(code.closest("div")!.className).toContain("[overflow-wrap:anywhere]");
    expect(code.closest("div")!.className).toContain("min-w-0");
  });

  it("groups bullet and numbered lines into lists", () => {
    render(
      <AskMarkdown
        text={"Two options:\n- refresh the page\n- regenerate it\n\n1. check drift\n2. decide"}
      />,
    );
    const uls = document.querySelectorAll("ul");
    const ols = document.querySelectorAll("ol");
    expect(uls).toHaveLength(1);
    expect(uls[0].querySelectorAll("li")).toHaveLength(2);
    expect(ols).toHaveLength(1);
    expect(ols[0].querySelectorAll("li")).toHaveLength(2);
  });

  it("renders ### headings as emphasized lines", () => {
    render(<AskMarkdown text={"### The verdict\nRefresh first."} />);
    expect(screen.getByText("The verdict").className).toContain("font-semibold");
  });

  it("never injects HTML from the answer text", () => {
    render(<AskMarkdown text={'<img src=x onerror="x"> & <script>alert(1)</script>'} />);
    // Angle brackets survive as literal text, not elements.
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
    expect(document.body.textContent).toContain("<script>");
  });

  it("leaves unpaired markers as literal text", () => {
    render(<AskMarkdown text={"a * lone star and **unclosed bold"} />);
    expect(document.body.textContent).toContain("* lone star");
    expect(document.body.textContent).toContain("**unclosed bold");
  });
});
