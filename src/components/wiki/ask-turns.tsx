"use client";

/**
 * The **Ask** turn renderers, shared by the overlay and the `/wiki/ask` full
 * page so both surfaces draw one conversation identically.
 *
 * Page chips are always visible — landing on Pages is the answer's payoff.
 * Quotes collapse behind a one-line sources row that still carries the trust
 * signal ("N verbatim · M unverified") at a glance; the full page defaults
 * them open because it has the room, the overlay defaults them closed.
 */

import { useState } from "react";
import {
  BadgeCheck,
  Check,
  ChevronRight,
  Copy,
  Loader2,
} from "lucide-react";
import { AskMarkdown, renderAskInline } from "./ask-markdown";
import type { AskResponse } from "@/lib/wiki/ask/ask";
import type { AskExchange } from "./ask-store";
import { Link } from "@/components/wiki/project-link";

export function AskExchangeView({
  exchange,
  quotesDefaultOpen = false,
}: {
  exchange: AskExchange;
  /** The full page opens sources by default; the overlay keeps them closed. */
  quotesDefaultOpen?: boolean;
}) {
  const { question, answer, error } = exchange;
  return (
    <div className="space-y-2">
      <p className="ml-6 rounded-lg rounded-br-sm bg-muted px-3 py-1.5 text-sm">
        {question}
      </p>

      {error !== null ? (
        <p className="mr-6 rounded-lg border border-red-500/40 bg-red-500/5 px-3 py-1.5 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      ) : answer === null ? (
        <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          Asking the wiki…
        </p>
      ) : (
        <AskAnswerView answer={answer} quotesDefaultOpen={quotesDefaultOpen} />
      )}
    </div>
  );
}

function AskAnswerView({
  answer,
  quotesDefaultOpen = false,
}: {
  answer: AskResponse;
  quotesDefaultOpen?: boolean;
}) {
  const [quotesOpen, setQuotesOpen] = useState(quotesDefaultOpen);
  const [copied, setCopied] = useState(false);
  const verified = answer.quotes.filter((quote) => quote.verified).length;
  const unverified = answer.quotes.length - verified;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(answer.answer);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denial is a no-op; the button simply doesn't confirm.
    }
  };

  return (
    <div className="group mr-6 space-y-2">
      <div className="relative">
        <AskMarkdown text={answer.answer} />
        <button
          onClick={copy}
          aria-label="Copy answer"
          className="absolute -top-1 right-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-muted"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>

      {answer.pages.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {answer.pages.map((page) => (
            <li key={page.id}>
              {/* Navigating leaves the conversation mounted — the store is a
                  module singleton, so even the full page survives the trip. */}
              <Link
                href={page.url}
                className="inline-block max-w-[15rem] truncate rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
              >
                {page.title}
              </Link>
            </li>
          ))}
        </ul>
      )}

      {answer.quotes.length > 0 && (
        <div className="border-t border-border pt-1.5">
          <button
            onClick={() => setQuotesOpen((open) => !open)}
            aria-expanded={quotesOpen}
            className="flex w-full items-center gap-1.5 rounded py-0.5 text-left text-[11px] text-muted-foreground hover:text-foreground"
          >
            <ChevronRight
              className={`size-3 shrink-0 transition-transform motion-reduce:transition-none ${quotesOpen ? "rotate-90" : ""}`}
            />
            <span>
              Sources
              {verified > 0 && (
                <>
                  {" · "}
                  <span className="text-emerald-700 dark:text-emerald-500">
                    {verified} verbatim
                  </span>
                </>
              )}
              {unverified > 0 && ` · ${unverified} unverified`}
            </span>
          </button>

          {quotesOpen && (
            <div className="mt-1.5 space-y-2 animate-in fade-in-0 slide-in-from-top-1 duration-150 ease-out">
              {answer.quotes.map((quote, i) => (
                <blockquote
                  key={i}
                  className={`border-l-2 pl-2.5 text-xs leading-relaxed ${
                    quote.verified ? "border-emerald-600/50" : "border-amber-600/50"
                  }`}
                >
                  {/* Quote text carries the verification tint — a verified
                      quote reads as the Page's own voice, an unverified one
                      as a claim to double-check. Inline markdown renders here
                      too: Page prose is full of `code` and **bold**. */}
                  <p
                    className={
                      quote.verified
                        ? "text-emerald-900/90 dark:text-emerald-200/80"
                        : "text-amber-900/90 dark:text-amber-200/80"
                    }
                  >
                    &ldquo;{renderAskInline(quote.quote)}&rdquo;
                  </p>
                  <footer className="mt-1 flex items-center gap-1.5 text-[11px]">
                    <span className="min-w-0 truncate">{quote.page.title}</span>
                    {/* Verification is the route's verdict, not the Agent's
                        claim: an unverified quote is a paraphrase we could not
                        find in the Page. */}
                    {quote.verified ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-emerald-700 dark:text-emerald-500">
                        <BadgeCheck className="size-3" />
                        verbatim
                      </span>
                    ) : (
                      <span className="shrink-0 text-muted-foreground/70">
                        unverified
                      </span>
                    )}
                  </footer>
                </blockquote>
              ))}
            </div>
          )}
        </div>
      )}

      {answer.degraded && (
        <p className="text-[11px] text-muted-foreground">
          Answered without live retrieval (this Agent has no tool channel)
        </p>
      )}
    </div>
  );
}
