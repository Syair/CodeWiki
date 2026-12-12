"use client";

/**
 * The **Ask** turn renderers, shared by the overlays and the full pages of
 * both scopes so every surface draws a conversation identically.
 *
 * Page chips are always visible — landing on Pages is the answer's payoff.
 * Quotes collapse behind a one-line sources row that still carries the trust
 * signal ("N verbatim · M unverified") at a glance; the full page defaults
 * them open because it has the room, the overlay defaults them closed.
 */

import { useState, type ReactNode } from "react";
import {
  BadgeCheck,
  Check,
  ChevronRight,
  Copy,
  Loader2,
} from "lucide-react";
import { AskMarkdown, renderAskInline } from "./ask-markdown";
import { OPEN_SEARCH_EVENT } from "./command-palette";
import type { ProjectAskExchange } from "./ask-store";
import { Link } from "@/components/wiki/project-link";

/** A label may be one unbroken token (a member name, a Page title): it breaks rather than widen a phone screen. */
const WRAP = "[overflow-wrap:anywhere]";

/**
 * A Page an answer landed on, as a chip. `project` names the member it came
 * from in a Workspace answer, so two Pages of one title stay apart.
 * `href: null` is a Page that cannot be opened from here, said in `note`.
 */
export type AskAnswerPage = {
  key: string;
  title: string;
  project?: string;
  href: string | null;
  /** `document` loads the URL in full: another project's reader holds its own header and sidebar state. */
  navigation: "client" | "document";
  note?: string;
};

export type AskAnswerQuote = {
  quote: string;
  verified: boolean;
  pageTitle: string;
  project?: string;
};

/** The question, then the pending line, the error, or whatever the answer renders as. */
export function AskExchangeFrame({
  question,
  error,
  pending,
  questionNote,
  children,
}: {
  question: string;
  error: string | null;
  pending: boolean;
  /** Said under the question: what it was asked with. */
  questionNote?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <p className={`ml-6 rounded-lg rounded-br-sm bg-muted px-3 py-1.5 text-sm ${WRAP}`}>{question}</p>
      {questionNote}

      {error !== null ? (
        <p className="mr-6 rounded-lg border border-red-500/40 bg-red-500/5 px-3 py-1.5 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      ) : pending ? (
        <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          Asking the wiki…
        </p>
      ) : (
        children
      )}
    </div>
  );
}

export function AskExchangeView({
  exchange,
  quotesDefaultOpen = false,
}: {
  exchange: ProjectAskExchange;
  /** The full page opens sources by default; the overlay keeps them closed. */
  quotesDefaultOpen?: boolean;
}) {
  const { question, answer, error } = exchange;
  return (
    <AskExchangeFrame question={question} error={error} pending={answer === null}>
      {answer?.status === "insufficient-evidence" && (
        <div role="status" className="space-y-1 rounded-lg border border-border px-3 py-2 text-sm">
          <p className="font-medium">{answer.reason === "abstained" ? "Question unanswered" : "Insufficient evidence"}</p>
          <p>{answer.answer}</p>
          {answer.pages.map(page => (
            <Link key={page.id} href={page.url} className="mr-2 underline">{page.title}</Link>
          ))}
          <button type="button" className="text-xs underline" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))}>
            Search the wiki
          </button>
        </div>
      )}
      {answer?.status === "answered" && answer.gaps && (
        <p role="status" className="rounded-md border border-amber-500/50 px-2 py-1 text-xs">
          Partial evidence. {answer.gaps.missing > 0 && `Missing Pages (${answer.gaps.missing}). `}
          {answer.gaps.unverified > 0 && `Unverified quotes (${answer.gaps.unverified}). `}
          {answer.gaps.outdated > 0 && `Pages with stale or unchecked code (${answer.gaps.outdated}). `}
          This answer stays out of follow-up requests.
        </p>
      )}
      {answer?.status === "answered" && (
        <AskAnswerBody
          text={answer.answer}
          // Navigating leaves the conversation mounted — the store is a
          // module singleton, so even the full page survives the trip.
          pages={answer.pages.map((page) => ({
            key: page.id,
            title: page.freshness ? `${page.title} · ${page.freshness}` : page.title,
            href: page.url,
            navigation: "client",
          }))}
          quotes={answer.quotes.map((quote) => ({
            quote: quote.quote,
            verified: quote.verified,
            pageTitle: quote.page.title,
          }))}
          quotesDefaultOpen={quotesDefaultOpen}
        >
          {answer.degraded && (
            <p className="text-[11px] text-muted-foreground">
              Answered without live retrieval (this Agent has no tool channel)
            </p>
          )}
        </AskAnswerBody>
      )}
    </AskExchangeFrame>
  );
}

const CHIP =
  "inline-block max-w-full rounded-full border px-2 py-0.5 text-[11px] font-medium";

function PageChip({ page }: { page: AskAnswerPage }) {
  const label = (
    <>
      {page.title}
      {page.project && (
        <>
          {" "}
          <span className="font-normal">· {page.project}</span>
        </>
      )}
    </>
  );
  if (page.href === null) {
    return (
      <span className={`${CHIP} ${WRAP} border-border text-muted-foreground`} title={page.note}>
        {label}
      </span>
    );
  }
  const className = `${CHIP} ${WRAP} border-primary/30 bg-primary/10 text-primary hover:bg-primary/20`;
  return page.navigation === "document" ? (
    <a href={page.href} className={className}>
      {label}
    </a>
  ) : (
    <Link href={page.href} className={className}>
      {label}
    </Link>
  );
}

/** One answer: its prose, the Pages it landed on, its quotes, and whatever the scope adds below. */
export function AskAnswerBody({
  text,
  pages,
  quotes,
  quotesDefaultOpen = false,
  children,
}: {
  text: string;
  pages: readonly AskAnswerPage[];
  quotes: readonly AskAnswerQuote[];
  quotesDefaultOpen?: boolean;
  children?: ReactNode;
}) {
  const [quotesOpen, setQuotesOpen] = useState(quotesDefaultOpen);
  const [copied, setCopied] = useState(false);
  const verified = quotes.filter((quote) => quote.verified).length;
  const unverified = quotes.length - verified;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denial is a no-op; the button simply doesn't confirm.
    }
  };

  return (
    <div className="group mr-6 min-w-0 space-y-2">
      <div className="relative">
        <AskMarkdown text={text} />
        <button
          onClick={copy}
          aria-label="Copy answer"
          className="absolute -top-1 right-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-muted"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>

      {pages.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {pages.map((page) => (
            <li key={page.key} className="max-w-full">
              <PageChip page={page} />
            </li>
          ))}
        </ul>
      )}

      {quotes.length > 0 && (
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
            <div className="mt-1.5 space-y-2 animate-in slide-in-from-top-1 duration-150 ease-out motion-reduce:animate-none">
              {quotes.map((quote, i) => (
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
                    className={`${WRAP} ${
                      quote.verified
                        ? "text-emerald-900/90 dark:text-emerald-200/80"
                        : "text-amber-900/90 dark:text-amber-200/80"
                    }`}
                  >
                    &ldquo;{renderAskInline(quote.quote)}&rdquo;
                  </p>
                  <footer className="mt-1 flex items-center gap-1.5 text-[11px]">
                    <span className={`min-w-0 ${WRAP}`}>
                      {quote.pageTitle}
                      {quote.project && (
                        <>
                          {" "}
                          <span className="text-muted-foreground">· {quote.project}</span>
                        </>
                      )}
                    </span>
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

      {children}
    </div>
  );
}
