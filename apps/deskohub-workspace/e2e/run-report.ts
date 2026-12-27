import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Option, Schema } from "effect";
import { workspaceDir, writeJsonAtomically } from "./runtime";

/** The Playwright processes of one run, as its report names them. */
export type WorkspaceE2ESuiteName = "checkout" | "instant-navigation";

const formatVersion = 1;

const suiteReportSchema = Schema.Struct({
  /**
   * Playwright's own verdict, which a Nexi sandbox failure does not fail. The
   * launcher replaces it when the process failed or left no report.
   */
  status: Schema.String,
  tests: Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      /** Tests that depend on their order share a group and run together. */
      group: Schema.optionalKey(Schema.String),
      /** The test's line in a Playwright `--test-list` file. */
      id: Schema.String,
      outcome: Schema.Literals([
        "failed",
        "nexi-sandbox",
        "not-run",
        "passed",
        "skipped",
      ]),
    })
  ),
});
export type WorkspaceE2ESuiteReport = typeof suiteReportSchema.Type;

const settledTestsSchema = Schema.Struct({
  suites: Schema.Record(
    Schema.String,
    Schema.Struct({
      /** Nothing is left to run in this suite. */
      complete: Schema.Boolean,
      tests: Schema.Array(Schema.String),
    })
  ),
  version: Schema.Literal(formatVersion),
});
export type WorkspaceE2ESettledSuites =
  (typeof settledTestsSchema.Type)["suites"];

const decodeSuiteReport = Schema.decodeOption(
  Schema.fromJsonString(suiteReportSchema)
);
const decodeSettledTests = Schema.decodeSync(
  Schema.fromJsonString(settledTestsSchema)
);

const suiteReportPath = (suite: WorkspaceE2ESuiteName) =>
  resolve(workspaceDir, "e2e-artifacts", "run-report", `${suite}.json`);

export const clearWorkspaceE2ESuiteReports = () =>
  rm(resolve(suiteReportPath("checkout"), ".."), {
    force: true,
    recursive: true,
  });

export const writeWorkspaceE2ESuiteReport = (
  suite: WorkspaceE2ESuiteName,
  report: WorkspaceE2ESuiteReport
) => writeJsonAtomically(suiteReportPath(suite), report);

export const readWorkspaceE2ESuiteReport = async (
  suite: WorkspaceE2ESuiteName
): Promise<WorkspaceE2ESuiteReport | undefined> => {
  const content = await readFile(suiteReportPath(suite), "utf8").catch(
    () => ""
  );
  return Option.getOrUndefined(decodeSuiteReport(content));
};

/**
 * The tests that passed in earlier attempts of this workflow run for this exact
 * commit and preview. `.github/actions/workspace-e2e-progress` writes them;
 * a run without a progress directory runs everything.
 */
export const readWorkspaceE2ESettledSuites = async (
  progressDirectory: string | undefined
): Promise<WorkspaceE2ESettledSuites> =>
  progressDirectory
    ? decodeSettledTests(
        await readFile(resolve(progressDirectory, "settled.json"), "utf8")
      ).suites
    : {};

/** Hands this attempt's outcomes to the action, which adds them up. */
export const writeWorkspaceE2ERunReport = (
  progressDirectory: string,
  suites: Readonly<
    Partial<Record<WorkspaceE2ESuiteName, WorkspaceE2ESuiteReport>>
  >
) =>
  writeJsonAtomically(resolve(progressDirectory, "report.json"), {
    suites,
    version: formatVersion,
  });
