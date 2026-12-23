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
  readonly attempt: number;
  readonly checkout?: Tests;
  readonly env?: Readonly<Record<string, string>>;
  readonly navigation?: Tests;
  readonly outcome: "cancelled" | "failure" | "skipped" | "success";
  readonly resolvedAttempt?: number;
  readonly runId?: string;
  readonly status?: string;
};

const suiteReport = (
  tests: Tests,
  status = Object.values(tests).some((outcome) => outcome === "failed")
    ? "failed"
    : "passed"
): WorkspaceE2ESuiteReport => ({
  status,
  tests: Object.entries(tests).map(([id, outcome]) =>
    outcome === "nexi-sandbox"
      ? { code: "nexi_hosted_continue_provider_error_page", id, outcome }
      : { id, outcome }
  ),
});

const runAttempt = async ({
  attempt,
  checkout,
  env = {},
  navigation,
  outcome,
  resolvedAttempt = 1,
  runId = "900",
  status,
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
      ...(checkout && { checkout: suiteReport(checkout, status) }),
      ...(navigation && { "instant-navigation": suiteReport(navigation) }),
    });
  }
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
      checkout: { b: "nexi-sandbox" },
      outcome: "failure",
    });
    expect(second.settled).toEqual({
      checkout: { complete: false, tests: ["a", "c"] },
      "instant-navigation": { complete: true, tests: ["n"] },
    });

    const third = await runAttempt({
      attempt: 3,
      checkout: { b: "passed" },
      outcome: "success",
    });
    expect(third.exitCode).toBe(0);
    // The summary keeps every Nexi failure and each pass's own attempt.
    expect(third.summary).toContain(
      "| 1 | Nexi sandbox (`nexi_hosted_continue_provider_error_page`) | `b` |"
    );
    expect(third.summary).toContain("| 2 | Nexi sandbox");
    expect(third.summary).toContain("Passed in attempt 1 (2)");
    expect(third.summary).toContain("Passed in attempt 3 (1)");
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
    expect(third.summary).toContain("| 2 | **Not Nexi's** | `b` |");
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
          checkout: { b: "passed" },
          outcome: "success",
        })
      )
    ).toEqual(["a", "c", "n"]);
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
  });

  test("passes for a head that predates the report and ran everything", async () => {
    const run = await runAttempt({ attempt: 1, outcome: "success" });
    expect(run.exitCode).toBe(0);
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
    if (mode !== "recovered") throw workspaceE2EError("stopped", { diagnosticCode: "nexi_hosted_return_provider_error_page" });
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
    join(directory, "playwright.config.ts"),
    `import { defineConfig } from "@playwright/test";
export default defineConfig({
  fullyParallel: true,
  maxFailures: 1,
  outputDir: "./output",
  reporter: [["line"], [${JSON.stringify(resolve(appDir, "e2e/playwright-run-report.ts"))}, { suite: "checkout" }]],
  projects: [
    { name: "setup", teardown: "cleanup", testMatch: "lifecycle.pw.ts" },
    { name: "cases", dependencies: ["setup"], testMatch: "cases.pw.ts" },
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
        env: { ...playwrightEnv, SYNTHETIC_MODE: mode },
        timeoutMs: 60_000,
      }
    );
    const report = await readWorkspaceE2ESuiteReport("checkout");
    return {
      exitCode: result.exitCode,
      outcomes: Object.fromEntries(
        (report?.tests ?? []).map(({ id, outcome }) => [id, outcome])
      ),
      status: report?.status,
    };
  };
  const id = (title: string) => `[cases] › cases.pw.ts › pool › ${title}`;

  try {
    const blocked = await run("blocked");
    expect(blocked).toEqual({
      exitCode: 0,
      outcomes: {
        [id("first")]: "passed",
        [id("nexi")]: "nexi-sandbox",
        [id("after nexi")]: "passed",
        [id("off here")]: "skipped",
        [id("last")]: "passed",
      },
      status: "passed",
    });

    const recovered = await run(
      "recovered",
      Object.entries(blocked.outcomes)
        .filter(([, outcome]) => outcome !== "nexi-sandbox")
        .map(([test]) => test)
    );
    expect(recovered.outcomes).toEqual({ [id("nexi")]: "passed" });

    const broken = await run("broken");
    expect(broken.exitCode).not.toBe(0);
    expect(broken.status).toBe("failed");
    expect(broken.outcomes[id("after nexi")]).toBe("failed");
    expect(broken.outcomes[id("last")]).toBe("not-run");
  } finally {
    await rm(directory, { force: true, recursive: true });
    await clearWorkspaceE2ESuiteReports();
  }
}, 120_000);
