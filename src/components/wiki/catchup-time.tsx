"use client";

import { useEffect, useState } from "react";

/**
 * Coarse "3 days ago"-style relative time; good enough for a caught-up stamp.
 * `now` is a parameter, not a `Date.now()` call: this view is server-rendered,
 * and a clock read during SSR disagrees with the one at hydration whenever the
 * few hundred milliseconds between them straddle a minute/hour/day boundary.
 */
export function relativeTime(iso: string, now: number): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "recently";
  const secs = Math.max(0, (now - then) / 1000);
  const units: [number, string][] = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    const n = Math.floor(secs / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
}

/**
 * The clock-free rendering of a stamp: the calendar date straight out of the
 * ISO string, so it is byte-identical on the server and at hydration. No
 * `toLocaleDateString` — that reads the runtime's locale and timezone, which is
 * the same mismatch by another route.
 */
export function absoluteTime(iso: string): string {
  const day = iso.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "recently";
}

/**
 * `Date.now()`, but only after mount — `null` through SSR *and* the hydration
 * render, so both sides agree and React never discards the server HTML.
 */
function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the clock is client-only
    setNow(Date.now());
  }, []);
  return now;
}

/**
 * A timestamp that renders as the absolute date on the server and upgrades to
 * the relative phrasing once mounted.
 */
export function TimeAgo({ iso }: { iso: string }) {
  const now = useNow();
  return (
    <time dateTime={iso}>
      {now === null ? absoluteTime(iso) : relativeTime(iso, now)}
    </time>
  );
}

