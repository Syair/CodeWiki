import { createElement, type ReactNode } from "react";
import type { HostedWikiData } from "@/lib/cloud/contracts";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { parseSafeHostedMdx, type SafeNode, type SafeValue } from "@/lib/cloud/safe-mdx";

type Context = {
  cloudProjectId: string;
  snapshotId?: string;
  routingMap: HostedWikiData["routingMap"];
};

function text(node: SafeNode): string {
  if (node.value) return node.value;
  return (node.children ?? []).map(text).join("");
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function stringProp(props: Record<string, SafeValue>, name: string): string | undefined {
  const value = props[name];
  return typeof value === "string" ? value : undefined;
}

function numberProp(props: Record<string, SafeValue>, name: string): number | undefined {
  const value = props[name];
  return typeof value === "number" ? value : undefined;
}

function renderComponent(node: SafeNode, key: string, context: Context): ReactNode {
  const props = node.props ?? {};
  const children = renderChildren(node, key, context);
  switch (node.name) {
    case "Citation": {
      const path = stringProp(props, "path") ?? "unknown source";
      const symbol = stringProp(props, "symbol");
      const lines = Array.isArray(props.lines) ? props.lines.join("-") : null;
      return <code key={key} className="rounded border bg-muted px-1.5 py-0.5 text-xs" title="Source content is not uploaded">{path}{symbol ? `#${symbol}` : lines ? `:${lines}` : ""}</code>;
    }
    case "CrossLink": {
      const id = stringProp(props, "id");
      const label = stringProp(props, "page") ?? "Linked Page";
      const target = context.routingMap.pages.find((page) =>
        id ? page.id === id : page.title === label || page.slug === label,
      );
      return target ? (
        <a key={key} className="rounded border border-dashed border-primary/40 px-1.5 py-0.5 text-primary" href={hostedPageUrl(context.cloudProjectId, target, context.snapshotId)}>{label}</a>
      ) : <span key={key} className="text-muted-foreground" title="Target is absent from this snapshot">{label}</span>;
    }
    case "Note":
      return <aside key={key} className="my-4 rounded-lg border bg-muted/40 p-4"><strong>{stringProp(props, "title") ?? stringProp(props, "type") ?? "Note"}</strong><div className="mt-1">{children}</div></aside>;
    case "StepList":
      return <ol key={key} className="my-5 space-y-4">{children}</ol>;
    case "Step":
      return <li key={key} className="rounded-lg border p-4"><strong>{numberProp(props, "number")}. {stringProp(props, "title")}</strong><div className="mt-2">{children}</div></li>;
    case "CodeEmbed":
      return <section key={key} className="my-4 overflow-hidden rounded-lg border"><header className="border-b bg-muted/50 px-3 py-2 font-mono text-xs">{stringProp(props, "path")}{stringProp(props, "symbol") ? `#${stringProp(props, "symbol")}` : ""}</header><pre className="overflow-x-auto p-4 text-xs">{stringProp(props, "code") ?? text(node)}</pre></section>;
    case "Mermaid":
      return <figure key={key} className="my-4 rounded-lg border p-4"><figcaption className="mb-2 text-xs font-semibold text-muted-foreground">Mermaid diagram source (execution disabled)</figcaption><pre className="overflow-x-auto text-xs">{stringProp(props, "chart") ?? text(node)}</pre></figure>;
    case "Screenshot":
      return <figure key={key} className="my-4 rounded-lg border bg-muted/30 p-4"><div className="font-medium">Screenshot: {stringProp(props, "alt") ?? "image"}</div><code className="text-xs text-muted-foreground">{stringProp(props, "src")}</code>{stringProp(props, "caption") ? <figcaption className="mt-2 text-sm">{stringProp(props, "caption")}</figcaption> : null}{children}</figure>;
    case "ScreenshotAnnotation":
      return <div key={key} className="mt-2 rounded border bg-background p-2 text-xs"><strong>{stringProp(props, "marker")}</strong> {stringProp(props, "label")} ({numberProp(props, "x")}, {numberProp(props, "y")})</div>;
    case "Tabs":
      return <div key={key} className="my-4 space-y-3 rounded-lg border p-3">{children}</div>;
    case "Tab":
      return <section key={key} className="rounded border p-3"><h4 className="font-semibold">{stringProp(props, "label")}</h4><div className="mt-2">{children}</div></section>;
    default:
      return <div key={key} className="text-destructive">Unsupported safe component representation.</div>;
  }
}

function renderChildren(node: SafeNode, key: string, context: Context): ReactNode[] {
  return (node.children ?? []).map((child, index) => renderNode(child, `${key}-${index}`, context));
}

function renderNode(node: SafeNode, key: string, context: Context): ReactNode {
  const children = renderChildren(node, key, context);
  switch (node.type) {
    case "root": return <div key={key}>{children}</div>;
    case "text": return node.value ?? "";
    case "paragraph": return <p key={key}>{children}</p>;
    case "heading": {
      const depth = Math.min(Math.max(node.depth ?? 2, 1), 6);
      return createElement(`h${depth}`, { key, id: slug(text(node)) }, children);
    }
    case "strong": return <strong key={key}>{children}</strong>;
    case "emphasis": return <em key={key}>{children}</em>;
    case "delete": return <del key={key}>{children}</del>;
    case "blockquote": return <blockquote key={key}>{children}</blockquote>;
    case "list": return node.ordered ? <ol key={key} start={node.start ?? undefined}>{children}</ol> : <ul key={key}>{children}</ul>;
    case "listItem": return <li key={key}>{children}</li>;
    case "inlineCode": return <code key={key}>{node.value}</code>;
    case "code": return <pre key={key}><code data-language={node.lang ?? undefined}>{node.value}</code></pre>;
    case "break": return <br key={key} />;
    case "thematicBreak": return <hr key={key} />;
    case "link": return <a key={key} href={node.url} rel="noreferrer noopener">{children}</a>;
    case "image": return <span key={key} className="rounded border bg-muted px-2 py-1 text-xs">Image: {node.value || node.url}</span>;
    case "table": return <div key={key} className="overflow-x-auto"><table>{children}</table></div>;
    case "tableRow": return <tr key={key}>{children}</tr>;
    case "tableCell": return <td key={key}>{children}</td>;
    case "component": return renderComponent(node, key, context);
    case "intrinsic": {
      const name = node.name ?? "span";
      return createElement(name, { key }, children);
    }
    default: return <span key={key}>Unsupported content</span>;
  }
}

export function SafeMdxRenderer({
  mdx,
  cloudProjectId,
  routingMap,
  snapshotId,
}: {
  mdx: string;
  cloudProjectId: string;
  routingMap: HostedWikiData["routingMap"];
  snapshotId?: string;
}) {
  const parsed = safeParse(mdx);
  if ("error" in parsed) {
    return (
      <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-5">
        <h2 className="font-semibold text-destructive">This Page cannot be rendered safely</h2>
        <p className="mt-2 text-sm text-muted-foreground">{parsed.error}</p>
        <p className="mt-2 text-sm">Other Pages in this immutable snapshot remain available from navigation.</p>
      </div>
    );
  }
  return (
    <div className="prose-content">
      {renderNode(parsed.document, "root", { cloudProjectId, routingMap, snapshotId })}
    </div>
  );
}

function safeParse(mdx: string): { document: SafeNode } | { error: string } {
  try {
    return { document: parseSafeHostedMdx(mdx) };
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : String(cause) };
  }
}
