// @ts-check
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs `gh` capturing stdout and stderr through temporary files so responses
 * larger than Node's default 1 MiB `execFileSync` buffer never fail with
 * `ENOBUFS`.
 * @param {readonly string[]} args
 * @returns {{ ok: boolean, stdout: string, stderr: string }}
 */
export const runGhCapture = (args) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-e2e-gh-"));
  const stdoutPath = join(dir, "stdout");
  const stderrPath = join(dir, "stderr");
  let outFd = openSync(stdoutPath, "w");
  let errFd = openSync(stderrPath, "w");
  try {
    const result = spawnSync("gh", args, {
      stdio: ["ignore", outFd, errFd],
    });
    closeSync(outFd);
    outFd = -1;
    closeSync(errFd);
    errFd = -1;
    if (result.error) {
      return { ok: false, stdout: "", stderr: String(result.error) };
    }
    return {
      ok: result.status === 0,
      stdout: readFileSync(stdoutPath, "utf8"),
      stderr: readFileSync(stderrPath, "utf8"),
    };
  } finally {
    if (outFd >= 0) closeSync(outFd);
    if (errFd >= 0) closeSync(errFd);
    rmSync(dir, { force: true, recursive: true });
  }
};

/** @param {string} raw */
const parseHttpHeaderAndBody = (raw) => {
  const text = String(raw ?? "");
  if (!/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/.test(text)) {
    return { hasHeaders: false, headersText: "", bodyText: text };
  }
  const match = /\r?\n\r?\n/.exec(text);
  if (!match) {
    return { hasHeaders: true, headersText: text, bodyText: "" };
  }
  return {
    hasHeaders: true,
    headersText: text.slice(0, match.index),
    bodyText: text.slice(match.index + match[0].length),
  };
};

/** @param {string} headersText */
const parseNextLink = (headersText) => {
  for (const line of headersText.split(/\r?\n/)) {
    const [, links] = /^link:\s*(.+)$/i.exec(line.trim()) ?? [];
    if (links === undefined) continue;
    for (const part of links.split(",")) {
      const [, url = "", parameters = ""] =
        /^<([^>]+)>(.*)$/.exec(part.trim()) ?? [];
      if (/;\s*rel="next"(?:;|$)/i.test(parameters)) {
        return url;
      }
    }
  }
  return "";
};

/**
 * Fetches a paginated GitHub REST API JSON array one page at a time via
 * `gh api -i` without subprocess buffer caps. Each completed page is parsed
 * and accumulated independently so a failed or truncated later page (for
 * example HTTP 502) never corrupts or discards items verified from earlier
 * pages.
 * @param {string} endpoint
 * @param {readonly string[]} [extraArgs]
 */
export const fetchPaginatedJson = (endpoint, extraArgs = []) => {
  /** @type {unknown[]} */
  const items = [];
  const seenUrls = new Set();
  let page = 1;
  let nextUrl = "";

  while (true) {
    const args = nextUrl
      ? [
          "api",
          "--method",
          "GET",
          "-i",
          "-H",
          "Accept: application/vnd.github+json",
          nextUrl,
        ]
      : [
          "api",
          "--method",
          "GET",
          "-i",
          "-H",
          "Accept: application/vnd.github+json",
          endpoint,
          ...extraArgs,
          "-f",
          "per_page=100",
          "-f",
          `page=${page}`,
        ];

    const res = runGhCapture(args);
    if (!res.ok) {
      return { ok: false, items };
    }

    const initial = parseHttpHeaderAndBody(res.stdout);
    let effectiveHeaders = initial.headersText;
    let effectiveBody = initial.bodyText;
    while (
      initial.hasHeaders &&
      /^HTTP\/\d(?:\.\d)?\s+\d{3}\b/.test(effectiveBody)
    ) {
      const nested = parseHttpHeaderAndBody(effectiveBody);
      effectiveHeaders = nested.headersText;
      effectiveBody = nested.bodyText;
    }

    let parsed;
    try {
      parsed = JSON.parse(effectiveBody);
    } catch {
      return { ok: false, items };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, items };
    }
    items.push(...parsed);

    if (initial.hasHeaders) {
      const linkNext = parseNextLink(effectiveHeaders);
      if (!linkNext) {
        return { ok: true, items };
      }
      if (seenUrls.has(linkNext)) {
        return { ok: false, items };
      }
      seenUrls.add(linkNext);
      nextUrl = linkNext;
      page += 1;
      continue;
    }

    if (parsed.length < 100) {
      return { ok: true, items };
    }
    page += 1;
  }
};

/**
 * @param {string} line
 * @param {Environment} [env]
 */
export const appendSummary = (line, env = process.env) => {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${line}\n`, "utf8");
  }
};

/**
 * Pull request fields these scripts read. Every one is optional because the
 * scripts check a response before they trust it.
 * @typedef {object} GitHubRepository
 * @property {number | string} [id]
 * @property {string} [full_name]
 * @property {{ readonly id?: number | string } | null} [owner]
 *
 * @typedef {object} GitHubBranch
 * @property {string} [ref]
 * @property {string} [sha]
 * @property {GitHubRepository | null} [repo]
 *
 * @typedef {object} GitHubPullRequest
 * @property {number} [number]
 * @property {string} [state]
 * @property {boolean} [draft]
 * @property {string | null} [body]
 * @property {({ readonly name?: string } | null)[]} [labels]
 * @property {{ readonly login?: string } | null} [user]
 * @property {GitHubBranch | null} [head]
 * @property {GitHubBranch | null} [base]
 *
 * @typedef {Readonly<Record<string, string | undefined>>} Environment
 */

/**
 * What a GitHub API read returns. The caller names the fields it reads as
 * `Data`; the response itself is not validated here.
 * @template Data
 * @typedef {{ readonly ok: true, readonly data: Data }
 *   | { readonly ok: false, readonly error: string, readonly data?: undefined }} GitHubRead
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isPageList = (value) =>
  Array.isArray(value) && value.every((page) => Array.isArray(page));

/**
 * @template [Data=unknown]
 * @param {readonly string[]} args
 * @param {{ slurp?: boolean }} [options]
 * @returns {GitHubRead<Data>}
 */
export const ghApiJson = (args, { slurp = false } = {}) => {
  const fullArgs = [
    "api",
    ...(slurp ? ["--paginate", "--slurp"] : []),
    "-H",
    "Accept: application/vnd.github+json",
    ...args,
  ];
  const res = runGhCapture(fullArgs);
  if (!res.ok) return { ok: false, error: res.stderr };
  try {
    const parsed = JSON.parse(res.stdout || "null");
    if (slurp) {
      if (!isPageList(parsed)) {
        return { ok: false, error: "Unexpected paginated response shape" };
      }
      return {
        ok: true,
        data: parsed.flat(),
      };
    }
    return { ok: true, data: parsed };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
};
