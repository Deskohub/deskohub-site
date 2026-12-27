import { appendFile } from "node:fs/promises";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
} from "@playwright/test/reporter";
import { nexiSandboxFailureAnnotation } from "./checkout/nexi-sandbox-failure";

type GitHubSummaryReporterOptions = {
  readonly outputFile?: string;
  readonly title: string;
};

export const formatPlaywrightGitHubSummary = (
  title: string,
  suite: Suite,
  result: FullResult
) => {
  const counts = { expected: 0, flaky: 0, skipped: 0, unexpected: 0 };
  let stoppedByNexi = 0;
  for (const test of suite.allTests()) {
    if (
      test.outcome() === "skipped" &&
      test.annotations.some(({ type }) => type === nexiSandboxFailureAnnotation)
    )
      stoppedByNexi++;
    else counts[test.outcome()]++;
  }
  // Playwright calls these tests skipped and so passes the suite, but the run
  // fails for them.
  const status =
    stoppedByNexi > 0 && result.status === "passed"
      ? "stopped by the Nexi sandbox"
      : result.status;

  return [
    `## ${title}`,
    "",
    `**Status:** ${status}`,
    "",
    `${counts.expected} passed · ${counts.unexpected} failed · ${counts.flaky} flaky · ${counts.skipped} skipped${stoppedByNexi > 0 ? ` · ${stoppedByNexi} stopped by the Nexi sandbox, not passed` : ""}`,
    "",
    `**Duration:** ${(result.duration / 1000).toFixed(1)}s`,
    "",
  ].join("\n");
};

export default class GitHubSummaryReporter implements Reporter {
  private suite?: Suite;

  constructor(private readonly options: GitHubSummaryReporterOptions) {}

  onBegin(_config: FullConfig, suite: Suite) {
    this.suite = suite;
  }

  async onEnd(result: FullResult) {
    if (!this.options.outputFile || !this.suite) return;
    await appendFile(
      this.options.outputFile,
      formatPlaywrightGitHubSummary(this.options.title, this.suite, result)
    );
  }

  printsToStdio() {
    return false;
  }
}
