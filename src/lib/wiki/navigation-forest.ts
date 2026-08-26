/**
 * Cycle-safe traversal of the navigation forest (ADR-0013, COD-199).
 *
 * The forest is derived, never stored: every Page carries a `parent` pointer
 * and the shape falls out of them. That makes a malformed pointer — a
 * self-parent, a two-Page loop, a parent id no Page answers to — a *routine*
 * input rather than an exotic one: an agent write, a hand edit, or a
 * half-applied Consolidation can all produce one, and `validateForest` reports
 * the corruption long after some reader has had to walk it.
 *
 * Six surfaces used to walk those pointers with six hand-rolled loops, and they
 * did not agree: two carried a seen-set, one carried none at all (the Planning
 * Brief, which hung on a self-parent), and each drew its own conclusion about a
 * dangling parent. This Module is the single traversal policy they now share:
 *
 *   - **every walk is bounded** — it stops the first time an id repeats, so
 *     malformed data costs one pass over the chain, never a hang;
 *   - **only ids the node set answers to are yielded** — a dangling parent ends
 *     the chain rather than appearing in it;
 *   - **results are order-independent** — the same node set produces the same
 *     ancestry, roots, and children whatever order it arrives in.
 *
 * What deliberately stays with the callers: which nodes are eligible, how
 * siblings sort, what a Category *means*, and every Consolidation score. This
 * Module answers "where does this node sit", never "should it".
 *
 * Pure and dependency-free — the Sidebar imports it into the browser bundle.
 */

/** The only shape traversal needs: an identity and a parent pointer. */
export type ForestPointer = {
  id?: string | null;
  parent?: string | null;
};

/** id → parent id, the index every walk here reads. */
export type ParentIndex = ReadonlyMap<string, string | null>;

/**
 * Index the parent pointers of a node set. Nodes without an id contribute
 * nothing — pre-migration Pages have neither id nor parent (ADR-0013) and read
 * as roots.
 */
export function parentIndex(nodes: readonly ForestPointer[]): ParentIndex {
  const parents = new Map<string, string | null>();
  for (const node of nodes) {
    if (node.id) parents.set(node.id, node.parent ?? null);
  }
  return parents;
}

/**
 * The ancestors of `startId`, nearest first. Bounded three ways: the walk stops
 * at a null parent, at a parent no node answers to, and at the first id it has
 * already visited — so a self-parent yields `[]` and a cycle yields the chain
 * up to the point where it closes, once.
 */
export function ancestorIds(parents: ParentIndex, startId: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([startId]);
  let cur = parents.get(startId) ?? null;
  while (cur !== null && !seen.has(cur) && parents.has(cur)) {
    chain.push(cur);
    seen.add(cur);
    cur = parents.get(cur) ?? null;
  }
  return chain;
}

/**
 * Whether `ancestorId` is `nodeId` itself or sits above it. Inclusive because
 * both callers ask it to refuse a move: re-parenting a Page under itself and
 * under its own descendant are the same defect.
 */
export function isAncestorId(
  parents: ParentIndex,
  ancestorId: string,
  nodeId: string,
): boolean {
  return ancestorId === nodeId || ancestorIds(parents, nodeId).includes(ancestorId);
}

/**
 * Whether filing `page` under `newParent` would close a parent cycle — the one
 * question the Consolidation detector and the apply op must never answer
 * differently, or the detector proposes moves the op is bound to reject.
 */
export function wouldCloseParentCycle(
  parents: ParentIndex,
  page: string,
  newParent: string,
): boolean {
  return isAncestorId(parents, page, newParent);
}

/**
 * The top of `id`'s ancestor chain — `id` itself when it is already a root, or
 * when its parent pointer is malformed. Deterministic on corrupt data: a node
 * on a cycle reports the last distinct ancestor the bounded walk reached.
 */
export function rootId(parents: ParentIndex, id: string): string {
  const chain = ancestorIds(parents, id);
  return chain.length === 0 ? id : chain[chain.length - 1];
}

/**
 * True when `id` sits *on* a parent cycle — its own id reappears while walking
 * its ancestors. A node merely hanging *below* someone else's cycle is false,
 * so one corruption yields one finding per looping node rather than one per
 * descendant.
 */
export function isOnParentCycle(parents: ParentIndex, id: string): boolean {
  const seen = new Set<string>([id]);
  let cur = parents.get(id) ?? null;
  while (cur !== null) {
    if (cur === id) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = parents.get(cur) ?? null;
  }
  return false;
}

/**
 * Roots and children of a node set, in input order — callers apply their own
 * sort, which is a presentation decision, not a traversal one.
 *
 * A node is a root when its parent pointer is empty or names nobody in the set.
 * A node on a cycle is neither a root nor reachable from one: that is the
 * forest ADR-0013 derives, and `validateForest`'s `parent-cycle` rule is where
 * it gets reported — silently promoting it to a root here would hide the
 * corruption behind a plausible-looking tree.
 */
export function forestIndex<T extends ForestPointer>(
  nodes: readonly T[],
): { roots: T[]; childrenByParent: Map<string, T[]> } {
  const ids = new Set<string>();
  for (const node of nodes) if (node.id) ids.add(node.id);

  const childrenByParent = new Map<string, T[]>();
  const roots: T[] = [];
  for (const node of nodes) {
    if (node.parent && ids.has(node.parent)) {
      const siblings = childrenByParent.get(node.parent);
      if (siblings) siblings.push(node);
      else childrenByParent.set(node.parent, [node]);
    } else {
      roots.push(node);
    }
  }
  return { roots, childrenByParent };
}

/**
 * Index a node set once and ask it many questions. The per-candidate lookups —
 * a Consolidation review resolves two Category shelves for every proposed
 * move — must not each rebuild the index over the whole corpus.
 */
export type ForestNavigator<T extends ForestPointer> = {
  parents: ParentIndex;
  node(id: string): T | undefined;
  /** Ancestor nodes, nearest first; ids the set does not answer to are dropped. */
  ancestors(id: string): T[];
  /** The top of the chain, or undefined when `id` names nobody. */
  root(id: string): T | undefined;
  /**
   * The shelf `id` sits on, or null. The Category tier is single-level
   * (ADR-0032), so "the shelf a Page sits on" is exactly "its root, if that
   * root is a Category" — the caller supplies the role test, keeping Category
   * *rules* out of a generic tree helper.
   */
  shelf(id: string, isShelf: (node: T) => boolean): T | null;
};

export function forestNavigator<T extends ForestPointer>(
  nodes: readonly T[],
): ForestNavigator<T> {
  const byId = new Map<string, T>();
  for (const node of nodes) if (node.id) byId.set(node.id, node);
  const parents = parentIndex(nodes);
  const root = (id: string): T | undefined => byId.get(rootId(parents, id));
  return {
    parents,
    node: (id) => byId.get(id),
    ancestors: (id) =>
      ancestorIds(parents, id).flatMap((ancestorId) => {
        const node = byId.get(ancestorId);
        return node ? [node] : [];
      }),
    root,
    shelf: (id, isShelf) => {
      const top = root(id);
      return top && isShelf(top) ? top : null;
    },
  };
}
