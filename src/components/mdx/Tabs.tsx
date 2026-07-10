"use client";

import {
  Children,
  isValidElement,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

type TabProps = {
  id: string;
  label: string;
  children: ReactNode;
};

export function Tab(props: TabProps): null {
  void props;
  // Tab is a marker component — Tabs reads its props directly. Returning null
  // means Tab is never rendered outside a <Tabs> parent.
  return null;
}

/**
 * MDX-friendly tabs. Children must be <Tab id="..." label="..."> elements.
 * Anything that isn't a Tab is ignored.
 */
export function Tabs({ children }: { children?: ReactNode }) {
  const tabs = Children.toArray(children)
    .filter((c): c is ReactElement<TabProps> => isValidElement(c) && c.type === Tab)
    .map((c) => c.props);

  const [active, setActive] = useState<string | undefined>(tabs[0]?.id);
  const activeTab = tabs.find((t) => t.id === active) ?? tabs[0];

  if (tabs.length === 0) return null;

  return (
    <div className="my-5 overflow-hidden rounded-lg border border-border">
      <div className="flex border-b border-border bg-muted/40">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setActive(t.id)}
            className={`px-4 py-2 text-xs font-medium transition-colors ${
              activeTab?.id === t.id
                ? "border-b-2 border-primary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="p-4 text-sm">{activeTab?.children}</div>
    </div>
  );
}
