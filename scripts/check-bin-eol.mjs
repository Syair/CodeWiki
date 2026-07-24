/**
 * Refuse to publish bin scripts whose shebang line ends CRLF.
 *
 * `npm pack` archives the *working tree*, not the git index. On a machine with
 * `core.autocrlf=true` the checkout can hold `#!/usr/bin/env node\r`, and every
 * macOS and Linux host then fails to exec it:
 *
 *     env: 'node\r': No such file or directory
 *
 * `.gitattributes` pins `* text=auto eol=lf`, which makes a fresh clone correct
 * everywhere — but an existing checkout predating that rule keeps its CRLF, and
 * the failure is invisible on the machine doing the publishing. So this is a
 * gate rather than a convention: it runs in `prepack`, on the same bytes npm is
 * about to archive.
 *
 * Exits non-zero with the offending files listed. Run via `pnpm prepack`.
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(root, "bin");

const offenders = [];
for (const name of readdirSync(binDir)) {
  if (!name.endsWith(".mjs") && !name.endsWith(".js")) continue;
  const path = join(binDir, name);
  const text = readFileSync(path, "utf8");
  if (!text.startsWith("#!")) {
    offenders.push(`${name}: no shebang`);
    continue;
  }
  // Only the shebang line can break exec, but a CRLF anywhere in an executable
  // shipped to POSIX hosts means the checkout was never normalized, so report
  // the file rather than just its first line.
  if (text.includes("\r\n")) offenders.push(`${name}: CRLF line endings`);
}

if (offenders.length > 0) {
  console.error(
    "check-bin-eol: these bin scripts would be unrunnable on macOS and Linux:\n" +
      offenders.map((o) => `  ${o}`).join("\n") +
      "\n\nFix the checkout, then re-pack:\n" +
      "  git add --renormalize .\n" +
      "  git checkout -- bin\n",
  );
  process.exit(1);
}

console.log(`check-bin-eol: ${readdirSync(binDir).length} bin file(s) are LF`);
