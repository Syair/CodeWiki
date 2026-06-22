#!/usr/bin/env node
// Post-build CSS transform for the CodeWiki design-sync bundle.
//
// WHY: claude.ai/design's check_design_system token scanner flags every
// Tailwind v4 runtime variable (`--tw-*`) declared inside a style rule
// (utility/state-variant selectors, the universal property-reset block, ring
// composition, animation drivers) as an "unclassified token" — they aren't
// design tokens, they're Tailwind's plumbing. The fix is to remove that
// plumbing from the shipped CSS rather than ask the scanner to ignore it.
//
// SAFETY: the design environment is Chromium, which supports @property. Every
// `--tw-*` is registered via an `@property` rule carrying its initial-value,
// so (1) the universal `*{--tw-*:initial}` fallback block (for non-@property
// browsers) is inert and removable, and (2) any declaration that merely
// re-asserts a var's @property initial-value is redundant. Declarations that
// set a *non-initial* value consumed cross-rule (rings, shadows, leading,
// scale/translate, enter/exit animations) are INLINED into the property that
// consumes them, then the var is dropped. Correctness is proven by a
// computed-style render-diff of all component cards (.ds-sync/_render.mjs):
// the transform must produce byte-identical computed styles.
//
// This operates on ds-bundle/_ds_bundle.css (the compiled Tailwind that
// styles.css imports). It is idempotent and deterministic. Wire it into the
// build flow AFTER package-build.mjs and BEFORE package-validate/upload.
//
// Usage: node .design-sync/postbuild-css.mjs ds-bundle/_ds_bundle.css
import postcss from 'postcss';
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = process.argv[2] || 'ds-bundle/_ds_bundle.css';
const css = readFileSync(FILE, 'utf8');
const root = postcss.parse(css);

// ---- pass 0: collect @property initial-values + var() reference counts ----
const initial = new Map();           // --tw-x -> initial-value
root.walkAtRules('property', (at) => {
  const name = at.params.trim();
  if (!name.startsWith('--tw-')) return;
  let v = undefined;
  at.walkDecls('initial-value', (d) => { v = d.value; });
  initial.set(name, v);
});
const refCount = new Map();
const countRefs = (value) => {
  const m = value.match(/var\(\s*(--tw-[a-z0-9-]+)/g);
  if (m) for (const r of m) {
    const n = r.replace(/var\(\s*/, '');
    refCount.set(n, (refCount.get(n) || 0) + 1);
  }
};
root.walkDecls((d) => countRefs(d.value));

const dead = new Set([...initial.keys(), ...refCount.keys()].filter((n) => !(refCount.get(n) > 0)));
// belt-and-suspenders: a var declared but with @property yet zero reads is dead
root.walkRules((rule) => rule.walkDecls((d) => {
  if (d.prop.startsWith('--tw-') && !(refCount.get(d.prop) > 0)) dead.add(d.prop);
}));

const stats = { deadDecls: 0, redundantDecls: 0, inlined: 0, emptiedRules: 0, propsRemoved: 0 };

// ---- pass 1: STAGE 2 inlining of LIVE cross-rule value-setters ----------
// Each entry: a var whose setting rule we rewrite to emit the final property
// directly. Keyed by the var; `apply` receives (rule, decl) and mutates.
// We only inline when the value is self-describing (no further --tw-* ref) so
// the result is a literal the consumer would have resolved to anyway.

// leading-*: `.leading-x{--tw-leading:V}` consumed by `.text-*{line-height:var(--tw-leading,FB)}`.
// Rewrite the setter to `line-height:V`. The var's consumers keep their
// `var(--tw-leading, FB)`; with no setter present they fall back to FB, and the
// setter rule (later in source order, higher-or-equal specificity) wins for
// elements that have both — verified by render-diff.
// NOTE: leading/tracking are intentionally NOT naive-inlined here. Their var
// indirection exists so `leading-*`/`tracking-*` win over `text-*` regardless
// of source order; rewriting the setter to a direct property lets the later
// `.text-*` rule win with its fallback (render-diff caught this). Leading is
// handled correctly below by inlineLeading() (drop var both sides + reorder).
const INLINE_TO_PROP = {};

// scale-*: `.scale-110{--tw-scale-x:110%;--tw-scale-y:110%;--tw-scale-z:1;scale:var(--tw-scale-x)var(--tw-scale-y)}`
// → `.scale-110{scale:110% 110%}`. translate handled likewise via `translate:`.
function tryInlineTransformRule(rule) {
  const set = {};
  rule.walkDecls((d) => { if (d.prop.startsWith('--tw-')) set[d.prop] = d.value; });
  let did = false;
  // scale shorthand
  rule.walkDecls('scale', (d) => {
    if (/var\(--tw-scale-x\)/.test(d.value) && set['--tw-scale-x'] && !/--tw-/.test(set['--tw-scale-x'])) {
      const x = set['--tw-scale-x'], y = set['--tw-scale-y'] || x;
      d.value = `${x} ${y}`; did = true;
    }
  });
  rule.walkDecls('translate', (d) => {
    if (/var\(--tw-translate-x\)/.test(d.value) && set['--tw-translate-x'] && !/--tw-/.test(set['--tw-translate-x'])) {
      const x = set['--tw-translate-x'], y = set['--tw-translate-y'] || '0';
      d.value = `${x} ${y}`; did = true;
    }
  });
  return did;
}

root.walkRules((rule) => {
  if (rule.parent && rule.parent.name === 'property') return;
  // transform shorthands first
  const inlinedTransform = tryInlineTransformRule(rule);

  rule.each((node) => {
    if (node.type !== 'decl') return;
    const d = node;
    if (!d.prop.startsWith('--tw-')) return;
    const name = d.prop;

    // dead → remove
    if (dead.has(name)) { d.remove(); stats.deadDecls++; return; }

    // redundant default → remove; the @property registration covers it.
    // `value === initial-value` re-asserts the registered default; the bare
    // `initial` keyword resets a registered (inherits:false) property to that
    // same default — both are no-ops in Chromium. This collapses the universal
    // `*{--tw-*:initial}` fallback block (a non-@property-browser shim).
    if (initial.has(name) && (d.value === 'initial' || initial.get(name) === d.value)) {
      d.remove(); stats.redundantDecls++; return;
    }

    // inline simple prop mappings (leading, tracking) when value has no --tw ref
    if (name in INLINE_TO_PROP && INLINE_TO_PROP[name] && !/--tw-/.test(d.value)) {
      const target = INLINE_TO_PROP[name];
      // does the rule already set the target? if so just drop the var line
      let hasTarget = false;
      rule.walkDecls(target, () => { hasTarget = true; });
      if (!hasTarget) d.cloneBefore({ prop: target, value: d.value });
      d.remove(); stats.inlined++; return;
    }

    // scale/translate handled by tryInlineTransformRule; drop their var lines
    if (inlinedTransform && /^--tw-(scale|translate)-[xyz]$/.test(name) && !/--tw-/.test(d.value)) {
      d.remove(); stats.inlined++; return;
    }
  });

  if (rule.nodes && rule.nodes.length === 0) { rule.remove(); stats.emptiedRules++; }
});

// ---- pass 1b: eliminate --tw-leading (composition-safe reorder) ----------
// `.leading-*{--tw-leading:V}` setters + `.text-*{line-height:var(--tw-leading,FB)}`
// consumers. The var lets leading-* win over text-* regardless of source
// order. To drop it without a cascade regression: rewrite consumers to their
// fallback (`line-height:FB`), and re-emit each setter as a direct
// `line-height:V` rule APPENDED to the end (so it still wins for elements that
// have both). Verified by render-diff. Composition stays intact: an agent
// using `.text-lg .leading-relaxed` still gets relaxed leading.
{
  // consumers: line-height: var(--tw-leading, FB) -> line-height: FB
  root.walkDecls('line-height', (d) => {
    const m = d.value.match(/^var\(\s*--tw-leading\s*,\s*([\s\S]+)\)\s*$/);
    if (m) { d.value = m[1].trim(); stats.inlined++; }
  });
  // setters: collect, remove, re-emit as direct line-height appended to end
  const leadingRules = [];
  root.walkRules((rule) => {
    if (rule.parent && rule.parent.name === 'property') return;
    let v = null;
    rule.walkDecls('--tw-leading', (d) => { v = d.value; d.remove(); });
    if (v !== null) {
      leadingRules.push({ selector: rule.selector, value: v });
      if (rule.nodes.length === 0) rule.remove();
    }
  });
  for (const { selector, value } of leadingRules) {
    root.append(postcss.rule({ selector }).append({ prop: 'line-height', value }));
    stats.inlined++;
  }
}

// ---- pass 1c: drop always-transparent box-shadow layers ------------------
// Tailwind composes box-shadow from five layer vars:
//   var(--tw-inset-shadow), var(--tw-inset-ring-shadow),
//   var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow)
// The inset/offset layers are only ever set by inset-shadow / ring-offset
// utilities, none of which this DS uses — they stay at their @property
// default `0 0 #0000` (transparent). Dropping them from the composition is a
// visual no-op (render-diff verified) and lets their @property blocks go,
// which also clears the [TOKENS_MISSING] warning they'd otherwise trigger.
{
  const transparentLayers = ['--tw-inset-shadow', '--tw-inset-ring-shadow', '--tw-ring-offset-shadow'];
  // guard: only safe if none is ever set to a non-default value anywhere
  const everSet = new Set();
  root.walkDecls((d) => {
    if (transparentLayers.includes(d.prop) && d.value.trim() !== '0 0 #0000') everSet.add(d.prop);
  });
  const droppable = transparentLayers.filter((v) => !everSet.has(v));
  root.walkDecls('box-shadow', (d) => {
    let v = d.value;
    for (const layer of droppable) {
      v = v.replace(new RegExp(`var\\(\\s*${layer}\\s*\\)\\s*,\\s*`, 'g'), '');
    }
    if (v !== d.value) d.value = v;
  });
}

// ---- pass 2: drop @property blocks for vars now fully unused --------------
const stillUsed = new Set();
root.walkDecls((d) => {
  const m = d.value.match(/var\(\s*(--tw-[a-z0-9-]+)/g);
  if (m) for (const r of m) stillUsed.add(r.replace(/var\(\s*/, ''));
  if (d.prop.startsWith('--tw-')) stillUsed.add(d.prop);
});
root.walkAtRules('property', (at) => {
  const name = at.params.trim();
  if (name.startsWith('--tw-') && !stillUsed.has(name)) { at.remove(); stats.propsRemoved++; }
});

// remove emptied wrapper at-rules (e.g. @supports / @layer left with no rules)
let pruned = 1;
while (pruned) {
  pruned = 0;
  root.walkAtRules((at) => {
    if (at.name === 'property') return;
    if (at.nodes && at.nodes.length === 0) { at.remove(); pruned++; }
  });
}

writeFileSync(FILE, root.toString());
const remaining = (root.toString().match(/--tw-[a-z0-9-]+\s*:/g) || []).length;
console.error(`[postbuild-css] ${FILE}`);
console.error(`  removed: ${stats.deadDecls} dead, ${stats.redundantDecls} redundant-default, ${stats.inlined} inlined; ${stats.emptiedRules} rules emptied, ${stats.propsRemoved} @property dropped`);
console.error(`  remaining --tw-* declarations: ${remaining}`);
