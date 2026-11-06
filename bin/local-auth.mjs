#!/usr/bin/env node
/**
 * The local-token handshake: the launcher hands the server it spawns a
 * per-process token through the environment, and a non-browser caller (the
 * launcher's own target selection) proves it discovered this exact process by
 * sending the token back in a header, which the server's unsafe-request guard
 * (src/lib/http/request-origin.ts) checks. Both sides read these names here.
 *
 * Dependency-free, like every module here: the launcher imports it first.
 */

/** The environment variable that carries the token into the server. */
export const LOCAL_TOKEN_ENV = "CODEWIKI_LOCAL_TOKEN";

/** The request header a non-browser caller sends the token back in. */
export const LOCAL_TOKEN_HEADER = "x-codewiki-local-token";
