// Render-diff oracle. For every component card, capture the resolved computed
// style of every element (standard properties only — custom --* props are
// skipped because removing a registered --tw-* changes computed cssText
// without changing what renders). Identical fingerprints across two bundle
// states = provably no visual change.
import { chromium } from 'playwright';
import { readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const BUNDLE = resolve(process.argv[2] || './ds-bundle');
const OUTDIR = resolve(process.argv[3]);
mkdirSync(OUTDIR, { recursive: true });

const compDir = join(BUNDLE, 'components');
const cards = [];
for (const group of readdirSync(compDir)) {
  const gdir = join(compDir, group);
  for (const name of readdirSync(gdir)) {
    const html = join(gdir, name, `${name}.html`);
    if (existsSync(html)) cards.push({ group, name, html });
  }
}
cards.sort((a, b) => a.name.localeCompare(b.name));

const FP = `() => {
  const out = [];
  const els = document.querySelectorAll('body *');
  for (const el of els) {
    const cs = getComputedStyle(el);
    const parts = [];
    for (let i = 0; i < cs.length; i++) {
      const p = cs[i];
      if (p.startsWith('--')) continue;          // skip custom props
      parts.push(p + ':' + cs.getPropertyValue(p));
    }
    const r = el.getBoundingClientRect();
    out.push(el.tagName + '#' + (el.className||'') +
      '|box=' + [r.width|0, r.height|0].join(',') +
      '|' + parts.join(';'));
  }
  return out;
}`;

const b = await chromium.launch();
const fingerprints = {};
let total = 0;
for (const c of cards) {
  const page = await b.newPage({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto('file://' + c.html, { waitUntil: 'networkidle' });
  await page.waitForTimeout(350);
  const fp = await page.evaluate(eval('(' + FP + ')'));
  await page.screenshot({ path: join(OUTDIR, `${c.group}__${c.name}.png`), fullPage: true });
  fingerprints[c.name] = { group: c.group, elements: fp, errs };
  total += fp.length;
  await page.close();
}
await b.close();
writeFileSync(join(OUTDIR, 'fingerprints.json'), JSON.stringify(fingerprints, null, 0));
console.log(`captured ${cards.length} cards, ${total} elements → ${OUTDIR}`);
const withErrs = Object.entries(fingerprints).filter(([, v]) => v.errs.length);
if (withErrs.length) console.log('PAGE ERRORS:', withErrs.map(([k]) => k).join(', '));
