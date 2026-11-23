/**
 * Port choice for `pnpm dev`: Next's default 3000, or 4000 when 3000 cannot be
 * bound.
 *
 * `next dev` only moves on from a port that is in use (EADDRINUSE). On Windows
 * WinNAT reserves TCP ranges at boot for Hyper-V/WSL2/Docker, and a port inside
 * one fails with EACCES instead, so `next dev` dies rather than moving on. The
 * reserved ranges change between reboots, so no single fixed port is safe;
 * probing first covers both failure modes.
 */

import { createServer } from "node:net";

export const DEFAULT_PORT = 3000;
export const FALLBACK_PORT = 4000;

/**
 * An explicit port wins and is never probed: `-p`/`--port` in the args (the
 * e2e webServer passes `--port`) or a `PORT` env, which `next dev` reads itself.
 */
export function hasExplicitPort(args, env) {
  if (env.PORT) return true;
  return args.some(
    (arg) =>
      arg === "-p" ||
      arg === "--port" ||
      arg.startsWith("--port=") ||
      /^-p\d+$/.test(arg),
  );
}

/**
 * Binds the way `next dev` does (no host: the unspecified address), so a port
 * that only fails on 0.0.0.0/:: is not reported free.
 */
export function canBind(port) {
  return new Promise((resolvePromise) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePromise(false));
    srv.listen(port, () => srv.close(() => resolvePromise(true)));
  });
}

/** Returns the port to pass to `next dev`, or null to leave the args alone. */
export async function chooseDevPort(args, env, probe = canBind) {
  if (hasExplicitPort(args, env)) return null;
  return (await probe(DEFAULT_PORT)) ? DEFAULT_PORT : FALLBACK_PORT;
}
