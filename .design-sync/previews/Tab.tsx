import { Tabs, Tab } from "@syair/codewiki";

// A lone Tab returns null (it is a marker read by Tabs), so it is composed here.
export function TabInContext() {
  return (
    <div style={{ maxWidth: 560 }}>
      <Tabs>
        <Tab id="ts" label="TypeScript">
          <pre style={{ margin: 0, fontSize: 13 }}>
            {`import { generateWiki } from "@syair/codewiki";

await generateWiki({ repo: "./" });`}
          </pre>
        </Tab>
        <Tab id="cli" label="CLI">
          <pre style={{ margin: 0, fontSize: 13 }}>codewiki generate ./</pre>
        </Tab>
      </Tabs>
    </div>
  );
}
