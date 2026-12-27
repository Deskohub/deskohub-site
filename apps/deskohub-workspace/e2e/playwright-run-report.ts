import { relative, sep } from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
} from "@playwright/test/reporter";
import { nexiSandboxFailureAnnotation } from "./checkout/nexi-sandbox-failure";
import {
  type WorkspaceE2ESuiteName,
  type WorkspaceE2ESuiteReport,
  writeWorkspaceE2ESuiteReport,
} from "./run-report";

type RunReportReporterOptions = {
  /**
   * Projects whose tests don't depend on each other. In any other project, the
   * tests of one file count as ordered and only ever run again together.
   */
  readonly independentProjects?: readonly string[];
  readonly suite: WorkspaceE2ESuiteName;
};

/**
 * Records what every selected test did. Setup and teardown projects run in
 * each attempt that needs them, so they are not tests a later attempt could
 * leave out; their failure shows in the suite's status.
 */
export default class RunReportReporter implements Reporter {
  private config?: FullConfig;
  private suite?: Suite;

  constructor(private readonly options: RunReportReporterOptions) {}

  onBegin(config: FullConfig, suite: Suite) {
    this.config = config;
    this.suite = suite;
  }

  async onEnd(result: FullResult) {
    if (!this.config || !this.suite) return;
    const { projects, rootDir } = this.config;
    const independentProjects = new Set(this.options.independentProjects);
    const lifecycleProjects = new Set(
      projects.flatMap(({ dependencies, teardown }) => [
        ...dependencies,
        ...(teardown ? [teardown] : []),
      ])
    );
    const tests = this.suite
      .allTests()
      .filter(
        (test) => !lifecycleProjects.has(test.parent.project()?.name ?? "")
      )
      .map((test) => toReportedTest(rootDir, independentProjects, test));
    // The cleanup-only recovery run must not replace the suite's own report.
    if (tests.length === 0) return;
    await writeWorkspaceE2ESuiteReport(this.options.suite, {
      status: result.status,
      tests,
    });
  }

  printsToStdio() {
    return false;
  }
}

const toReportedTest = (
  rootDir: string,
  independentProjects: ReadonlySet<string>,
  test: TestCase
): WorkspaceE2ESuiteReport["tests"][number] => {
  const [, project = "", , ...titles] = test.titlePath();
  const file = relative(rootDir, test.location.file).split(sep).join("/");
  const group = [`[${project}]`, file].join(" › ");
  const id = [group, ...titles].join(" › ");
  const nexiFailure = test.annotations.find(
    ({ type }) => type === nexiSandboxFailureAnnotation
  );
  const outcome = readOutcome(test, nexiFailure !== undefined);
  return {
    ...(nexiFailure?.description &&
    (outcome === "nexi-sandbox" || outcome === "failed")
      ? { code: nexiFailure.description }
      : {}),
    ...(independentProjects.has(project) ? {} : { group }),
    id,
    outcome,
  };
};

const readOutcome = (test: TestCase, nexiFailure: boolean) => {
  // Playwright also calls a test it never started or interrupted "skipped".
  if (
    test.results.length === 0 ||
    test.results.some(({ status }) => status === "interrupted")
  ) {
    return "not-run";
  }
  switch (test.outcome()) {
    case "expected":
      return "passed";
    case "skipped":
      return nexiFailure ? "nexi-sandbox" : "skipped";
    default:
      return "failed";
  }
};
