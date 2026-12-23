"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useSearchParams } from "next/navigation";
import type { MapVerdicts } from "@/lib/drift/map-verdict-model";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { NO_DOMAIN, type DomainKey } from "@/lib/wiki/feature-map/layers";
import { domainPath, findFeature } from "@/lib/wiki/feature-map/outline";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import {
  featureMapWikiUrl,
  featureWikiUrl,
  parseFeatureSegment,
  readFeatureMapPlace,
  scopedWikiUrl,
  splitProjectPath,
  type FeatureMapPlace,
} from "@/lib/wiki/placement/reader-url";
import type { FeatureMapFlows } from "@/lib/wiki/reader/feature-map-flow";
import { buildFeatureView, linkStatesOf, type ResolvedLinks } from "@/lib/wiki/reader/feature-view-model";
import { useProjectScope, useRouter } from "@/components/wiki/project-link";
import { FeatureMapView } from "./feature-map-view";
import { MapGoContext, type MapGo } from "./map-go";
import { MapFeaturesContext } from "./map-features";
import { MapVerdictsContext } from "./map-verdicts";
import { rememberReturnFocus } from "./relation-preview";

/** Where the reader stands on the map: the level the URL names, and the Feature it selects. */
export type MapStop = { place: Required<FeatureMapPlace>; featureId: FeatureId | null };

const MAP_PATH = featureMapWikiUrl();

/**
 * The stop a project-relative path and query name on `map`, or null for any
 * URL the server must answer: one off the map, a Feature the map does not
 * hold, or a Feature URL whose slug no longer says its name (the server
 * corrects it with a redirect).
 */
export function stopAt(map: FeatureMap, wikiPath: string, search: URLSearchParams): MapStop | null {
  const place = readFeatureMapPlace(search);
  if (wikiPath === MAP_PATH) return { place, featureId: null };
  if (!wikiPath.startsWith(`${MAP_PATH}/`)) return null;
  let segment: string;
  try {
    segment = decodeURIComponent(wikiPath.slice(MAP_PATH.length + 1));
  } catch {
    return null;
  }
  const featureId = parseFeatureSegment(segment);
  const feature = featureId ? findFeature(map, featureId) : null;
  if (!feature || featureWikiUrl(feature) !== `${MAP_PATH}/${encodeURIComponent(segment)}`) return null;
  return { place, featureId: feature.featureId };
}

/** The Feature domain a stop opens, as feature-map-view.tsx opens it; null for the first level and the list. */
function openDomainOf(map: FeatureMap, stop: MapStop): DomainKey | null {
  if (stop.place.overview) return null;
  const feature = stop.featureId ? findFeature(map, stop.featureId) : null;
  if (feature) return domainPath(map, feature).at(-1)?.domainId ?? NO_DOMAIN;
  return stop.place.list ? null : stop.place.domain;
}

/** The document title the server gives a stop (the routes' metadata). */
function titleOf(map: FeatureMap, stop: MapStop): string {
  const feature = stop.featureId ? findFeature(map, stop.featureId) : null;
  return feature ? `${feature.name} · Feature map` : "Feature map";
}

const sameStop = (a: MapStop, b: MapStop) =>
  a.featureId === b.featureId &&
  a.place.domain === b.place.domain &&
  a.place.list === b.place.list &&
  a.place.overview === b.place.overview &&
  a.place.open.join() === b.place.open.join();

/**
 * The Feature map as the reader moves through it. The server renders the
 * stop its URL names and hands over the map with every Page and State chart
 * it links already resolved, so going down or up a level needs nothing more
 * from the server: a click on a card, a crumb or a tie opens its stop here,
 * at once, and the URL follows with `history.pushState`. The cards keep their
 * real hrefs, so a new tab, a reload or a shared URL lands on the same stop
 * from the server.
 *
 * A pointer opens the flow and detail in a single View Transition. Keyboard,
 * history and reduced-motion navigation move directly to the same stop.
 */
export function FeatureMapNavigator({
  map,
  links,
  flows,
  verdicts,
  initial,
  failedBindings,
  notice,
  arrivalNotice,
  generate,
}: {
  map: FeatureMap;
  /** Every Page and State chart the map links, as the wiki held them for this request. */
  links: ResolvedLinks;
  /** Every level of the flow diagram, laid out by the server for this request. */
  flows: FeatureMapFlows;
  /** Every Feature's own evidence, as it read against the checkout for this request. */
  verdicts: MapVerdicts;
  /** The stop the server rendered, from the URL it was asked for. */
  initial: MapStop;
  /** Every refused binding; the selected Feature shows its own. */
  failedBindings: readonly FailedBinding[];
  /** Shown above the map at every stop: a shadowed Page. */
  notice?: React.ReactNode;
  /** Shown above the map until the reader moves: a Feature the URL named and the map does not hold. */
  arrivalNotice?: React.ReactNode;
  generate?: React.ReactNode;
}) {
  const { projectId, wikiPath } = useProjectScope();
  const router = useRouter();
  /** The stop the tab's URL names, or null for a URL the server must answer. */
  const locate = useCallback((): MapStop | null => {
    const { projectId: there, wikiPath } = splitProjectPath(window.location.pathname);
    return there === projectId ? stopAt(map, wikiPath, new URLSearchParams(window.location.search)) : null;
  }, [map, projectId]);

  // Read from the URL when the view mounts: Back from another page restores
  // the router's cached render of the first stop this view was served, which
  // may not be the stop the reader moved to and the URL now names. While
  // hydrating, the URL is the one the server rendered, so both agree.
  const [{ stop, moved, list }, setShown] = useState<{ stop: MapStop; moved: boolean; list: MapStop["place"] | null }>(() => {
    const here = typeof window === "undefined" ? null : locate();
    return here && !sameStop(here, initial)
      ? { stop: here, moved: true, list: null }
      : { stop: initial, moved: false, list: null };
  });
  // A Feature's URL says nothing of how the reader got to it, so the list one
  // was opened from is remembered here: closing the Feature goes back to it.
  const setStop = useCallback(
    (next: MapStop, byReader = true) =>
      setShown((last) => ({
        stop: next,
        moved: byReader,
        list: !next.featureId || next.place.overview ? null : last.stop.featureId ? last.list : last.stop.place.list ? last.stop.place : null,
      })),
    [],
  );
  const linkStates = useMemo(() => linkStatesOf(links), [links]);
  const featureChoices = useMemo(
    () => map.features.map(({ featureId, name }) => ({ featureId, name })),
    [map],
  );
  const selected = useMemo(() => {
    const feature = stop.featureId ? findFeature(map, stop.featureId) : null;
    return feature ? buildFeatureView(map, feature, links) : null;
  }, [map, links, stop.featureId]);
  const ownBindings = useMemo(
    () => (selected ? failedBindings.filter((entry) => entry.featureId === selected.feature.featureId) : []),
    [failedBindings, selected],
  );

  // Each new render from the server (a refresh, or a router navigation to a
  // map URL, such as the header's) names the stop of the URL it was asked
  // for, and it wins over the one a reader moved to. A payload is a new
  // object; a re-render of the same one, as pushState causes, is not.
  const [served, setServed] = useState(initial);
  if (served !== initial) {
    setServed(initial);
    setStop(initial, false);
  }

  // The app router keeps the URL it rendered until its own effects have run
  // after hydration, and puts that URL back over one pushed before them. A
  // click that early is left to the link, which asks the server.
  const ready = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      ready.current = true;
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const shown = useRef(stop);
  useEffect(() => {
    shown.current = stop;
  }, [stop]);
  /** The stop of the last move this view made, which its pushed URL names until the reader leaves it. */
  const wanted = useRef<MapStop | null>(null);

  // A router navigation to a map URL may not bring a new render from the
  // server: the header's link to the first level is answered from the
  // router's cache of the first load. The URL it leaves is then the only
  // word, so a URL that names another stop than the one shown and than the
  // one this view just moved to is followed, without motion.
  const routerQuery = useSearchParams()?.toString() ?? "";
  useEffect(() => {
    const here = locate();
    if (!here || sameStop(here, wanted.current ?? shown.current)) return;
    wanted.current = null;
    setStop(here);
  }, [wikiPath, routerQuery, locate, setStop]);

  // Capture the final scroll positions with the new view. The browser can
  // skip the animation and still run its callback after a newer navigation.
  const moving = useRef<ViewTransition | null>(null);
  const show = useCallback((next: MapStop, pointer = false) => {
    wanted.current = next;
    moving.current?.skipTransition();
    const update = () => {
      if (wanted.current === next) flushSync(() => setStop(next));
    };
    if (
      !pointer ||
      (shown.current.featureId && next.featureId) ||
      typeof document.startViewTransition !== "function" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      update();
      return;
    }
    // A key can beat the browser's snapshot. Commit the clicked stop in
    // capture so Escape sees its parent, not the previous stop's parent.
    let pending = true;
    const commit = () => {
      window.removeEventListener("keydown", beforeKey, true);
      if (!pending) return;
      pending = false;
      update();
    };
    const beforeKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || wanted.current !== next) return;
      moving.current?.skipTransition();
      commit();
    };
    window.addEventListener("keydown", beforeKey, true);
    const transition = document.startViewTransition(commit);
    moving.current = transition;
    // Skipping an in-flight snapshot rejects ready even though the stop was committed.
    void transition.ready.catch(() => {});
    void transition.finished.then(() => {
      if (moving.current === transition) moving.current = null;
    });
  }, [setStop]);

  const go = useCallback<MapGo>(
    (wikiUrl) => {
      if (!ready.current) return false;
      const url = new URL(wikiUrl, window.location.origin);
      const next = stopAt(map, url.pathname, url.searchParams);
      if (!next) return false;
      window.history.pushState(null, "", scopedWikiUrl(projectId, `${url.pathname}${url.search}`));
      show(next);
      return true;
    },
    [map, projectId, show],
  );

  // Back and forward land on a stop this view opened, or on the one the server
  // rendered. A URL only the server can answer (a Feature the map no longer
  // holds) is asked of it again: the router restores history entries without
  // asking.
  useEffect(() => {
    const onPop = () => {
      const next = locate();
      if (next) {
        const previous = shown.current;
        const domain = openDomainOf(map, previous);
        const returning = !next.featureId &&
          (next.place.list ||
            (next.place.overview ? previous.place.overview : domain !== null && domain === next.place.domain));
        rememberReturnFocus(returning ? previous.featureId : null);
        show(next);
      } else if (splitProjectPath(window.location.pathname).wikiPath.startsWith(MAP_PATH)) router.refresh();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [locate, show, router, map]);

  // The routes' metadata names the stop the server rendered; a stop opened here names itself the same way.
  const title = titleOf(map, stop);
  useEffect(() => {
    if (document.title !== title) document.title = title;
  }, [title]);

  const onClickCapture = (event: React.MouseEvent) => {
    if (!ready.current || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return;
    if (anchor.target && anchor.target !== "_self") return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin) return;
    const { projectId: there, wikiPath } = splitProjectPath(url.pathname);
    if (there !== projectId) return;
    const next = stopAt(map, wikiPath, url.searchParams);
    if (!next) return;
    // Prevented here, so the link's own router navigation stands down (next/link checks it).
    event.preventDefault();
    // Recorded before the move: with no transition to wait for, the move renders before relation-preview.tsx hears the click.
    rememberReturnFocus(anchor.closest<HTMLElement>("[data-return-focus]")?.dataset.returnFocus ?? null);
    window.history.pushState(null, "", `${url.pathname}${url.search}`);
    show(next, event.detail > 0);
  };

  return (
    <MapGoContext.Provider value={go}>
      <MapVerdictsContext.Provider value={verdicts}>
        <MapFeaturesContext.Provider value={featureChoices}>
          <div className="contents" onClickCapture={onClickCapture}>
            <FeatureMapView
              map={map}
              place={stop.place}
              selected={selected}
              openedFrom={list}
              flows={flows}
              linkStates={linkStates}
              failedBindings={ownBindings}
              generate={generate}
              notice={
                <>
                  {!moved && arrivalNotice}
                  {notice}
                </>
              }
            />
          </div>
        </MapFeaturesContext.Provider>
      </MapVerdictsContext.Provider>
    </MapGoContext.Provider>
  );
}
