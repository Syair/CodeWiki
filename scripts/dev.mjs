/**
 * `pnpm dev`: `next dev` on port 3000, or 4000 when 3000 cannot be bound (see
 * dev-port.mjs). Every argument is passed through to `next dev` unchanged.
 */

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import process from "node:process";
import { DEFAULT_PORT, chooseDevPort } from "./dev-port.mjs";

const args = process.argv.slice(2);
const port = await chooseDevPort(args, process.env);
if (port !== null && port !== DEFAULT_PORT) {
  console.warn(
    `Port ${DEFAULT_PORT} cannot be bound (in use or reserved by Windows); using ${port}.`,
  );
}

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const child = spawn(
  process.execPath,
  [nextBin, "dev", ...(port === null ? [] : ["--port", String(port)]), ...args],
  { stdio: "inherit" },
);

child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => child.kill(sig));
}
