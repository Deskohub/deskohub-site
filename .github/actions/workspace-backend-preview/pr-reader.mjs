// Preserve the resolver’s synchronous stability checks. Each sample runs a
// new bounded GitHub read. Leave demand and eligibility to the resolver.
import { types } from "node:util";
import { ownDataFields } from "../../../packages/workspace-cloud-run/src/data-fields.mjs";
import { accessTokenPattern, copyDataFields, isObject } from "./inventory-evidence.mjs";
import { prNumberPattern, repository } from "./target.mjs";

const githubHost = "github.com";
const acceptHeader = "Accept: application/vnd.github+json";
const apiVersionHeader = "X-GitHub-Api-Version: 2022-11-28";
const defaultGhPath = "/usr/bin/gh";
const approvedGhPaths = new Set([defaultGhPath, "/usr/local/bin/gh"]);
const readTimeoutMs = 15_000;
const maxBodyBytes = 1024 * 1024;

const copyConfig = (input) => {
  if (types.isProxy(input) || !isObject(input)) return undefined;
  const keys = Object.hasOwn(input, "gh")
    ? ["githubToken", "spawnSync", "gh"]
    : ["githubToken", "spawnSync"];
  return copyDataFields(input, keys);
};

const decodeStdout = (stdout) => {
  if (typeof stdout === "string") {
    return stdout.length <= maxBodyBytes && Buffer.byteLength(stdout) <= maxBodyBytes ? stdout : undefined;
  }
  if (types.isUint8Array(stdout) && stdout.byteLength <= maxBodyBytes) {
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  }
};

/**
 * Builds a synchronous `readPr(prNumber)` adapter backed by an
 * explicit GitHub token and trusted `spawnSync` function.
 *
 * @param {{
 *   githubToken: string,
 *   spawnSync: typeof import("node:child_process").spawnSync,
 *   gh?: "/usr/bin/gh" | "/usr/local/bin/gh",
 * }} input
 * @returns {((prNumber: string) => Record<string, unknown> | undefined) | undefined}
 */
export function createPrReader(input) {
  const config = copyConfig(input);
  if (!config) return undefined;

  const { githubToken, spawnSync } = config;
  const gh = Object.hasOwn(config, "gh") ? config.gh : defaultGhPath;
  if (
    typeof githubToken !== "string" ||
    !accessTokenPattern.test(githubToken) ||
    typeof spawnSync !== "function" ||
    types.isProxy(spawnSync) ||
    types.isAsyncFunction(spawnSync) ||
    types.isGeneratorFunction(spawnSync) ||
    typeof gh !== "string" ||
    !approvedGhPaths.has(gh)
  ) {
    return undefined;
  }

  return function readPr(prNumber) {
    if (typeof prNumber !== "string" || !prNumberPattern.test(prNumber)) {
      return undefined;
    }
    const expectedNumber = Number(prNumber);
    const args = [
      "api",
      "--method",
      "GET",
      "--hostname",
      githubHost,
      "-H",
      acceptHeader,
      "-H",
      apiVersionHeader,
      "--",
      `repos/${repository}/pulls/${prNumber}`,
    ];
    const options = {
      cwd: "/",
      encoding: "buffer",
      env: {
        GH_CONFIG_DIR: "/nonexistent",
        GH_HOST: githubHost,
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_PROMPT_DISABLED: "1",
        GH_TOKEN: githubToken,
        LC_ALL: "C.UTF-8",
        NO_COLOR: "1",
      },
      killSignal: "SIGKILL",
      maxBuffer: maxBodyBytes,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: readTimeoutMs,
      windowsHide: true,
    };

    try {
      const raw = spawnSync(gh, args, options);
      if (types.isProxy(raw)) return;
      const result = ownDataFields(raw);
      if (!result || result.error != null || result.signal != null || result.status !== 0) return;
      const text = decodeStdout(result.stdout);
      if (!text) return;
      const pr = JSON.parse(text);
      if (isObject(pr) && Object.hasOwn(pr, "number") && pr.number === expectedNumber) return pr;
    } catch {
      return undefined;
    }
  };
}
