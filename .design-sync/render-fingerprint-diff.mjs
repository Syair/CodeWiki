import { readFileSync } from 'node:fs';
const A = JSON.parse(readFileSync(process.argv[2] + '/fingerprints.json', 'utf8'));
const B = JSON.parse(readFileSync(process.argv[3] + '/fingerprints.json', 'utf8'));

let changed = 0, comps = 0;
for (const name of Object.keys(A)) {
  const ea = A[name].elements, eb = (B[name] || {}).elements || [];
  const diffs = [];
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) {
    if (ea[i] === eb[i]) continue;
    if (ea[i] === undefined) { diffs.push(`  +el[${i}] added`); continue; }
    if (eb[i] === undefined) { diffs.push(`  -el[${i}] removed`); continue; }
    // find which prop:val pairs differ
    const pa = new Map(ea[i].split('|').slice(2).join('|').split(';').map(s => [s.split(':')[0], s]));
    const pb = new Map(eb[i].split('|').slice(2).join('|').split(';').map(s => [s.split(':')[0], s]));
    const props = new Set([...pa.keys(), ...pb.keys()]);
    const boxA = ea[i].split('|')[1], boxB = eb[i].split('|')[1];
    const elhdr = ea[i].split('|')[0];
    if (boxA !== boxB) diffs.push(`  ~el[${i}] ${elhdr} ${boxA} → ${boxB}`);
    for (const p of props) {
      if (pa.get(p) !== pb.get(p)) diffs.push(`  ~el[${i}] ${elhdr} :: ${pa.get(p) || '(none)'} → ${pb.get(p) || '(none)'}`);
    }
  }
  if (diffs.length) {
    comps++; changed += diffs.length;
    console.log(`\n### ${name} (${diffs.length} diffs)`);
    console.log(diffs.slice(0, 25).join('\n'));
    if (diffs.length > 25) console.log(`  … +${diffs.length - 25} more`);
  }
}
console.log(`\n=== ${comps} components changed, ${changed} element-diffs total ===`);
if (comps === 0) console.log('IDENTICAL — no rendering change.');
