import type { PageType } from "@/lib/wiki/page/schema";
import type { PageGraphData } from "./page-graph";

export type GraphPayloadNode = {
  id: string;
  slug: string;
  title: string;
  type: PageType;
  isOrphan: boolean;
};

/** Index pairs replace repeated 26-character Page ids on every edge. */
export type GraphPayloadEdge = [sourceIndex: number, targetIndex: number];

export type GraphPayload = {
  nodes: GraphPayloadNode[];
  edges: GraphPayloadEdge[];
  files: Array<{ path: string; pages: number[] }>;
  overlapEdges: GraphPayloadEdge[];
};

export type GraphRenderData = {
  nodes: GraphPayloadNode[];
  edges: Array<{ source: string; target: string }>;
  files: Array<{ path: string; pageIds: string[] }>;
  overlapEdges: Array<{ source: string; target: string }>;
};

/**
 * The RSC serialization seam for the Knowledge graph view. The domain graph
 * keeps rich overlap evidence; the browser receives only fields it renders,
 * and repeated Page ids become node indexes.
 */
export function packGraphPayload(data: PageGraphData): GraphPayload {
  const nodes = data.nodes.map(({ id, slug, title, type, isOrphan }) => ({
    id,
    slug,
    title,
    type,
    isOrphan,
  }));
  const indexById = new Map(nodes.map((node, index) => [node.id, index]));
  const edge = ({ source, target }: { source: string; target: string }) => {
    const sourceIndex = indexById.get(source);
    const targetIndex = indexById.get(target);
    return sourceIndex === undefined || targetIndex === undefined
      ? null
      : ([sourceIndex, targetIndex] as GraphPayloadEdge);
  };

  return {
    nodes,
    edges: data.edges.flatMap((item) => {
      const packed = edge(item);
      return packed ? [packed] : [];
    }),
    files: data.files.map((file) => ({
      path: file.path,
      pages: file.pageIds.flatMap((id) => {
        const index = indexById.get(id);
        return index === undefined ? [] : [index];
      }),
    })),
    overlapEdges: data.overlapEdges.flatMap((item) => {
      const packed = edge(item);
      return packed ? [packed] : [];
    }),
  };
}

/** Expand the compact wire representation once, after hydration. */
export function unpackGraphPayload(payload: GraphPayload): GraphRenderData {
  const id = (index: number) => payload.nodes[index]?.id;
  const edges = (items: GraphPayloadEdge[]) =>
    items.flatMap(([sourceIndex, targetIndex]) => {
      const source = id(sourceIndex);
      const target = id(targetIndex);
      return source && target ? [{ source, target }] : [];
    });

  return {
    nodes: payload.nodes,
    edges: edges(payload.edges),
    files: payload.files.map((file) => ({
      path: file.path,
      pageIds: file.pages.flatMap((index) => {
        const pageId = id(index);
        return pageId ? [pageId] : [];
      }),
    })),
    overlapEdges: edges(payload.overlapEdges),
  };
}
