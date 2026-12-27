import { afterAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runCommand } from "./shared/command";
import {
  evaluateWorkflowValue,
  findStepByName,
  parseCompositeAction,
  parseWorkflow,
  workflowExpressionString,
} from "./shared/workflow-contract";
import {
  createWorkflowStepRunner,
  type GhFixtures,
  workflowStepRepository as repository,
} from "./shared/workflow-step-runner";

const workflow = parseWorkflow(
  resolve(import.meta.dir, "../../../.github/workflows/workspace-e2e.yml")
);
const flowsPublish = resolve(
  import.meta.dir,
  "../../../.github/actions/workspace-e2e-flows/publish-status.mjs"
);
const runWhilePrHead = resolve(
  import.meta.dir,
  "../../../.github/actions/workspace-e2e-flows/run-while-pr-head.mjs"
);
const allocationActionPath = resolve(
  import.meta.dir,
  "../../../.github/actions/workspace-e2e-allocation"
);
const testJob = workflow.jobs["test-e2e"];
const headCheckStep = findStepByName(
  workflow,
  "Stop unless this SHA is still the PR head"
);
const leaseStep = findStepByName(workflow, "Lease an available date shard");
const leasedHeadCheckStep = findStepByName(
  workflow,
  "Release the lease unless this SHA is still the PR head"
);
const releaseStep = findStepByName(workflow, "Release date shard");
const suiteStep = findStepByName(workflow, "Run checkout E2E");
const finalStep = findStepByName(workflow, "Publish final commit status");
const supersededDescription = String(finalStep?.env?.SUPERSEDED_DESCRIPTION);

const { cleanup, runStep } = createWorkflowStepRunner(
  "workspace-e2e-superseded-"
);
afterAll(cleanup);

// Run A resolved shaA while it was the head of PR #7, then stalled. shaB was
// pushed, deployed, and its run entered test-e2e before run A got there.
const prNumber = "7";
const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const headIsB = {
  [`pulls/${prNumber}`]: {
    body: "## E2E flows\n- all\n",
    head: { sha: shaB },
  },
};
const renderGroup = (
  pr: string,
  sha: string,
  runId: string,
  draftPreview: "" | "true" = ""
) =>
  String(testJob?.concurrency?.group).replaceAll(
    /\$\{\{[^}]*\}\}/g,
    (expression) =>
      evaluateWorkflowValue(expression, {
        contexts: ["needs", "github"],
        values: new Map([
          [
            "needs.resolve-target.outputs.pr_number",
            workflowExpressionString(pr),
          ],
          ["needs.resolve-target.outputs.sha", workflowExpressionString(sha)],
          [
            "needs.resolve-target.outputs.draft_preview",
            workflowExpressionString(draftPreview),
          ],
          ["github.run_id", workflowExpressionString(runId)],
        ]),
      })
  );

const checkHead = (targetSha: string) =>
  runStep(headCheckStep, headIsB, {
    TARGET_SHA: targetSha,
    WORKSPACE_E2E_PR_NUMBER: prNumber,
  });

const checkLeasedHead = (targetSha: string) =>
  runStep(leasedHeadCheckStep, headIsB, {
    TARGET_SHA: targetSha,
    WORKSPACE_E2E_PR_NUMBER: prNumber,
  });

const testStepIndex = (name: string) =>
  (testJob?.steps ?? []).findIndex((step) => step.name === name);

// Answers `git ls-remote` for the PR head, and logs the call with whether a
// GitHub token was within its reach.
const fakeGit = (head: string, otherRefs = "") => `#!/usr/bin/env bash
printf 'git %s token=%s\\n' "$*" "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" >> "$GH_FIXTURES/calls.log"
printf '%s' '${otherRefs}'
printf '%s\\trefs/pull/${prNumber}/head\\n' ${head}
`;

// Stands in for the suite. Like Turbo and Playwright it starts descendants
// outside its process group, here one that ignores SIGTERM. It outlives this
// test's time limit and holds none of the step's output, so the step can only
// end in time, with the descendant gone, if the check itself kills it.
const endlessSuite = `#!/usr/bin/env bash
setsid bash -c 'trap "" TERM; echo $$ > "$GH_FIXTURES/descendant.pid"; for _ in {1..600}; do sleep 0.1; done' > /dev/null 2>&1 &
until [[ -s "$GH_FIXTURES/descendant.pid" ]]; do sleep 0.05; done
echo "descendant=$(cat "$GH_FIXTURES/descendant.pid")"
touch "$GH_FIXTURES/suite.ready"
wait
`;

const runSuite = (
  targetSha: string,
  bun: string,
  head = shaB,
  pr = prNumber,
  otherRefs = ""
) =>
  runStep(
    suiteStep,
    {},
    {
      RUN_WHILE_PR_HEAD: runWhilePrHead,
      RUN_WHILE_PR_HEAD_GRACE_SECONDS: "0.5",
      RUN_WHILE_PR_HEAD_POLL_SECONDS: "0.1",
      TARGET_SHA: targetSha,
      WORKSPACE_E2E_PR_NUMBER: pr,
    },
    { bun, git: fakeGit(head, otherRefs) }
  );

// A killed process can stay listed as a zombie until its parent collects it.
const isRunning = async (pid: number) => {
  const { stdout } = await runCommand(
    ["ps", "-o", "stat=", "-p", String(pid)],
    { timeoutMs: 10_000 }
  );
  return /^[^Z]/.test(stdout.trim());
};

const previewDeploymentOk: GhFixtures = {
  deployments: [{ creator: { login: "vercel[bot]" }, id: 11 }],
  "deployments/11/statuses": [
    {
      description: "Deployment has completed",
      environment_url:
        "https://deskohub-workspace-site-abc123-team.vercel.app/",
      state: "success",
    },
  ],
};

const publishFinal = (
  targetSha: string,
  state: "failure" | "success",
  extraFixtures: GhFixtures = {},
  envOverrides: Readonly<Record<string, string>> = {}
) =>
  runStep(
    finalStep,
    {
      ...headIsB,
      ...previewDeploymentOk,
      [`commits/${shaA}/statuses`]: [],
      [`commits/${shaB}/statuses`]: [],
      [`statuses/${shaA}`]: {},
      [`statuses/${shaB}`]: {},
      ...extraFixtures,
    },
    {
      ALLOCATION_DESCRIPTION: "Workspace E2E shard allocation failed",
      ALLOCATION_SHARD: "",
      FLOWS_PUBLISH: flowsPublish,
      PR_NUMBER: prNumber,
      STATUS_STATE: state,
      TARGET_SHA: targetSha,
      ...envOverrides,
    }
  );

const statusPosts = (calls: readonly string[]) =>
  calls.filter((call) => call.includes("/statuses/"));

describe("Workspace E2E run superseded before its test job", () => {
  test("cancels in-progress runs only on the same PR and SHA", () => {
    expect(testJob?.concurrency?.["cancel-in-progress"]).toBe(true);
    const group = renderGroup(prNumber, shaA, "100");
    expect(group).toBe(renderGroup(prNumber, shaA, "101"));
    // Run A entering test-e2e after run B can't cancel B, whatever the order.
    expect(group).not.toBe(renderGroup(prNumber, shaB, "100"));
    expect(group).not.toBe(renderGroup("8", shaA, "100"));
  });

  test("keeps draft preview runs in their own concurrency group", () => {
    const draftGroup = renderGroup(prNumber, shaA, "100", "true");
    expect(draftGroup).toBe(renderGroup(prNumber, shaA, "101", "true"));
    expect(draftGroup).not.toBe(renderGroup(prNumber, shaB, "100", "true"));
    expect(draftGroup).not.toBe(renderGroup("8", shaA, "100", "true"));
    expect(draftGroup).not.toBe(renderGroup(prNumber, shaA, "100"));
  });

  test("stops run A at once at the start of its test job, before it touches shared state", async () => {
    const { calls, result } = await checkHead(shaA);
    expect(result.exitCode).not.toBe(0);
    expect(calls).toEqual([expect.stringContaining(`pulls/${prNumber}`)]);
    expect((testJob?.steps ?? []).indexOf(headCheckStep)).toBe(0);
    // Nothing else ends this run, so waiting here would only hold a machine.
    expect(headCheckStep?.run).not.toContain("sleep");
  });

  test("lets run B, the current head, through", async () => {
    const { calls, result } = await checkHead(shaB);
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("stops run A's suite and everything it started once the head moves", async () => {
    // The head is still shaA until the suite has started its descendant.
    const { calls, result } = await runSuite(
      shaA,
      endlessSuite,
      `"$([[ -e "$GH_FIXTURES/suite.ready" ]] && echo ${shaB} || echo ${shaA})"`
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(shaB.slice(0, 7));
    const descendant = Number(/descendant=(\d+)/.exec(result.stdout)?.[1]);
    expect(descendant).toBeGreaterThan(0);
    expect(await isRunning(descendant)).toBe(false);
    // The suite's own code runs beside this check, so it reads the public ref
    // and never holds the job's token, which can write commit statuses.
    expect(calls[0]).toBe(
      `git ls-remote https://github.com/${repository}.git refs/pull/${prNumber}/head token=`
    );
    expect(JSON.stringify(suiteStep?.env)).not.toContain("GH_TOKEN");
  });

  test.each([0, 3])(
    "leaves run B's suite to finish with its own exit code %d",
    async (exitCode) => {
      const { calls, result } = await runSuite(
        shaB,
        `#!/usr/bin/env bash\nsleep 0.5\necho "$*"\nexit ${exitCode}\n`
      );
      expect(result.exitCode).toBe(exitCode);
      expect(result.stdout).toBe(
        "turbo test:e2e --filter=deskohub-workspace\n"
      );
      expect(calls.length).toBeGreaterThan(1);
    }
  );

  test("ignores a branch whose name only ends like the PR ref", async () => {
    const { calls, result } = await runSuite(
      shaB,
      "#!/usr/bin/env bash\nsleep 0.5\n",
      shaB,
      prNumber,
      `${shaA}\trefs/heads/x/refs/pull/${prNumber}/head\n`
    );
    expect(result.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThan(1);
  });

  test("never stops the suite on a failed head lookup", async () => {
    const { calls, result } = await runSuite(
      shaA,
      "#!/usr/bin/env bash\nsleep 0.5\n",
      "''"
    );
    expect(result.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThan(1);
  });

  test("runs a nightly suite, which has no PR head, without a check", async () => {
    const { calls, result } = await runSuite(
      shaA,
      "#!/usr/bin/env bash\nexit 4\n",
      shaB,
      ""
    );
    expect(result.exitCode).toBe(4);
    expect(calls).toEqual([]);
  });

  test("publishes run A's stop only to its own SHA, as superseded", async () => {
    const { calls, result } = await publishFinal(shaA, "failure");
    expect(result.exitCode).toBe(0);
    const posts = statusPosts(calls);
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      expect(post).toContain(`statuses/${shaA}`);
      expect(post).toContain("state=failure");
      expect(post).toContain(`description=${supersededDescription}`);
    }
  });

  test("keeps a pass that finished before the head moved", async () => {
    const { calls } = await publishFinal(shaA, "success");
    const [e2e] = statusPosts(calls);
    expect(e2e).toContain(`statuses/${shaA}`);
    expect(e2e).toContain("state=success");
    expect(e2e).toContain("description=Protected preview E2E passed");
  });

  test("blocks green on the current head if the PR description became invalid mid-run", async () => {
    const { calls, result } = await publishFinal(shaB, "success", {
      [`pulls/${prNumber}`]: {
        body: "## Summary\nRemoved E2E flows",
        head: { sha: shaB },
      },
    });
    expect(result.exitCode).toBe(0);
    const [e2e] = statusPosts(calls);
    expect(e2e).toContain(`statuses/${shaB}`);
    expect(e2e).toContain("state=failure");
    expect(e2e).toContain("Invalid or missing ## E2E flows");
  });

  test("records a stale run failure in history and reconciles to none on a valid preview", async () => {
    const { calls, result } = await publishFinal(
      shaB,
      "failure",
      {
        [`pulls/${prNumber}`]: {
          body: "## E2E flows\n- none\n",
          head: { sha: shaB },
        },
      },
      { FLOWS: "admin" }
    );
    expect(result.exitCode).toBe(0);
    const e2ePosts = statusPosts(calls).filter(
      (call) =>
        call.includes("context=Workspace E2E") &&
        !call.includes("context=Workspace E2E allocation")
    );
    expect(e2ePosts).toHaveLength(2);
    expect(e2ePosts[0]).toContain("state=failure");
    expect(e2ePosts[0]).toContain(
      "description=Protected preview E2E failed [flows: admin]"
    );
    expect(e2ePosts[1]).toContain("state=success");
    expect(e2ePosts[1]).toContain(
      "description=Protected preview E2E skipped [flows: none]"
    );
  });

  test("reconciles a failed run to none even when the PR body was initially invalid and fixed concurrently", async () => {
    const statefulGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_FIXTURES/calls.log"
state_file="$GH_FIXTURES/state.txt"
[[ -f "$state_file" ]] || echo "invalid" > "$state_file"
if [[ "$*" == *"/pulls/${prNumber}"* ]]; then
  if [[ "$(cat "$state_file")" == "invalid" ]]; then
    echo '{"head":{"sha":"${shaB}"},"body":"## Summary\\nMissing flows"}'
  else
    echo '{"head":{"sha":"${shaB}"},"body":"## E2E flows\\n- none\\n"}'
  fi
  exit 0
fi
if [[ "$*" == *"/deployments/11/statuses"* ]]; then
  echo '[{"state":"success","description":"Deployment has completed","environment_url":"https://deskohub-workspace-site-abc123-team.vercel.app/"}]'
  exit 0
fi
if [[ "$*" == *"/deployments"* ]]; then
  echo '[{"id":11,"creator":{"login":"vercel[bot]"}}]'
  exit 0
fi
if [[ "$*" == *"/commits/${shaB}/statuses"* ]]; then
  echo '[[]]'
  exit 0
fi
if [[ "$*" == *"/statuses/${shaB}"* ]]; then
  echo "fixed" > "$state_file"
  echo '{"id":301}'
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`;
    const { calls, result } = await runStep(
      finalStep,
      {},
      {
        ALLOCATION_DESCRIPTION: "Workspace E2E shard released",
        ALLOCATION_SHARD: "1",
        FLOWS: "admin",
        FLOWS_PUBLISH: flowsPublish,
        PR_NUMBER: prNumber,
        STATUS_STATE: "failure",
        TARGET_SHA: shaB,
      },
      { gh: statefulGh }
    );
    expect(result.exitCode).toBe(0);
    const e2ePosts = statusPosts(calls).filter(
      (call) =>
        call.includes("context=Workspace E2E") &&
        !call.includes("context=Workspace E2E allocation")
    );
    expect(e2ePosts).toHaveLength(2);
    expect(e2ePosts[0]).toContain("state=failure");
    expect(e2ePosts[0]).toContain(
      "description=Protected preview E2E failed [flows: admin]"
    );
    expect(e2ePosts[1]).toContain("state=success");
    expect(e2ePosts[1]).toContain(
      "description=Protected preview E2E skipped [flows: none]"
    );
  });

  test("undoes tentative skipped-none success if the PR changes back to admin during failure reconciliation", async () => {
    const statefulGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_FIXTURES/calls.log"
state_file="$GH_FIXTURES/state.txt"
[[ -f "$state_file" ]] || echo "none" > "$state_file"
if [[ "$*" == *"/pulls/${prNumber}"* ]]; then
  if [[ "$(cat "$state_file")" == "none" ]]; then
    echo '{"head":{"sha":"${shaB}"},"body":"## E2E flows\\n- none\\n"}'
  else
    echo '{"head":{"sha":"${shaB}"},"body":"## E2E flows\\n- admin\\n"}'
  fi
  exit 0
fi
if [[ "$*" == *"/deployments/11/statuses"* ]]; then
  echo '[{"state":"success","description":"Deployment has completed","environment_url":"https://deskohub-workspace-site-abc123-team.vercel.app/"}]'
  exit 0
fi
if [[ "$*" == *"/deployments"* ]]; then
  echo '[{"id":11,"creator":{"login":"vercel[bot]"}}]'
  exit 0
fi
if [[ "$*" == *"/commits/${shaB}/statuses"* ]]; then
  echo '[[]]'
  exit 0
fi
if [[ "$*" == *"/statuses/${shaB}"* ]]; then
  if [[ "$*" == *"state=success"* ]]; then
    echo "admin" > "$state_file"
    echo '{"id":302}'
  else
    echo '{"id":301}'
  fi
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`;
    const { calls, result } = await runStep(
      finalStep,
      {},
      {
        ALLOCATION_DESCRIPTION: "Workspace E2E shard released",
        ALLOCATION_SHARD: "1",
        FLOWS: "admin",
        FLOWS_PUBLISH: flowsPublish,
        PR_NUMBER: prNumber,
        STATUS_STATE: "failure",
        TARGET_SHA: shaB,
      },
      { gh: statefulGh }
    );
    expect(result.exitCode).toBe(0);
    const e2ePosts = statusPosts(calls).filter(
      (call) =>
        call.includes("context=Workspace E2E") &&
        !call.includes("context=Workspace E2E allocation")
    );
    expect(e2ePosts.length).toBeGreaterThanOrEqual(3);
    expect(e2ePosts.at(-1)).toContain("state=failure");
    expect(e2ePosts.at(-1)).toContain(
      "description=Protected preview E2E failed [flows: admin]"
    );
  });

  test("reports a current head's failure as a failed run", async () => {
    const { calls } = await publishFinal(shaB, "failure");
    const [e2e, allocation] = statusPosts(calls);
    expect(e2e).toContain(`statuses/${shaB}`);
    expect(e2e).toContain("description=Protected preview E2E failed");
    expect(allocation).toContain(
      "description=Workspace E2E shard allocation failed"
    );
  });

  test("holds no machine while test-e2e waits for one", () => {
    const upstream = (id: string): readonly string[] =>
      [workflow.jobs[id]?.needs ?? []]
        .flat()
        .flatMap((need) => [need, ...upstream(need)]);
    const beside = Object.keys(workflow.jobs).filter(
      (id) =>
        id !== "test-e2e" &&
        !upstream("test-e2e").includes(id) &&
        !upstream(id).includes("test-e2e")
    );
    // Neither runs together with test-e2e: one needs a run without E2E, the
    // other a nightly target.
    expect(beside).toEqual(["test-nightly-e2e", "publish-status-without-run"]);
    expect(workflow.jobs["publish-status-without-run"]?.if).toContain(
      "needs.resolve-target.outputs.run_e2e != 'true'"
    );
    expect(workflow.jobs["test-nightly-e2e"]?.if).toContain(
      "needs.resolve-target.outputs.nightly == 'true'"
    );
    expect(testJob?.if).toContain(
      "needs.resolve-target.outputs.run_e2e == 'true'"
    );
    expect(testJob?.if).toContain(
      "needs.resolve-target.outputs.nightly != 'true'"
    );
  });

  test("gives no job a token that can cancel runs", () => {
    for (const permissions of [
      workflow.permissions,
      ...Object.values(workflow.jobs).map((job) => job.permissions),
    ]) {
      expect(permissions?.actions).not.toBe("write");
    }
  });

  test("publishes a pass only for a test job that succeeded", () => {
    // Every other result, such as cancelled or skipped, publishes a failure.
    expect(finalStep?.env?.STATUS_STATE).toMatch(
      /^\$\{\{ needs\.test-e2e\.result == 'success' && .* && 'success' \|\| 'failure' \}\}$/
    );
    expect(workflow.jobs["publish-final-status"]?.if).toStartWith("always()");
  });
});

// Run A passed its start check while shaA was the head, so it stops only once
// it notices the newer head. Run B for shaB must not touch the preview
// database while A still runs.
describe("Workspace E2E runs sharing a preview database", () => {
  test("leases the branch's preview database before the migration and frees it last", () => {
    expect(String(leaseStep?.with?.["preview-branch"])).toContain(
      "needs.resolve-target.outputs.head_ref"
    );
    const leaseIndex = testStepIndex("Lease an available date shard");
    expect(leaseIndex).toBeGreaterThan(0);
    expect(leaseIndex).toBeLessThan(
      testStepIndex("Resolve Neon branch backing the preview")
    );
    expect(leaseIndex).toBeLessThan(testStepIndex("Migrate preview database"));
    // The release runs after a cancellation too, and after every step that
    // touches the database.
    expect(releaseStep?.if).toContain(
      "always() && steps.lease.outputs.shard != ''"
    );
    expect(testJob?.steps?.at(-1)).toBe(releaseStep);
  });

  test.each([
    { mode: "acquire", stopped: true },
    { mode: "release", stopped: false },
  ])(
    "stops run A's lease $mode for a newer head: $stopped",
    async ({ mode, stopped }) => {
      const step = mode === "acquire" ? leaseStep : releaseStep;
      expect(step?.with?.mode).toBe(mode);
      // The workflow passes the PR only to the step that may wait.
      expect(step?.with?.["pr-number"] !== undefined).toBe(stopped);
      const [allocate] = parseCompositeAction(
        resolve(allocationActionPath, "action.yml")
      ).runs.steps;
      const { result } = await runStep(
        { ...allocate, env: {} },
        {},
        {
          GITHUB_ACTION_PATH: allocationActionPath,
          RUN_WHILE_PR_HEAD_GRACE_SECONDS: "0.5",
          TARGET_SHA: shaA,
          WORKSPACE_E2E_ALLOCATION_PR_NUMBER: stopped ? prNumber : "",
          WORKSPACE_E2E_ALLOCATION_TARGET_SHA: stopped ? shaA : "",
        },
        {
          git: fakeGit(shaB),
          // Replaces only the allocator itself, with one that waits a while.
          node: `#!/usr/bin/env bash
if [[ "$1" == */index.mjs ]]; then sleep 3; exit 0; fi
exec ${Bun.which("node")} "$@"
`,
        }
      );
      expect(result.exitCode).toBe(stopped ? 1 : 0);
    }
  );

  test("fails run A at once when it got the lease after the head moved", async () => {
    const { calls, result } = await checkLeasedHead(shaA);
    expect(result.exitCode).not.toBe(0);
    expect(calls).toEqual([expect.stringContaining(`pulls/${prNumber}`)]);
    const index = testStepIndex(
      "Release the lease unless this SHA is still the PR head"
    );
    expect(index).toBe(testStepIndex("Lease an available date shard") + 1);
    expect(leasedHeadCheckStep?.if).toBe(
      "needs.resolve-target.outputs.nightly != 'true'"
    );
  });

  test("lets run B use the database once it holds the lease", async () => {
    const { calls, result } = await checkLeasedHead(shaB);
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
  });
});
