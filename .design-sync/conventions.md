# CodeWiki design system — how to build with it

CodeWiki is a Notion-style wiki generator for codebases. This DS is its real shipped
UI: shadcn/ui primitives on **base-ui/react**, styled with **Tailwind v4** semantic
tokens (shadcn `base-nova` style). Two families: general UI primitives, and the `mdx`
content components used to render wiki page bodies.

## Setup

- No global provider is required — components render correctly once the bundle and
  `styles.css` are loaded. (`Citation`/`CrossLink` read optional callback contexts that
  default to no-ops.)
- **Dark mode**: add `class="dark"` to an ancestor (e.g. `<html>` or a wrapper). All
  tokens have light/dark values; no other setup.
- **Tooltips** must be wrapped in `TooltipProvider` (one per region/app is fine).
- `Tooltip` and `DropdownMenu` are portal overlays — drive their visibility with
  `open`/`defaultOpen`; the trigger takes a base-ui `render={<Button …/>}` prop.

## Styling idiom — semantic tokens, not raw colors

Style with Tailwind utility classes that map to **semantic tokens**, never hard-coded
colors. Extend any component through its `className` (merged via tailwind-merge), and
set component look through props.

- **Component props carry the design language**: `Button`/`Badge` take `variant`
  (`default | secondary | outline | ghost | destructive | link`) and `Button` takes
  `size` (`default | xs | sm | lg | icon | icon-xs | icon-sm | icon-lg`); `Card` takes
  `size` (`default | sm`); `Note` takes `type` (`info | warning | tip | danger`).
- **Color utility classes that ship** (use these for surfaces/text/borders):
  `bg-background` `text-foreground` · `bg-card` `text-card-foreground` ·
  `bg-popover` `text-popover-foreground` · `bg-primary` `text-primary-foreground` ·
  `bg-secondary` · `bg-muted` `text-muted-foreground` · `text-destructive` ·
  `border-border` · radii `rounded-md|lg|xl|full`.
- **Layout utilities that ship**: `flex` `grid` `items-center` `gap-2|3|4` `px-4`
  `py-2` `w-full` `text-sm` `font-medium` and the like (the set the components use).
- **The shipped stylesheet is a *compiled subset*** of Tailwind (only classes the DS
  uses) and there is no Tailwind runtime here. For any utility not in that subset,
  style with the **design tokens as CSS variables** — all are defined: `--background`
  `--foreground` `--card(-foreground)` `--popover(-foreground)` `--primary(-foreground)`
  `--secondary(-foreground)` `--muted(-foreground)` `--accent(-foreground)`
  `--destructive` `--border` `--input` `--ring` `--radius` `--sidebar*` `--chart-1..5`.
  e.g. `style={{ background: "var(--muted)", color: "var(--muted-foreground)", borderRadius: "var(--radius)" }}`.

## Where the truth lives

- `styles.css` is the single stylesheet entry (it `@import`s `_ds_bundle.css`, which
  holds every component style + the token `:root`/`.dark` definitions). Read it to see
  the exact tokens and which utilities exist.
- Per component: `components/<group>/<Name>/<Name>.prompt.md` (summary + props) and
  `<Name>.d.ts` (the prop contract). Compound parts are on the same global, e.g.
  `Card` ships with `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`,
  `CardContent`, `CardFooter`; `DropdownMenu` with `DropdownMenuTrigger/Content/Item/
  Label/Separator/Group/Shortcut/CheckboxItem/RadioItem/Sub*`.

## Idiomatic example

```tsx
<Card size="default" className="bg-card text-card-foreground">
  <CardHeader>
    <CardTitle>Authentication flow</CardTitle>
    <CardDescription>How sessions are issued, refreshed, and revoked.</CardDescription>
    <CardAction><Badge variant="secondary">12 citations</Badge></CardAction>
  </CardHeader>
  <CardContent>
    <p className="text-sm text-muted-foreground">No drift detected · 4 source files tracked.</p>
  </CardContent>
  <CardFooter style={{ gap: "var(--radius)" }}>
    <Button size="sm">Open page</Button>
    <Button size="sm" variant="outline">View sources</Button>
  </CardFooter>
</Card>
```
