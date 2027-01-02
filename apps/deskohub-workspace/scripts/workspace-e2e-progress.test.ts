import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validE2ERuntimeEnvironment } from "../e2e/e2e-env.test-fixture";
import {
  clearWorkspaceE2ESuiteReports,
  readWorkspaceE2ESettledSuites,
  readWorkspaceE2ESuiteReport,
  type WorkspaceE2ESuiteReport,
  writeWorkspaceE2ERunReport,
} from "../e2e/run-report";
import { runCommand } from "./shared/command";

const appDir = resolve(import.meta.dir, "..");
const action = resolve(
  appDir,
  "../../.github/actions/workspace-e2e-progress/index.mjs"
);
const root = await mkdtemp(join(tmpdir(), "workspace-e2e-progress-"));
const bin = join(root, "bin");
const artifacts = join(root, "artifacts");
await mkdir(bin);
// Stands in for GitHub's artifact store: `gh run download` copies what the
// workflow's upload step kept for that run and name.
await writeFile(
  join(bin, "gh"),
  `#!/usr/bin/env bash
[[ "$1 $2 $4 $6 $8" == "run download --repo --name --dir" ]] || exit 2
cp -r "$FAKE_ARTIFACTS/$3/$7" "$9"
`
);
await chmod(join(bin, "gh"), 0o755);

afterAll(() => rm(root, { force: true, recursive: true }));

type Tests = Readonly<
  Record<string, WorkspaceE2ESuiteReport["tests"][number]["outcome"]>
>;
type Attempt = {
  /** Checkout tests that depend on their order. */
  readonly ordered?: readonly string[];
  readonly attempt: number;
  readonly checkout?: Tests;
  readonly env?: Readonly<Record<string, string>>;
  readonly navigation?: Tests;
  readonly outcome: "cancelled" | "failure" | "skipped" | "success";
  readonly resolvedAttempt?: number;
  readonly runId?: string;
  readonly status?: string;
  /** A report the launcher wrote, in place of the synthetic suites. */
  readonly suites?: Parameters<typeof writeWorkspaceE2ERunReport>[1];
};

const suiteReport = (
  tests: Tests,
  status = Object.values(tests).some((outcome) => outcome === "failed")
    ? "failed"
    : "passed",
  ordered: readonly string[] = []
): WorkspaceE2ESuiteReport => ({
  status,
  tests: Object.entries(tests).map(([id, outcome]) => ({
    ...(outcome === "nexi-sandbox" && {
      code: "nexi_hosted_continue_provider_error_page",
    }),
    ...(ordered.includes(id) && { group: "ordered" }),
    id,
    outcome,
  })),
});

const runAttempt = async ({
  attempt,
  checkout,
  env = {},
  navigation,
  ordered,
  outcome,
  resolvedAttempt = 1,
  runId = "900",
  status,
  suites,
}: Attempt) => {
  const directory = await mkdtemp(join(root, "attempt-"));
  const summaryPath = join(directory, "summary.md");
  await writeFile(summaryPath, "");
  const command = (name: string) =>
    runCommand(["node", action, name], {
      env: {
        ...process.env,
        BACKEND_PREVIEW_GENERATION: "",
        BACKEND_PREVIEW_REVISION: "",
        FAKE_ARTIFACTS: artifacts,
        GITHUB_REPOSITORY: "example/workspace",
        GITHUB_RUN_ATTEMPT: String(attempt),
        GITHUB_RUN_ID: runId,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_WORKFLOW_SHA: "f".repeat(40),
        PATH: `${bin}:${process.env.PATH}`,
        RESOLVED_ATTEMPT: String(resolvedAttempt),
        RUN_OUTCOME: outcome,
        TARGET_FLOWS: "payments",
        TARGET_SHA: "a".repeat(40),
        WORKSPACE_E2E_BASE_URL: "https://preview-one.vercel.app",
        WORKSPACE_E2E_PAYMENT_PROVIDER: "nexi",
        WORKSPACE_E2E_PROGRESS_DIR: directory,
        ...env,
      },
      timeoutMs: 20_000,
    });
  const restored = await command("restore");
  expect(restored.stderr).toBe("");
  const settled = await readWorkspaceE2ESettledSuites(directory);
  if (checkout || navigation) {
    await writeWorkspaceE2ERunReport(directory, {
      ...(checkout && { checkout: suiteReport(checkout, status, ordered) }),
      ...(navigation && { "instant-navigation": suiteReport(navigation) }),
    });
  }
  if (suites) await writeWorkspaceE2ERunReport(directory, suites);
  const recorded = await command("record");
  const kept = join(directory, "progress.json");
  if (await Bun.file(kept).exists()) {
    const artifact = join(
      artifacts,
      runId,
      `workspace-e2e-progress-${runId}-${attempt}`
    );
    await mkdir(artifact, { recursive: true });
    await cp(kept, join(artifact, "progress.json"));
  }
  return {
    directory,
    exitCode: recorded.exitCode,
    output: recorded.stdout,
    settled,
    summary: await readFile(summaryPath, "utf8"),
  };
};

/** What a summary lists for each attempt; each row links to its attempt. */
const history = ({ summary }: Awaited<ReturnType<typeof runAttempt>>) =>
  [
    ...summary.matchAll(
      /^\| \[(\d+)\]\(https:\/\/github\.com\/example\/workspace\/actions\/runs\/\d+\/attempts\/\1\) \| (\S+)[^|]* \| (.*) \|$/gm
    ),
  ].map(([, attempt, failure, subject]) => {
    if (failure === "Nexi") return `${attempt} Nexi: ${subject}`;
    if (failure === "**Not") return `${attempt} ours: ${subject}`;
    return `${attempt} unknown`;
  });

const settledTests = ({ settled }: Awaited<ReturnType<typeof runAttempt>>) =>
  Object.values(settled).flatMap(({ tests }) => tests);

const onlyNexiStopped = {
  attempt: 1,
  checkout: { a: "passed", b: "nexi-sandbox", c: "skipped" },
  navigation: { n: "passed" },
  outcome: "failure",
} as const satisfies Attempt;

beforeEach(() => rm(artifacts, { force: true, recursive: true }));

describe("passed tests across attempts of one run", () => {
  test("run once and add up to a complete pass", async () => {
    const first = await runAttempt(onlyNexiStopped);
    expect(settledTests(first)).toEqual([]);
    expect(first.output).toContain("WORKSPACE E2E RESUMABLE");

    const second = await runAttempt({
      attempt: 2,
      checkout: { b: "nexi-sandbox", c: "skipped" },
      outcome: "failure",
    });
    expect(second.settled).toEqual({
      checkout: { complete: false, tests: ["a"] },
      "instant-navigation": { complete: true, tests: ["n"] },
    });

    const third = await runAttempt({
      attempt: 3,
      checkout: { b: "passed", c: "skipped" },
      outcome: "success",
    });
    expect(third.exitCode).toBe(0);
    // The summary keeps every Nexi failure and each pass's own attempt.
    expect(history(third)).toEqual(["1 Nexi: `b`", "2 Nexi: `b`"]);
    expect(third.summary).toContain("nexi_hosted_continue_provider_error_page");
    expect(third.summary).toContain("Passed in attempt 1 (2)");
    expect(third.summary).toContain("Passed in attempt 3 (1)");
  });

  test("leave a skipped test to run once its reason is gone", async () => {
    await runAttempt(onlyNexiStopped);
    const broken = await runAttempt({
      attempt: 2,
      checkout: { b: "passed", c: "failed" },
      outcome: "failure",
    });
    expect(settledTests(broken)).not.toContain("c");
    expect(broken.output).toContain("NOT RESUMABLE");
  });

  test("do not stand in for a skipped test that the next attempt leaves out", async () => {
    await runAttempt(onlyNexiStopped);
    const second = await runAttempt({
      attempt: 2,
      checkout: { b: "passed" },
      outcome: "success",
    });
    expect(second.exitCode).not.toBe(0);
  });

  test("count for ordered tests only when the whole group passed", async () => {
    const attempt = {
      attempt: 1,
      checkout: { a: "passed", b: "nexi-sandbox", o1: "passed", o2: "skipped" },
      ordered: ["o1", "o2"],
      outcome: "failure",
    } as const satisfies Attempt;
    await runAttempt(attempt);
    expect(settledTests(await runAttempt({ ...attempt, attempt: 2 }))).toEqual([
      "a",
    ]);

    await runAttempt({
      ...attempt,
      checkout: { ...attempt.checkout, o2: "passed" },
    });
    expect(settledTests(await runAttempt({ ...attempt, attempt: 2 }))).toEqual([
      "a",
      "o1",
      "o2",
    ]);
  });

  test("start from zero after a failure that is not Nexi's, which stays visible", async () => {
    await runAttempt(onlyNexiStopped);
    const second = await runAttempt({
      attempt: 2,
      checkout: { b: "failed" },
      outcome: "failure",
    });
    expect(second.output).toContain("NOT RESUMABLE");

    const third = await runAttempt({
      attempt: 3,
      checkout: { a: "passed", b: "passed", c: "skipped" },
      navigation: { n: "passed" },
      outcome: "success",
    });
    expect(settledTests(third)).toEqual([]);
    expect(third.exitCode).toBe(0);
    expect(history(third)).toEqual(["1 Nexi: `b`", "2 ours: `b`"]);
  });

  test("start from zero when a Nexi failure and another failure share an attempt", async () => {
    await runAttempt({
      ...onlyNexiStopped,
      checkout: { a: "failed", b: "nexi-sandbox", c: "not-run" },
    });
    expect(
      settledTests(await runAttempt({ ...onlyNexiStopped, attempt: 2 }))
    ).toEqual([]);
  });

  test("keeps both the original Nexi reason and the non-Nexi failure when a failed test also carries a Nexi code", async () => {
    const first = await runAttempt({
      attempt: 1,
      outcome: "failure",
      suites: {
        checkout: {
          status: "failed",
          tests: [
            { id: "a", outcome: "passed" },
            {
              code: "nexi_hosted_continue_provider_error_page",
              id: "b",
              outcome: "failed",
            },
          ],
        },
        "instant-navigation": suiteReport({ n: "passed" }),
      },
    });
    expect(first.output).toContain("NOT RESUMABLE");
    expect(history(first)).toEqual(["1 Nexi: `b`", "1 ours: `b`"]);
    expect(first.summary).toContain("nexi_hosted_continue_provider_error_page");

    const second = await runAttempt({ ...onlyNexiStopped, attempt: 2 });
    expect(settledTests(second)).toEqual([]);
  });

  const breaks: Readonly<Record<string, Partial<Attempt>>> = {
    "the attempt was cancelled": { outcome: "cancelled" },
    "the suite failed outside its tests, as in cleanup": { status: "failed" },
    "a test never ran": {
      checkout: { a: "passed", b: "nexi-sandbox", c: "not-run" },
    },
    "the runner failed without a failed test": {
      checkout: { a: "passed", b: "passed" },
    },
    "the attempt left no report": {
      checkout: undefined,
      navigation: undefined,
    },
  };
  for (const [name, change] of Object.entries(breaks)) {
    test(`start from zero when ${name}`, async () => {
      await runAttempt({ ...onlyNexiStopped, ...change });
      expect(
        settledTests(await runAttempt({ ...onlyNexiStopped, attempt: 2 }))
      ).toEqual([]);
    });
  }

  const nexiStoppedSuite = suiteReport(onlyNexiStopped.checkout);
  const navigation = suiteReport(onlyNexiStopped.navigation);
  const histories: Readonly<Record<string, [Partial<Attempt>, string[]]>> = {
    "a suite that never started": [
      {
        suites: {
          checkout: nexiStoppedSuite,
          "instant-navigation": { status: "missing", tests: [] },
        },
      },
      ["instant-navigation ended as missing"],
    ],
    "a suite that crashed after its tests": [
      {
        suites: {
          checkout: nexiStoppedSuite,
          "instant-navigation": { ...navigation, status: "failed" },
        },
      },
      ["instant-navigation ended as failed"],
    ],
    "a failed cleanup": [{ status: "failed" }, ["checkout ended as failed"]],
    "a failed test and a suite that never started": [
      {
        suites: {
          checkout: suiteReport({ a: "failed", b: "nexi-sandbox" }),
          "instant-navigation": { status: "missing", tests: [] },
        },
      },
      ["a", "instant-navigation ended as missing"],
    ],
    "an unfinished attempt": [
      { outcome: "cancelled" },
      ["the attempt did not finish"],
    ],
    "a runner that failed on its own": [
      { checkout: { a: "passed", b: "passed" } },
      ["the runner failed"],
    ],
    "a pass that does not add up": [
      { outcome: "success" },
      ["tests are still pending"],
    ],
    // Its test already shows it, so its suite is not listed as well.
    "only a failed test": [
      { checkout: { ...onlyNexiStopped.checkout, a: "failed" } },
      ["a"],
    ],
    "nothing but Nexi's failure": [{}, []],
  };
  for (const [name, [change, ours]] of Object.entries(histories)) {
    test(`keep ${name} in the summary of a later pass`, async () => {
      await runAttempt({ ...onlyNexiStopped, ...change });
      const second = await runAttempt({
        attempt: 2,
        checkout: { a: "passed", b: "passed", c: "skipped" },
        navigation: { n: "passed" },
        outcome: "success",
      });
      expect(second.exitCode).toBe(0);
      expect(history(second).filter((row) => row.startsWith("1 ours"))).toEqual(
        ours.map((subject) => `1 ours: \`${subject}\``)
      );
    });
  }

  const passes = {
    checkout: { a: "passed", b: "passed", c: "skipped" },
    navigation: { n: "passed" },
    outcome: "success",
  } as const satisfies Omit<Attempt, "attempt">;
  const testFailed = {
    ...onlyNexiStopped,
    checkout: { ...onlyNexiStopped.checkout, a: "failed" },
  } as const satisfies Attempt;
  // Each ends with an attempt that passes. `undefined` is an attempt that
  // failed before this script ran.
  const endings: Readonly<
    Record<
      string,
      [readonly (Omit<Attempt, "attempt"> | undefined)[], string[]]
    >
  > = {
    "the tests of one never started": [
      [onlyNexiStopped, { outcome: "skipped" }],
      ["1 Nexi: `b`", "2 unknown"],
    ],
    "one failed before this script ran": [
      [testFailed, undefined],
      ["1 unknown", "2 unknown"],
    ],
    "one passed its tests but failed afterwards": [
      [testFailed, passes],
      ["1 unknown", "2 unknown"],
    ],
    "the commit is older than the report": [
      [{ outcome: "failure" }, { outcome: "failure" }],
      ["1 unknown", "2 unknown"],
    ],
    "all were recorded": [
      [testFailed, onlyNexiStopped],
      ["1 Nexi: `b`", "1 ours: `a`", "2 Nexi: `b`"],
    ],
  };
  for (const [name, [attempts, rows]] of Object.entries(endings)) {
    test(`do not hide an earlier attempt when ${name}`, async () => {
      for (const [index, attempt] of attempts.entries())
        if (attempt) await runAttempt({ ...attempt, attempt: index + 1 });
      const third = await runAttempt({ ...passes, attempt: 3 });
      expect(third.exitCode).toBe(0);
      expect(history(third).sort()).toEqual(rows);
    });
  }

  test("name every earlier attempt after all jobs were re-run", async () => {
    await runAttempt(testFailed);
    const second = await runAttempt({
      ...passes,
      attempt: 2,
      resolvedAttempt: 2,
    });
    expect(history(second)).toEqual(["1 unknown"]);
  });

  const others: Readonly<Record<string, Partial<Attempt>>> = {
    commit: { env: { TARGET_SHA: "b".repeat(40) } },
    preview: { env: { WORKSPACE_E2E_BASE_URL: "https://two.vercel.app" } },
    "backend revision": { env: { BACKEND_PREVIEW_REVISION: "revision-2" } },
    selection: { env: { TARGET_FLOWS: "payments,discounts" } },
    "payment provider mode": {
      env: { WORKSPACE_E2E_PAYMENT_PROVIDER: "fallback" },
    },
    "workflow commit": { env: { GITHUB_WORKFLOW_SHA: "e".repeat(40) } },
    run: { runId: "901" },
    "target resolution, after all jobs were re-run": { resolvedAttempt: 2 },
  };
  for (const [name, change] of Object.entries(others)) {
    test(`do not count for another ${name}`, async () => {
      await runAttempt(onlyNexiStopped);
      const second = await runAttempt({
        ...onlyNexiStopped,
        ...change,
        attempt: 2,
      });
      expect(settledTests(second)).toEqual([]);
    });
  }

  test("count only from the attempt just before", async () => {
    await runAttempt(onlyNexiStopped);
    expect(
      settledTests(await runAttempt({ ...onlyNexiStopped, attempt: 3 }))
    ).toEqual([]);
  });

  test("survive an attempt whose tests never started", async () => {
    await runAttempt(onlyNexiStopped);
    await runAttempt({ attempt: 2, outcome: "skipped" });
    expect(
      settledTests(
        await runAttempt({
          attempt: 3,
          checkout: { b: "passed", c: "skipped" },
          outcome: "success",
        })
      )
    ).toEqual(["a", "n"]);
  });
});

describe("a run that exits successfully", () => {
  test("fails while a selected test has not passed", async () => {
    const claimed = await runAttempt({
      ...onlyNexiStopped,
      outcome: "success",
    });
    expect(claimed.exitCode).not.toBe(0);
  });

  test("fails when a later attempt leaves out a test that has not passed", async () => {
    await runAttempt({
      ...onlyNexiStopped,
      checkout: { a: "passed", b: "nexi-sandbox", c: "nexi-sandbox" },
    });
    const second = await runAttempt({
      attempt: 2,
      checkout: { b: "passed" },
      outcome: "success",
    });
    expect(second.exitCode).not.toBe(0);
  });

  test("fails without a report once earlier results were left out", async () => {
    await runAttempt(onlyNexiStopped);
    const second = await runAttempt({ attempt: 2, outcome: "success" });
    expect(second.exitCode).not.toBe(0);

    const third = await runAttempt({ ...onlyNexiStopped, attempt: 3 });
    expect(settledTests(third)).toEqual([]);
    expect(history(third).slice(0, 2)).toEqual(["1 Nexi: `b`", "2 unknown"]);
  });

  test("passes for a head that predates the report and ran everything", async () => {
    await runAttempt({ attempt: 1, outcome: "failure" });
    const run = await runAttempt({ attempt: 2, outcome: "success" });
    expect(run.exitCode).toBe(0);
    expect(history(run)).toEqual(["1 unknown"]);
  });
});

test("Playwright goes on after a Nexi failure, stops at any other, and reruns only what is left", async () => {
  // Inside the app so the synthetic tests load the real modules.
  const directory = join(appDir, "e2e-artifacts", `progress-${process.pid}`);
  await mkdir(directory, { recursive: true });
  const moduleUrl = (path: string) =>
    JSON.stringify(pathToFileURL(resolve(appDir, path)).href);
  await writeFile(
    join(directory, "cases.pw.ts"),
    `import { test } from "@playwright/test";
import { continueAfterNexiSandboxFailure } from ${moduleUrl("e2e/checkout/nexi-sandbox-failure.ts")};
import { workspaceE2EError } from ${moduleUrl("e2e/errors.ts")};
const mode = process.env.SYNTHETIC_MODE;
test.describe("pool", () => {
  test("first", () => {});
  test("nexi", () => continueAfterNexiSandboxFailure(test.info(), async () => {
    if (mode === "nexi-and-cleanup") {
      const original = workspaceE2EError("stopped", { diagnosticCode: "nexi_hosted_return_provider_error_page" });
      throw workspaceE2EError("case failed and its cleanup failed", {
        cause: original,
        cleanupFailure: new Error("cleanup failed"),
        diagnosticCode: "nexi_hosted_return_provider_error_page",
      });
    }
    if (mode !== "recovered") throw workspaceE2EError("stopped", { diagnosticCode: "nexi_hosted_return_provider_error_page" });
  }));
  test("cancelled order", () => continueAfterNexiSandboxFailure(test.info(), async () => {
    if (mode === "blocked") throw workspaceE2EError("stopped", { diagnosticCode: "nexi_order_lookup_unavailable" });
  }));
  test("after nexi", () => continueAfterNexiSandboxFailure(test.info(), async () => {
    if (mode === "broken") throw workspaceE2EError("ours", { diagnosticCode: "nexi_webhook_internal_error" });
  }));
  test("off here", () => { test.skip(true, "feature off"); });
  test("last", () => {});
});
`
  );
  await writeFile(
    join(directory, "lifecycle.pw.ts"),
    `import { test } from "@playwright/test";
test("lifecycle", () => {});
`
  );
  await writeFile(
    join(directory, "ordered.pw.ts"),
    `import { test } from "@playwright/test";
test("one", () => {});
test("two", () => {});
`
  );
  await writeFile(
    join(directory, "playwright.config.ts"),
    `import { defineConfig } from "@playwright/test";
export default defineConfig({
  fullyParallel: true,
  maxFailures: 1,
  outputDir: "./output",
  reporter: [
    ["line"],
    [${JSON.stringify(resolve(appDir, "e2e/playwright-run-report.ts"))}, { independentProjects: ["cases"], suite: "checkout" }],
    [${JSON.stringify(resolve(appDir, "e2e/playwright-github-summary.ts"))}, { outputFile: process.env.SYNTHETIC_SUMMARY, title: "Synthetic" }],
  ],
  projects: [
    { name: "setup", teardown: "cleanup", testMatch: "lifecycle.pw.ts" },
    { name: "cases", dependencies: ["setup"], testMatch: "cases.pw.ts" },
    { name: "ordered", dependencies: ["setup"], testMatch: "ordered.pw.ts" },
    { name: "cleanup", testMatch: "lifecycle.pw.ts" },
  ],
  workers: 1,
});
`
  );
  // Playwright refuses to run inside what looks like a Jest worker.
  const { JEST_WORKER_ID: _, ...playwrightEnv } = process.env;
  const run = async (mode: string, settled: readonly string[] = []) => {
    await clearWorkspaceE2ESuiteReports();
    const list = join(directory, "settled.txt");
    const summaryPath = join(directory, "summary.md");
    await writeFile(summaryPath, "");
    await writeFile(list, `${settled.join("\n")}\n`);
    const result = await runCommand(
      [
        "bunx",
        "playwright",
        "test",
        "--config",
        join(directory, "playwright.config.ts"),
        ...(settled.length > 0 ? ["--test-list-invert", list] : []),
      ],
      {
        cwd: appDir,
        env: {
          ...playwrightEnv,
          SYNTHETIC_MODE: mode,
          SYNTHETIC_SUMMARY: summaryPath,
        },
        timeoutMs: 60_000,
      }
    );
    const report = await readWorkspaceE2ESuiteReport("checkout");
    return {
      codes: Object.fromEntries(
        (report?.tests ?? []).flatMap(({ code, id }) =>
          code ? [[id, code]] : []
        )
      ),
      exitCode: result.exitCode,
      groups: [
        ...new Set((report?.tests ?? []).flatMap(({ group }) => group ?? [])),
      ],
      outcomes: Object.fromEntries(
        (report?.tests ?? []).map(({ id, outcome }) => [id, outcome])
      ),
      status: report?.status,
      summary: await readFile(summaryPath, "utf8"),
      summarySaysPassed: /\*\*Status:\*\* passed/.test(
        await readFile(summaryPath, "utf8")
      ),
    };
  };
  const id = (title: string) => `[cases] › cases.pw.ts › pool › ${title}`;

  try {
    const blocked = await run("blocked");
    expect(blocked).toMatchObject({
      codes: {
        [id("nexi")]: "nexi_hosted_return_provider_error_page",
        [id("cancelled order")]: "nexi_order_lookup_unavailable",
      },
      exitCode: 0,
      groups: ["[ordered] › ordered.pw.ts"],
      outcomes: {
        [id("first")]: "passed",
        [id("nexi")]: "nexi-sandbox",
        [id("cancelled order")]: "nexi-sandbox",
        [id("after nexi")]: "passed",
        [id("off here")]: "skipped",
        [id("last")]: "passed",
        "[ordered] › ordered.pw.ts › one": "passed",
        "[ordered] › ordered.pw.ts › two": "passed",
      },
      status: "passed",
      summarySaysPassed: false,
    });

    const recovered = await run(
      "recovered",
      Object.entries(blocked.outcomes)
        .filter(([, outcome]) => outcome !== "nexi-sandbox")
        .map(([test]) => test)
    );
    expect(recovered.outcomes).toEqual({
      [id("nexi")]: "passed",
      [id("cancelled order")]: "passed",
    });
    expect(recovered.summarySaysPassed).toBe(true);

    const broken = await run("broken");
    expect(broken.exitCode).not.toBe(0);
    expect(broken.status).toBe("failed");
    expect(broken.outcomes[id("after nexi")]).toBe("failed");
    expect(broken.outcomes[id("last")]).toBe("not-run");

    const nexiAndCleanup = await run("nexi-and-cleanup");
    expect(nexiAndCleanup.exitCode).not.toBe(0);
    expect(nexiAndCleanup.status).toBe("failed");
    expect(nexiAndCleanup.outcomes[id("nexi")]).toBe("failed");
    expect(nexiAndCleanup.codes[id("nexi")]).toBe(
      "nexi_hosted_return_provider_error_page"
    );
    expect(nexiAndCleanup.summary).toContain("1 failed");
    expect(nexiAndCleanup.summary).not.toContain("stopped by the Nexi sandbox");
  } finally {
    await rm(directory, { force: true, recursive: true });
    await clearWorkspaceE2ESuiteReports();
  }
}, 120_000);

describe("the launcher", () => {
  const passed = suiteReport({ a: "passed" });
  const nexiStopped = suiteReport({ a: "passed", b: "nexi-sandbox" });

  // `bunx playwright` stands in for both suites: it leaves the given report,
  // as the reporter would, and exits with the given code.
  const launch = async (
    suites: Readonly<
      Record<
        "checkout" | "instant-navigation",
        {
          readonly exitCode: number;
          readonly report?: WorkspaceE2ESuiteReport;
        }
      >
    >
  ) => {
    const directory = await mkdtemp(join(root, "launcher-"));
    const fakeBin = join(directory, "bin");
    await mkdir(fakeBin);
    const reports = join(appDir, "e2e-artifacts", "run-report");
    const branch = (suite: keyof typeof suites) => {
      const { exitCode, report } = suites[suite];
      return `${report ? `mkdir -p '${reports}'; cp '${join(directory, `${suite}.json`)}' '${reports}/${suite}.json'; ` : ""}exit ${exitCode}`;
    };
    for (const suite of ["checkout", "instant-navigation"] as const) {
      const { report } = suites[suite];
      if (report)
        await writeFile(
          join(directory, `${suite}.json`),
          JSON.stringify(report)
        );
    }
    await writeFile(
      join(fakeBin, "bunx"),
      `#!/usr/bin/env bash
case "$*" in
  *playwright.e2e.config.ts*) ${branch("checkout")} ;;
  *playwright.instant-navigation.config.ts*) ${branch("instant-navigation")} ;;
esac
exit 9
`
    );
    await chmod(join(fakeBin, "bunx"), 0o755);
    await writeFile(
      join(directory, "settled.json"),
      JSON.stringify({ suites: {}, version: 1 })
    );
    try {
      const result = await runCommand(
        [
          process.execPath,
          "--no-env-file",
          join(appDir, "scripts/workspace-e2e.ts"),
        ],
        {
          cwd: appDir,
          env: {
            ...validE2ERuntimeEnvironment,
            HOME: directory,
            PATH: `${fakeBin}:${process.env.PATH}`,
            TMPDIR: directory,
            WORKSPACE_E2E_PROGRESS_DIR: directory,
          },
          timeoutMs: 60_000,
        }
      );
      const reportFile = Bun.file(join(directory, "report.json"));
      expect(await reportFile.exists(), result.stderr).toBe(true);
      const { suites: reported } = await reportFile.json();
      return { exitCode: result.exitCode, reported };
    } finally {
      await clearWorkspaceE2ESuiteReports();
    }
  };

  test("fails for a case Nexi stopped although Playwright passed", async () => {
    const run = await launch({
      checkout: { exitCode: 0, report: nexiStopped },
      "instant-navigation": { exitCode: 0, report: passed },
    });
    expect(run.exitCode).not.toBe(0);
    expect(run.reported).toEqual({
      checkout: nexiStopped,
      "instant-navigation": passed,
    });
  }, 90_000);

  test("passes when both suites passed", async () => {
    const run = await launch({
      checkout: { exitCode: 0, report: passed },
      "instant-navigation": { exitCode: 0, report: passed },
    });
    expect(run.exitCode).toBe(0);
  }, 90_000);

  const brokenSuites = {
    "never started a test": { exitCode: 1 },
    "left no report although it exited cleanly": { exitCode: 0 },
    "exited with an error after its tests passed": {
      exitCode: 1,
      report: passed,
    },
  } as const;
  for (const [name, navigation] of Object.entries(brokenSuites)) {
    test(`does not blame Nexi alone when the other suite ${name}`, async () => {
      const { exitCode, reported } = await launch({
        checkout: { exitCode: 0, report: nexiStopped },
        "instant-navigation": navigation,
      });
      expect(exitCode).not.toBe(0);
      expect(reported["instant-navigation"].status).not.toBe("passed");

      const recorded = await runAttempt({
        attempt: 1,
        outcome: "failure",
        suites: reported,
      });
      expect(recorded.output).toContain("NOT RESUMABLE");
      expect(
        settledTests(await runAttempt({ ...onlyNexiStopped, attempt: 2 }))
      ).toEqual([]);
    }, 90_000);
  }
});
