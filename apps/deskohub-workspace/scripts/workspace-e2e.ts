import "../shared/polyfills/temporal";

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer } from "effect";
import {
  makeWorkspaceE2EEnvironment,
  nightlyCasesEnabled,
  toPlaywrightEnvironment,
  workspaceE2EFlowSelection,
} from "../e2e/e2e-env";
import { formatWorkspaceE2EFailure, workspaceE2EError } from "../e2e/errors";
import {
  selectedWorkspaceE2ECheckoutProjects,
  selectedWorkspaceE2EInstantNavigationPlan,
} from "../e2e/flows";
import { hasWorkspaceE2ERunContext } from "../e2e/playwright-checkout/run-context";
import {
  runWorkspacePlaywrightSuites,
  type WorkspacePlaywrightSuitesResult,
  workspacePlaywrightProcessEnvironment,
} from "../e2e/playwright-runner";
import {
  clearWorkspaceE2ESuiteReports,
  readWorkspaceE2ESettledSuites,
  readWorkspaceE2ESuiteReport,
  type WorkspaceE2ESuiteName,
  type WorkspaceE2ESuiteReport,
  writeWorkspaceE2ERunReport,
} from "../e2e/run-report";
import { workspaceDir } from "../e2e/runtime";
import {
  E2ERunContextService,
  E2ETelemetryService,
  makeE2ERunContext,
} from "../e2e/services/telemetry";
import {
  makeE2ETelemetryRuntime,
  runE2EEffect,
} from "../e2e/telemetry-runtime";

const environment = makeWorkspaceE2EEnvironment();
const runContext = makeE2ERunContext(environment);
const telemetry = makeE2ETelemetryRuntime(environment);
const telemetryServiceLayer = E2ETelemetryService.Default.pipe(
  Layer.provide(E2ERunContextService.layerValue(runContext))
);
const playwrightEnvironment = toPlaywrightEnvironment(environment);
const flowSelection = workspaceE2EFlowSelection(environment);
const checkoutProjects = selectedWorkspaceE2ECheckoutProjects(flowSelection, {
  includeNightlyCases: nightlyCasesEnabled(environment),
});
const instantNavigationPlan =
  selectedWorkspaceE2EInstantNavigationPlan(flowSelection);
const progressDirectory = environment.WORKSPACE_E2E_PROGRESS_DIR;
const settledSuites = await readWorkspaceE2ESettledSuites(progressDirectory);
const runCheckoutSuite =
  !settledSuites.checkout?.complete &&
  (checkoutProjects === undefined || checkoutProjects.length > 0);
const runInstantNavigationSuite =
  !settledSuites["instant-navigation"]?.complete &&
  (instantNavigationPlan.projects === undefined ||
    instantNavigationPlan.projects.length > 0);
await clearWorkspaceE2ESuiteReports();
// Leaves out the tests that passed in an earlier attempt of this run.
const settledTestFlags = async (suite: WorkspaceE2ESuiteName) => {
  const tests = settledSuites[suite]?.tests ?? [];
  if (!progressDirectory || tests.length === 0) return [];
  const path = join(progressDirectory, `${suite}-settled-tests.txt`);
  await writeFile(path, `${tests.join("\n")}\n`);
  return ["--test-list-invert", path];
};
const [checkoutSettledFlags, instantNavigationSettledFlags] = await Promise.all(
  [settledTestFlags("checkout"), settledTestFlags("instant-navigation")]
);
// Every suite that started gets a report, so that one which broke before it ran
// a test, or failed after its last one, can't go unnoticed beside a Nexi
// failure in the other.
const readStartedSuite = async (
  suite: WorkspaceE2ESuiteName,
  exitedCleanly: boolean
): Promise<WorkspaceE2ESuiteReport> => {
  const report = await readWorkspaceE2ESuiteReport(suite);
  if (!report) return { status: "missing", tests: [] };
  return exitedCleanly || report.status !== "passed"
    ? report
    : { ...report, status: "failed" };
};
// Playwright passes a suite whose only failures are the Nexi sandbox's, so
// the run fails here for them, and for a suite that reported nothing.
const reportRun = ({
  checkout,
  instantNavigation,
}: WorkspacePlaywrightSuitesResult) =>
  Effect.promise(async () => {
    const suites = {
      ...(runCheckoutSuite && {
        checkout: await readStartedSuite(
          "checkout",
          checkout.status === "fulfilled" && checkout.value.suiteExitCode === 0
        ),
      }),
      ...(runInstantNavigationSuite && {
        "instant-navigation": await readStartedSuite(
          "instant-navigation",
          instantNavigation.status === "fulfilled" &&
            instantNavigation.value === 0
        ),
      }),
    };
    if (progressDirectory) {
      await writeWorkspaceE2ERunReport(progressDirectory, suites);
    }
    const reports = Object.values(suites);
    return {
      missingReport: reports.some(({ status }) => status === "missing"),
      nexiFailures: reports.flatMap(({ tests }) =>
        tests.filter(({ outcome }) => outcome === "nexi-sandbox")
      ),
    };
  });
const projectFlags = (projects: readonly string[] | undefined) =>
  projects ? projects.flatMap((project) => ["--project", project]) : [];
const toInstantNavigationError = (
  instantNavigation: PromiseSettledResult<number>
) => {
  if (instantNavigation.status === "rejected") {
    return workspaceE2EError(
      "Could not launch Playwright instant navigation E2E",
      {
        cause: instantNavigation.reason,
        operation: "launch Playwright instant navigation E2E",
      }
    );
  }
  if (instantNavigation.value === 0) return undefined;
  return workspaceE2EError(
    `Playwright instant navigation E2E exited with ${instantNavigation.value}`,
    { operation: "run Playwright instant navigation E2E" }
  );
};
const runPlaywright = Effect.gen(function* () {
  const e2eTelemetry = yield* E2ETelemetryService;
  yield* e2eTelemetry.traceRun(
    Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      const spawnPlaywright = (
        config: string,
        options: readonly string[] = []
      ) =>
        Bun.spawn(
          ["bunx", "playwright", "test", "--config", config, ...options],
          {
            cwd: workspaceDir,
            env: workspacePlaywrightProcessEnvironment({
              config,
              environment: {
                ...playwrightEnvironment,
                WORKSPACE_E2E_RUN_CONTEXT: JSON.stringify(runContext),
                WORKSPACE_E2E_TRACE_PARENT: `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`,
              },
            }),
            stderr: "inherit",
            stdin: "inherit",
            stdout: "inherit",
          }
        ).exited;
      // Read-only instant navigation runs beside the checkout graph instead
      // of gating its setup phase; both always target the remote preview.
      if (!runCheckoutSuite && !runInstantNavigationSuite) {
        return;
      }
      const suites = yield* Effect.promise(() =>
        runWorkspacePlaywrightSuites({
          checkout: (invocation) => {
            if (!runCheckoutSuite) return Promise.resolve(0);
            return spawnPlaywright(
              "playwright.e2e.config.ts",
              invocation === "failure-cleanup"
                ? [
                    "--project=checkout-cleanup",
                    "--no-deps",
                    `--output=e2e-artifacts/checkout-cleanup-recovery-${randomUUID()}`,
                  ]
                : [...projectFlags(checkoutProjects), ...checkoutSettledFlags]
            );
          },
          hasCheckoutRunContext: runCheckoutSuite
            ? hasWorkspaceE2ERunContext
            : () => Promise.resolve(false),
          instantNavigation: () =>
            runInstantNavigationSuite
              ? spawnPlaywright("playwright.instant-navigation.config.ts", [
                  ...projectFlags(instantNavigationPlan.projects),
                  ...instantNavigationSettledFlags,
                ])
              : Promise.resolve(0),
        })
      );
      const { checkout, instantNavigation } = suites;
      const { missingReport, nexiFailures } = yield* reportRun(suites);
      const instantNavigationError =
        toInstantNavigationError(instantNavigation);
      // The checkout outcome is reported first; an instant navigation
      // failure is logged beside it rather than replacing it.
      const reportInstantNavigationFailure = () => {
        if (instantNavigationError) {
          process.stderr.write(
            `${formatWorkspaceE2EFailure(instantNavigationError)}\n`
          );
        }
      };
      if (checkout.status === "rejected") {
        reportInstantNavigationFailure();
        return yield* workspaceE2EError("Could not launch Playwright E2E", {
          cause: checkout.reason,
          operation: "launch Playwright checkout E2E",
        });
      }
      const result = checkout.value;
      if (result.cleanupSkippedWithoutRunContext) {
        process.stderr.write(
          "Workspace E2E cleanup-only project skipped: the main suite failed before setup recorded its run context, so it leased and seeded nothing.\n"
        );
      } else if (result.cleanupCouldNotStart) {
        process.stderr.write(
          "Workspace E2E cleanup-only project could not start after the main suite failed.\n"
        );
      } else if (
        result.cleanupExitCode !== undefined &&
        result.cleanupExitCode !== 0
      ) {
        process.stderr.write(
          `Workspace E2E cleanup-only project exited with ${result.cleanupExitCode} after the main suite failed.\n`
        );
      }
      if (result.suiteExitCode !== 0) {
        reportInstantNavigationFailure();
        return yield* workspaceE2EError(
          `Playwright checkout E2E exited with ${result.suiteExitCode}`,
          { operation: "run Playwright checkout E2E" }
        );
      }
      if (instantNavigationError) return yield* instantNavigationError;
      if (missingReport) {
        return yield* workspaceE2EError("Playwright E2E reported no tests", {
          operation: "read the Playwright E2E report",
        });
      }
      if (nexiFailures.length > 0) {
        return yield* workspaceE2EError(
          `The Nexi sandbox stopped ${nexiFailures.length} cases that have not passed: ${nexiFailures.map(({ code, id }) => `${id} (${code})`).join("; ")}`,
          { operation: "run Playwright checkout E2E" }
        );
      }
    })
  );
}).pipe(Effect.provide(telemetryServiceLayer));
const exit = await runE2EEffect(runPlaywright, telemetry);

if (Exit.isFailure(exit)) {
  process.stderr.write(
    `${formatWorkspaceE2EFailure(Cause.squash(exit.cause))}\n`
  );
  process.exit(1);
}
