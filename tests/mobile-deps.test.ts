import { readFileSync } from "node:fs";

/**
 * `shared/types.ts` takes the hook events from `@cubicecho/agent-mcp-pool/hooks`, and two
 * different copies of it are read. The server validates hooks against the root's copy, while
 * Metro bundles the app from `mobile/node_modules` alone (`mobile/metro.config.js`), and `tsc`
 * resolves `shared/` against the root's, so a typecheck never sees the two disagree. A mobile
 * lock a major behind ships hook event names the server rejects.
 */

const POOL = "node_modules/@cubicecho/agent-mcp-pool";

/**
 * Reads which major version of agent-mcp-pool a lockfile holds.
 *
 * @param lockfile - The lockfile's path from the repo root.
 * @returns The locked major, as written in the version string.
 * @throws If the lockfile has no agent-mcp-pool entry.
 */
function lockedMajor(lockfile: string): string {
  const lock = JSON.parse(readFileSync(new URL(`../${lockfile}`, import.meta.url), "utf8"));
  const entry: { version?: unknown } | undefined = lock.packages?.[POOL];
  if (typeof entry?.version !== "string") {
    throw new Error(`${lockfile} has no ${POOL} entry`);
  }
  return entry.version.split(".")[0];
}

test("the app bundles the same major of agent-mcp-pool the server validates hooks with", () => {
  expect(lockedMajor("mobile/package-lock.json")).toBe(lockedMajor("package-lock.json"));
});
