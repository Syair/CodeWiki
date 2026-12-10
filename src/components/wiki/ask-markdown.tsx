"use client";

/**
 * Markdown-lite for **Ask** answers. Agents write plain markdown;
 * rendering it raw would put literal `**` and backticks in front of the reader.
 *
 * Deliberately not the MDX pipeline: answers are transient agent text, not
 * authored Pages — no components, no HTML, no links (Page links arrive
 * separately as validated chips, and a markdown link in an answer would be
 * exactly the unvalidated navigation Ask exists to prevent). The
 * vocabulary is the handful of forms models actually emit in chat: bold,
 * italic, inline code, bullet/numbered lists, and `###` headings. Everything
 * is built as React nodes — no dangerouslySetInnerHTML anywhere.
 */

import { Fragment, type ReactNode } from "react";

/**
 * `code` first (its content is opaque — no styling inside), then bold, then
 * italic. Emphasis markers must hug non-space content (`**x**`, `*x*`) so a
 * lone `*` in prose never pairs with a later marker and swallow text between.
 */
const INLINE_TOKEN =
  /(`[^`\n]+`|\*\*(?=\S)[^*\n]+?(?<=\S)\*\*|\*(?=\S)[^*\n]+?(?<=\S)\*)/g;

export function renderAskInline(text: string): ReactNode[] {
  const parts = text.split(INLINE_TOKEN);
  return parts.map((part, i) => {
    if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={i}
          // A path or symbol is often one unbroken token: it breaks rather than widen the thread.
          className="rounded bg-muted px-1 py-px font-mono text-[0.85em] [overflow-wrap:anywhere]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.length >= 4 && part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={i} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.length >= 2 && part.startsWith("*") && part.endsWith("*")) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] };

const LIST_ITEM = /^\s*(?:[-*]|\d+[.)])\s+/;
const ORDERED_ITEM = /^\s*\d+[.)]\s+/;
const HEADING = /^#{1,4}\s+/;

/**
 * Group lines into blocks. Chat answers interleave lists into paragraphs
 * without blank lines, so list items are recognized per line rather than per
 * blank-separated chunk.
 */
function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
      paragraph = [];
    }
  };

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    if (HEADING.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: "heading", text: trimmed.replace(HEADING, "") });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flushParagraph();
      const ordered = ORDERED_ITEM.test(line);
      const item = line.replace(LIST_ITEM, "").trim();
      const last = blocks.at(-1);
      if (last?.kind === "list" && last.ordered === ordered) {
        last.items.push(item);
      } else {
        blocks.push({ kind: "list", ordered, items: [item] });
      }
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return blocks;
}

export function AskMarkdown({ text }: { text: string }) {
  return (
    // Answers quote paths and URLs that are one long token: every block breaks
    // anywhere rather than scroll a narrow thread sideways.
    <div className="min-w-0 [overflow-wrap:anywhere]">
      {parseBlocks(text).map((block, i) => {
        if (block.kind === "heading") {
          return (
            <p key={i} className="mb-1.5 mt-2.5 text-sm font-semibold first:mt-0">
              {renderAskInline(block.text)}
            </p>
          );
        }
        if (block.kind === "list") {
          const List = block.ordered ? "ol" : "ul";
          return (
            <List
              key={i}
              className={`mb-2 space-y-1 pl-5 text-sm leading-relaxed last:mb-0 ${
                block.ordered ? "list-decimal" : "list-disc"
              }`}
            >
              {block.items.map((item, j) => (
                <li key={j}>{renderAskInline(item)}</li>
              ))}
            </List>
          );
        }
        return (
          <p key={i} className="mb-2 text-sm leading-relaxed last:mb-0">
            {renderAskInline(block.text)}
          </p>
        );
      })}
    </div>
  );
}
