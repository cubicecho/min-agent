import { readFileSync } from "node:fs";

/**
 * `shared/types.ts` takes the hook events from `@cubicecho/agent-mcp-pool/hooks`, and two
 * different copies of it are read. The server validates hooks against the root's copy, while
 * Metro bundles the app from `mobile/node_modules` alone (`mobile/metro.config.js`), so the
 * app's hook editor and chat view carry mobile's copy. `tsc` resolves `shared/` against the
 * root's, so a typecheck never sees the two disagree.
 *
 * Pool 4 renamed `beforeTurn`/`afterTurn` to `beforeExchange`/`afterExchange`. A mobile lock
 * a major behind ships event names the server rejects.
 */

const POOL = "node_modules/@cubicecho/agent-mcp-pool";

function lockedMajor(lockfile: string): string {
  const lock = JSON.parse(readFileSync(new URL(`../${lockfile}`, import.meta.url), "utf8"));
  const version: string = lock.packages[POOL].version;
  return version.split(".")[0];
}

test("the app bundles the same major of agent-mcp-pool the server validates hooks with", () => {
  expect(lockedMajor("mobile/package-lock.json")).toBe(lockedMajor("package-lock.json"));
});
