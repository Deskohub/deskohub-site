// @ts-check
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// Carries passed Workspace E2E tests from one attempt of a workflow run to the
// next, after an attempt that only the Nexi sandbox stopped. It runs from the
// workflow commit. The exact-SHA runner only reports what its own attempt did;
// this script decides what an earlier attempt proved, whether every selected
// test has passed, and what the next attempt may leave out. Anything it can't
// establish starts the next attempt from zero.

/**
 * @typedef {"failed" | "nexi-sandbox" | "not-run" | "passed" | "skipped"} Outcome
 * @typedef {{ code?: string, group?: string, id: string, outcome: Outcome }} ReportedTest
 * @typedef {{ status: string, tests: ReportedTest[] }} ReportedSuite
 * @typedef {{ suites: Record<string, ReportedSuite>, version: 1 }} Report
 * @typedef {{ passed: Record<string, number>, selected: string[], skipped: string[] }} SuiteProgress
 * What went wrong: `subject` is the test or, when no failed test shows it, the
 * reason.
 * @typedef {{ attempt: number, code?: string, kind: "failed" | "nexi-sandbox", subject: string }} Incident
 * @typedef {{
 *   attempt: number,
 *   binding: Record<string, string>,
 *   incidents: Incident[],
 *   suites: Record<string, SuiteProgress>,
 *   version: 1,
 * }} Progress
 */

const maxFileBytes = 2_000_000;
const outcomes = ["failed", "nexi-sandbox", "not-run", "passed", "skipped"];

/** Every fact a passed test is bound to. A result counts for no other value. */
const bindingVariables = [
  "BACKEND_PREVIEW_GENERATION",
  "BACKEND_PREVIEW_REVISION",
  "GITHUB_REPOSITORY",
  "GITHUB_RUN_ID",
  "GITHUB_WORKFLOW_SHA",
  "TARGET_FLOWS",
  "TARGET_SHA",
  "WORKSPACE_E2E_BASE_URL",
  "WORKSPACE_E2E_PAYMENT_PROVIDER",
];

/** @param {string} name */
const requiredEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const readBinding = () =>
  Object.fromEntries(
    bindingVariables.map((name) => [name, process.env[name] ?? ""])
  );

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {unknown} value @returns {value is string} */
const isTestId = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 600 &&
  !/[\r\n]/.test(value);

/** @param {string} path @returns {unknown} */
const readJson = (path) => {
  if (!existsSync(path) || statSync(path).size > maxFileBytes) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** @param {unknown} value @returns {Report | undefined} */
const parseReport = (value) => {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.suites))
    return undefined;
  /** @type {Report["suites"]} */
  const suites = {};
  for (const [name, suite] of Object.entries(value.suites)) {
    if (!/^[a-z-]{1,40}$/.test(name) || !isRecord(suite)) return undefined;
    if (typeof suite.status !== "string" || !Array.isArray(suite.tests))
      return undefined;
    /** @type {ReportedTest[]} */
    const tests = [];
    const seen = new Set();
    for (const test of suite.tests) {
      if (!isRecord(test) || !isTestId(test.id) || seen.has(test.id))
        return undefined;
      if (!outcomes.some((outcome) => outcome === test.outcome))
        return undefined;
      seen.add(test.id);
      tests.push({
        ...(typeof test.code === "string" && /^[a-z_]{1,100}$/.test(test.code)
          ? { code: test.code }
          : {}),
        ...(isTestId(test.group) ? { group: test.group } : {}),
        id: test.id,
        outcome: /** @type {Outcome} */ (test.outcome),
      });
    }
    suites[name] = { status: suite.status, tests };
  }
  return { suites, version: 1 };
};

/** @param {SuiteProgress} suite @param {string} id */
const hasPassed = (suite, id) => Object.hasOwn(suite.passed, id);

/**
 * Whether nothing is left to run. A skipped test decides again in every
 * attempt, because its reason, such as a release flag, can change in between.
 *
 * @param {SuiteProgress} suite
 */
const isSuiteComplete = (suite) =>
  suite.selected.every((id) => hasPassed(suite, id));

/**
 * The tests that neither passed in any attempt nor skipped in this one.
 *
 * @param {SuiteProgress} suite
 */
const pendingTests = (suite) =>
  suite.selected.filter(
    (id) => !(hasPassed(suite, id) || suite.skipped.includes(id))
  );

/**
 * What the next attempt may leave out: passed tests only. Tests of one group
 * depend on their order, so a group with any other outcome runs again whole.
 *
 * @param {Progress} progress @param {Report} report
 * @returns {Progress["suites"]}
 */
const keepPassedTests = (progress, report) =>
  Object.fromEntries(
    Object.entries(progress.suites).map(([name, suite]) => {
      const tests = report.suites[name]?.tests ?? [];
      const unfinished = new Set(
        tests.flatMap(({ group, outcome }) =>
          group && outcome !== "passed" ? [group] : []
        )
      );
      const again = new Set(
        tests.flatMap(({ group, id }) =>
          group && unfinished.has(group) ? [id] : []
        )
      );
      return [
        name,
        {
          ...suite,
          passed: Object.fromEntries(
            Object.entries(suite.passed).filter(([id]) => !again.has(id))
          ),
          skipped: [],
        },
      ];
    })
  );

/** @returns {Progress} */
const emptyProgress = () => ({
  attempt: Number(requiredEnv("GITHUB_RUN_ATTEMPT")),
  binding: readBinding(),
  incidents: [],
  suites: {},
  version: 1,
});

/**
 * Adds one attempt's report to what earlier attempts proved. `reason` is set
 * when the attempt failed for anything but the Nexi sandbox.
 *
 * @param {Progress} earlier @param {Report} report
 * @returns {{ progress: Progress, reason?: string }}
 */
const addAttempt = (earlier, report) => {
  const { attempt } = earlier;
  const incidents = [...earlier.incidents];
  /** @type {Progress["suites"]} */
  const suites = {};
  /** @type {string[]} */
  const reasons = [];
  const names = new Set([
    ...Object.keys(earlier.suites),
    ...Object.keys(report.suites),
  ]);
  /** @param {string} reason */
  const addUntestedFailure = (reason) => {
    reasons.push(reason);
    incidents.push({ attempt, kind: "failed", subject: reason });
  };
  if (names.size === 0) addUntestedFailure("the attempt reported no tests");

  for (const name of names) {
    const before = earlier.suites[name];
    const reported = report.suites[name];
    if (!reported) {
      if (before) suites[name] = before;
      if (!before || !isSuiteComplete(before))
        addUntestedFailure(`${name} did not report`);
      continue;
    }
    /** @type {string[]} */
    const suiteReasons = [];
    if (reported.status !== "passed")
      suiteReasons.push(`${name} ended as ${reported.status}`);

    const passed = { ...before?.passed };
    /** @type {string[]} */
    const skipped = [];
    for (const { code, id, outcome } of reported.tests) {
      if (outcome === "passed") {
        passed[id] ??= attempt;
      } else if (outcome === "skipped") {
        skipped.push(id);
      } else if (outcome === "nexi-sandbox") {
        incidents.push({
          attempt,
          ...(code ? { code } : {}),
          kind: "nexi-sandbox",
          subject: id,
        });
      } else {
        suiteReasons.push(
          `${id} ${outcome === "failed" ? "failed" : "did not run"}`
        );
        if (outcome === "failed") {
          if (code)
            incidents.push({
              attempt,
              code,
              kind: "nexi-sandbox",
              subject: id,
            });
          incidents.push({ attempt, kind: "failed", subject: id });
        }
      }
    }

    // One commit always selects the same tests, so a test that appears or
    // disappears between attempts means the reports can't be added up.
    const selected = [
      ...new Set([
        ...Object.keys(before?.passed ?? {}),
        ...reported.tests.map(({ id }) => id),
      ]),
    ].sort();
    if (before && JSON.stringify(before.selected) !== JSON.stringify(selected))
      suiteReasons.push(`${name} selected other tests than before`);
    const [suiteReason, ...otherReasons] = suiteReasons;
    if (suiteReason) {
      if (reported.tests.some(({ outcome }) => outcome === "failed"))
        reasons.push(suiteReason);
      else addUntestedFailure(suiteReason);
      reasons.push(...otherReasons);
    }
    suites[name] = { passed, selected, skipped };
  }

  return {
    progress: { ...earlier, incidents, suites },
    ...(reasons.length > 0 ? { reason: reasons[0] } : {}),
  };
};

/** @param {string} id */
const code = (id) => `\`${id.replaceAll("`", "'").replaceAll("|", "\\|")}\``;

/** @param {number} attempt */
const attemptLink = (attempt) =>
  `[${attempt}](${requiredEnv("GITHUB_SERVER_URL")}/${requiredEnv("GITHUB_REPOSITORY")}/actions/runs/${requiredEnv("GITHUB_RUN_ID")}/attempts/${attempt})`;

/**
 * One row for each known failure and one for each earlier attempt without any,
 * so that no attempt of this run is left out.
 *
 * @param {Pick<Progress, "attempt" | "incidents">} progress
 */
const formatHistory = ({ attempt, incidents }) => {
  const rows = incidents.map(
    ({ attempt: failedIn, code: diagnostic, kind, subject }) => {
      const failure =
        kind === "failed"
          ? "**Not Nexi's**"
          : `Nexi sandbox${diagnostic ? ` (${code(diagnostic)})` : ""}`;
      return { cells: `${failure} | ${code(subject)}`, failedIn };
    }
  );
  for (let earlier = 1; earlier < attempt; earlier++) {
    if (!rows.some(({ failedIn }) => failedIn === earlier))
      rows.push({
        cells: "Unknown | Left no complete record, see its log",
        failedIn: earlier,
      });
  }
  if (rows.length === 0) return [];
  return [
    "| Attempt | Failure | Test or reason |",
    "| --- | --- | --- |",
    ...rows
      .sort((a, b) => a.failedIn - b.failedIn)
      .map(({ cells, failedIn }) => `| ${attemptLink(failedIn)} | ${cells} |`),
    "",
    "An attempt may have failed in more ways than this table lists, for example in a step after its tests. Its log shows them.",
    "",
  ];
};

/** @param {Progress} progress @param {string} verdict */
const formatSummary = ({ attempt, incidents, suites }, verdict) => {
  const recorded = Object.values(suites);
  const lines = ["## Workspace E2E progress", "", verdict, ""];
  const pending = recorded.flatMap(pendingTests);
  if (pending.length > 0) {
    lines.push(
      "**Not passed yet**",
      "",
      ...pending.map((id) => `- ${code(id)}`),
      ""
    );
  }
  lines.push(...formatHistory({ attempt, incidents }));
  /** @param {string} title @param {string[]} ids */
  const list = (title, ids) =>
    lines.push(
      `<details><summary>${title} (${ids.length})</summary>`,
      "",
      ...ids.sort().map((id) => `- ${code(id)}`),
      "",
      "</details>",
      ""
    );
  /** @type {Map<number, string[]>} */
  const byAttempt = new Map();
  for (const suite of recorded)
    for (const [id, passedIn] of Object.entries(suite.passed))
      byAttempt.set(passedIn, [...(byAttempt.get(passedIn) ?? []), id]);
  for (const [passedIn, ids] of [...byAttempt].sort(([a], [b]) => a - b))
    list(`Passed in attempt ${passedIn}`, ids);
  const skipped = recorded.flatMap((suite) => suite.skipped);
  if (skipped.length > 0)
    list(`Skipped by its own rule in attempt ${attempt}`, skipped);
  return `${lines.join("\n")}\n`;
};

/** @param {string} line */
const printLine = (line) => process.stdout.write(`${line}\n`);

/** @param {string} text */
const summarize = (text) => {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, text);
};

/** @param {string} path @param {unknown} value */
const writeJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value)}\n`);

/** @param {number} attempt */
const artifactName = (attempt) =>
  `workspace-e2e-progress-${requiredEnv("GITHUB_RUN_ID")}-${attempt}`;

/** @param {number} attempt @param {string} directory @returns {Progress | undefined} */
const downloadProgress = (attempt, directory) => {
  const download = join(directory, "previous");
  const result = spawnSync(
    "gh",
    [
      "run",
      "download",
      requiredEnv("GITHUB_RUN_ID"),
      "--repo",
      requiredEnv("GITHUB_REPOSITORY"),
      "--name",
      artifactName(attempt),
      "--dir",
      download,
    ],
    { stdio: ["ignore", "ignore", "ignore"], timeout: 60_000 }
  );
  if (result.status !== 0) return undefined;
  // This script wrote the file, so only its version and origin need checking.
  const value = readJson(join(download, "progress.json"));
  return isRecord(value) &&
    value.version === 1 &&
    value.attempt === attempt &&
    JSON.stringify(value.binding) === JSON.stringify(readBinding())
    ? /** @type {Progress} */ (/** @type {unknown} */ (value))
    : undefined;
};

const restore = () => {
  const directory = requiredEnv("WORKSPACE_E2E_PROGRESS_DIR");
  const attempt = Number(requiredEnv("GITHUB_RUN_ATTEMPT"));
  mkdirSync(directory, { recursive: true });
  // "Re-run all jobs" resolves the target again and asks for a fresh proof;
  // "Re-run failed jobs" keeps the resolution of an earlier attempt.
  const continues =
    attempt > 1 && Number(requiredEnv("RESOLVED_ATTEMPT")) < attempt;
  const previous = continues
    ? downloadProgress(attempt - 1, directory)
    : undefined;
  const progress = previous ? { ...previous, attempt } : emptyProgress();
  writeJson(join(directory, "earlier.json"), progress);
  writeJson(join(directory, "settled.json"), {
    suites: Object.fromEntries(
      Object.entries(progress.suites).map(([name, suite]) => [
        name,
        {
          complete: isSuiteComplete(suite),
          tests: suite.selected.filter((id) => hasPassed(suite, id)),
        },
      ])
    ),
    version: 1,
  });
  const count = Object.values(progress.suites).reduce(
    (total, suite) => total + Object.keys(suite.passed).length,
    0
  );
  printLine(
    count > 0
      ? `Attempt ${attempt} keeps ${count} passed tests of earlier attempts and runs the rest`
      : `Attempt ${attempt} runs every selected test`
  );
};

/** @param {Progress} progress @param {string} reason @returns {Progress} */
const addFailure = (progress, reason) => ({
  ...progress,
  incidents: [
    ...progress.incidents,
    { attempt: progress.attempt, kind: "failed", subject: reason },
  ],
});

const record = () => {
  const directory = requiredEnv("WORKSPACE_E2E_PROGRESS_DIR");
  const outcome = requiredEnv("RUN_OUTCOME");
  const earlier = /** @type {Progress | undefined} */ (
    readJson(join(directory, "earlier.json"))
  );
  if (!earlier) throw new Error("The restored E2E progress is missing");
  const output = join(directory, "progress.json");

  // The tests never started, so this attempt proved nothing against them and
  // the next one continues from the same point. Without an incident, later
  // summaries say that this attempt left no complete record.
  if (outcome === "skipped") {
    writeJson(output, earlier);
    summarize(
      formatSummary(earlier, "The tests of this attempt never started.")
    );
    return;
  }

  const report = parseReport(readJson(join(directory, "report.json")));
  if (outcome === "success" && !report) {
    // A head older than this report runs every test and exits non-zero when
    // one fails. It never leaves a test out, so its exit code is the proof.
    if (Object.keys(earlier.suites).length === 0) {
      summarize(
        formatSummary(
          earlier,
          "The run passed on this commit and preview. This commit does not list its tests."
        )
      );
      return;
    }
    writeJson(output, { ...earlier, suites: {} });
    throw new Error("The E2E run passed, but the attempt left no report");
  }

  // Nothing tells whose fault this was, as on a head older than the report.
  if (outcome === "failure" && !report) {
    writeJson(output, { ...earlier, suites: {} });
    summarize(
      formatSummary(
        { ...earlier, suites: {} },
        "This attempt left no report, so its cause is unknown; see its log. The next attempt runs every test again."
      )
    );
    printLine("WORKSPACE E2E NOT RESUMABLE: the attempt left no report");
    return;
  }

  const unfinished = "the attempt did not finish";
  const { progress: added, reason } =
    outcome === "cancelled" || !report
      ? { progress: addFailure(earlier, unfinished), reason: unfinished }
      : addAttempt(earlier, report);
  const complete =
    !reason &&
    Object.values(added.suites).every(
      (suite) => pendingTests(suite).length === 0
    );

  if (outcome === "success") {
    summarize(
      formatSummary(
        added,
        complete
          ? "Every selected test passed on this commit and preview, except those listed as skipped."
          : "The run passed, but its tests do not add up to a complete pass."
      )
    );
    if (complete) return;
    const pending = "tests are still pending";
    writeJson(output, {
      ...(reason ? added : addFailure(added, pending)),
      suites: {},
    });
    throw new Error(
      `The E2E run passed without every selected test passing: ${reason ?? pending}`
    );
  }

  // Complete, yet failed: nothing in the runner's report explains it.
  const failure = reason ?? (complete ? "the runner failed" : undefined);
  const progress = complete && failure ? addFailure(added, failure) : added;
  // Without suites the next attempt starts from zero, but its summary still
  // shows the failures so far.
  writeJson(output, {
    ...progress,
    suites: failure || !report ? {} : keepPassedTests(progress, report),
  });
  const verdict = failure
    ? `This attempt failed for a reason other than the Nexi sandbox (${code(failure)}). The next attempt runs every test again.`
    : "Only the Nexi sandbox stopped this attempt. **Re-run failed jobs** runs the tests that have not passed yet. Skipped tests decide again, and a group of ordered tests runs again whole unless all of it passed.";
  summarize(formatSummary(progress, verdict));
  printLine(
    failure
      ? `WORKSPACE E2E NOT RESUMABLE: ${failure}`
      : "WORKSPACE E2E RESUMABLE: only the Nexi sandbox stopped this attempt"
  );
};

const [command] = process.argv.slice(2);
if (command === "restore") restore();
else if (command === "record") record();
else throw new Error(`Unknown command: ${command}`);
