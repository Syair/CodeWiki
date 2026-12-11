import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function revalidateBundledPage(bundle: string, cwd: string, slug: string, node = process.execPath) {
  // Supply an interactive IO port so the command exercises human Revalidation
  // from a test process, whose stdio is a pipe rather than a terminal.
  return execFileSync(node, ["--input-type=module", "--eval", `
    const { run } = await import(${JSON.stringify(pathToFileURL(bundle).href)});
    process.exitCode = await run(["revalidate", ${JSON.stringify(slug)}, "--source", process.cwd()], {
      cwd: process.cwd(), env: {}, interactive: true,
      stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text),
    });
  `], { cwd, encoding: "utf8", stdio: "pipe" });
}
