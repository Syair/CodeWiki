import { Tabs, Tab } from "@syair/codewiki";

export function InstallTargets() {
  return (
    <div style={{ maxWidth: 560 }}>
      <Tabs>
        <Tab id="npm" label="npm">
          <pre style={{ margin: 0, fontSize: 13 }}>npm install @syair/codewiki</pre>
        </Tab>
        <Tab id="pnpm" label="pnpm">
          <pre style={{ margin: 0, fontSize: 13 }}>pnpm add @syair/codewiki</pre>
        </Tab>
        <Tab id="bun" label="bun">
          <pre style={{ margin: 0, fontSize: 13 }}>bun add @syair/codewiki</pre>
        </Tab>
      </Tabs>
    </div>
  );
}

export function GenerationModes() {
  return (
    <div style={{ maxWidth: 560 }}>
      <Tabs>
        <Tab id="outline" label="Outline first">
          CodeWiki drafts the page hierarchy from the module graph, then waits for
          your approval before writing any prose.
        </Tab>
        <Tab id="full" label="Full pass">
          The outline and every page are generated in a single run — fastest, but
          review the citations before publishing.
        </Tab>
      </Tabs>
    </div>
  );
}
