import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import { findStepByName, parseWorkflow } from "./shared/workflow-contract";
import {
  createWorkflowStepRunner,
  fakeGh,
  type GhFixtures,
  workflowStepRepository as repository,
} from "./shared/workflow-step-runner";

const workflowsDir = resolve(import.meta.dir, "../../../.github/workflows");
const requestWorkflowPath = resolve(
  workflowsDir,
  "workspace-preview-request.yml"
);
const requestWorkflow = parseWorkflow(requestWorkflowPath);
const syncWorkflow = parseWorkflow(
  resolve(workflowsDir, "workspace-e2e-pr-sync.yml")
);
const previewRequest = resolve(
  import.meta.dir,
  "../../../.github/actions/workspace-e2e-flows/preview-request.mjs"
);
const resolveJob = requestWorkflow.jobs["resolve-preview-request"];
const resolveStep = findStepByName(
  requestWorkflow,
  "Resolve the live preview request"
);
const dispatchJob = syncWorkflow.jobs["request-workspace-preview"];
const dispatchStep = findStepByName(syncWorkflow, "Request Workspace preview");

const repositoryId = 1015951989;
const ownerId = 361691508;
const prNumber = 42;
const headSha = "a".repeat(40);
const newerSha = "b".repeat(40);
const workflowSha = "c".repeat(40);
const repo = {
  full_name: repository,
  id: repositoryId,
  owner: { id: ownerId },
};
const previewLabel = { name: "workspace-preview" };
const expression = (body: string) => `\${{ ${body} }}`;
const workflowShaExpression = expression("github.workflow_sha");
const noneBody = "## E2E flows\n- none\n";
const adminBody = "## E2E flows\n- admin\n";

const { cleanup, runStep } = createWorkflowStepRunner(
  "workspace-preview-request-"
);
afterAll(cleanup);

type Json = GhFixtures[string];

const makePr = ({
  body = adminBody,
  labels = [],
  number = prNumber,
  sha = headSha,
  ...override
}: {
  readonly body?: string;
  readonly labels?: Json;
  readonly number?: number;
  readonly sha?: string;
  readonly [key: string]: Json | undefined;
} = {}): Json => ({
  base: { ref: "main", repo, sha: workflowSha },
  body,
  draft: false,
  head: { ref: "feat/example", repo, sha },
  labels,
  number,
  state: "open",
  user: { login: "author", type: "User" },
  ...Object.fromEntries(
    Object.entries(override).filter(
      (entry): entry is [string, Json] => entry[1] !== undefined
    )
  ),
});

const repositoryEnv = {
  GITHUB_REPOSITORY_ID: String(repositoryId),
  GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
  GH_TOKEN: "stub-github-token",
};

const trustedEnv = {
  ...repositoryEnv,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_SHA: workflowSha,
  GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/workspace-preview-request.yml@refs/heads/main`,
  GITHUB_WORKFLOW_SHA: workflowSha,
  HEAD_SHA: headSha,
  PR_NUMBER: String(prNumber),
  PREVIEW_REQUEST: previewRequest,
  WORKSPACE_PREVIEW_MODE: "on-demand",
};

// Serves `pulls/<n>.read<k>` on the k-th PR read when that fixture exists, so
// a test can change the PR between the resolver's reads.
const changingPr = {
  "gh-fixture-api": fakeGh,
  gh: `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"/pulls/"* ]]; then
  count=$(( $(cat "$GH_FIXTURES/reads" 2>/dev/null || echo 0) + 1 ))
  echo "$count" > "$GH_FIXTURES/reads"
  for file in "$GH_FIXTURES"/pulls_*.read"$count".json; do
    if [[ -e "$file" ]]; then
      cp "$file" "\${file%.read$count.json}.json"
    fi
  done
fi
exec gh-fixture-api "$@"`,
};

const runResolve = (
  fixtures: GhFixtures,
  env: Readonly<Record<string, string>> = {},
  commands: Readonly<Record<string, string>> = {}
) => runStep(resolveStep, fixtures, { ...trustedEnv, ...env }, commands);

const resolvePr = (pr: Json, env: Readonly<Record<string, string>> = {}) =>
  runResolve({ [`pulls/${prNumber}`]: pr }, env);

const writes = (calls: readonly string[]) =>
  calls.filter(
    (call) =>
      !(
        call.startsWith("api -H Accept: application/vnd.github+json repos/") &&
        !call.includes("--method")
      )
  );

const runDispatch = (pr: Json, env: Readonly<Record<string, string>> = {}) =>
  runStep(
    dispatchStep,
    { [`pulls/${prNumber}`]: pr, "": {} },
    {
      ...repositoryEnv,
      EVENT_ACTION: "opened",
      EVENT_BASE_CHANGED: "false",
      EVENT_BODY_CHANGED: "false",
      EVENT_LABEL: "",
      EVENT_PREVIOUS_BODY: "",
      PR_NUMBER: String(prNumber),
      PREVIEW_REQUEST: previewRequest,
      WORKSPACE_PREVIEW_MODE: "on-demand",
      ...env,
    }
  );

const dispatches = (calls: readonly string[]) =>
  calls.filter((call) => call.startsWith("workflow run"));

const expectedDispatch = (sha = headSha) =>
  `workflow run workspace-preview-request.yml --repo ${repository} --ref main -f pr_number=${prNumber} -f head_sha=${sha}`;

describe("Workspace preview request workflow contract", () => {
  test("resolves on protected main from main's code with read-only access and no secrets", () => {
    const text = readFileSync(requestWorkflowPath, "utf8");
    expect(Object.keys(requestWorkflow.on ?? {})).toEqual([
      "workflow_dispatch",
    ]);
    expect(
      Object.keys(requestWorkflow.on?.workflow_dispatch?.inputs ?? {})
    ).toEqual(["pr_number", "head_sha"]);
    expect(requestWorkflow.permissions).toEqual({});
    expect(requestWorkflow["cache-mode"]).toBe("read");
    expect(Object.keys(requestWorkflow.jobs)).toEqual([
      "resolve-preview-request",
    ]);
    expect(resolveJob?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("environment:");
    expect(text).not.toContain("id-token");

    const condition = String(resolveJob?.if).replace(/\s+/g, " ");
    for (const guard of [
      "github.event_name == 'workflow_dispatch'",
      "github.ref == 'refs/heads/main'",
      "github.ref_protected",
      "github.repository_id == '1015951989'",
      "github.repository_owner_id == '361691508'",
      "vars.WORKSPACE_PREVIEW_MODE == 'on-demand'",
    ]) {
      expect(condition).toContain(guard);
    }

    const steps = resolveJob?.steps ?? [];
    expect(steps.map((step) => step.uses ?? "run")).toEqual([
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "run",
    ]);
    expect(steps[0]?.with).toEqual({
      ref: workflowShaExpression,
      path: ".workspace-e2e-flows",
      "persist-credentials": false,
      "sparse-checkout":
        ".github/actions/workspace-e2e-flows\npackages/workspace-cloud-run/src\n",
    });
    // Dispatch inputs reach the resolver only as environment values.
    expect(resolveStep?.run).not.toContain("${{");
    expect(resolveStep?.env?.PR_NUMBER).toBe(expression("inputs.pr_number"));
    expect(resolveStep?.env?.HEAD_SHA).toBe(expression("inputs.head_sha"));
  });

  test("coalesces runs per PR without making different PRs wait", () => {
    expect(requestWorkflow.concurrency).toEqual({
      group: `workspace-preview-request-${expression("inputs.pr_number")}`,
      "cancel-in-progress": false,
    });
    expect(Object.keys(resolveJob?.outputs ?? {})).toEqual([
      "accepted",
      "reason",
      "request",
      "request_id",
      "environment_key",
      "environment_id",
      "image_tag",
      "pr_number",
      "head_sha",
      "flows",
      "run_e2e",
    ]);
  });

  test("resolves from nothing but its sparse checkout", async () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const sparse = String(
      (resolveJob?.steps ?? [])[0]?.with?.["sparse-checkout"]
    )
      .split("\n")
      .filter(Boolean);
    const run = async (paths: readonly string[]) => {
      const checkout = mkdtempSync(join(tmpdir(), "preview-request-sparse-"));
      try {
        for (const path of paths) {
          cpSync(join(repoRoot, path), join(checkout, path), {
            recursive: true,
            filter: (source) => !source.endsWith(".test.ts"),
          });
        }
        return await resolvePr(makePr(), {
          PREVIEW_REQUEST: join(
            checkout,
            ".github/actions/workspace-e2e-flows/preview-request.mjs"
          ),
        });
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    };
    const covered = await run(sparse);
    expect(covered.result.exitCode).toBe(0);
    expect(covered.outputs.environment_id).toBe(`wp-a272a6-${prNumber}`);
    const resolverOnly = await run([".github/actions/workspace-e2e-flows"]);
    expect(resolverOnly.result.exitCode).not.toBe(0);
    expect(resolverOnly.outputs.accepted).toBeUndefined();
  });

  test("the sync workflow dispatches only main's request workflow in on-demand mode", () => {
    expect(dispatchJob?.needs).toBe("validate-pr-e2e-flows");
    expect(dispatchJob?.permissions).toEqual({
      actions: "write",
      contents: "read",
      "pull-requests": "read",
    });
    const steps = dispatchJob?.steps ?? [];
    expect(steps[0]?.with).toEqual({
      ref: workflowShaExpression,
      path: ".workspace-e2e-flows",
      "persist-credentials": false,
      "sparse-checkout": ".github/actions/workspace-e2e-flows",
    });
    expect(steps).toHaveLength(2);
    expect(dispatchStep?.run).not.toContain("${{");

    const condition = String(dispatchJob?.if).replace(/\s+/g, " ");
    expect(condition).not.toContain("github.event.action");
    for (const guard of [
      "github.repository_id == '1015951989'",
      "vars.WORKSPACE_PREVIEW_MODE == 'on-demand'",
      "github.event.pull_request.state == 'open'",
      "github.event.pull_request.draft == false",
      "github.event.pull_request.head.repo.full_name == github.repository",
      "github.event.pull_request.user.login != 'dependabot[bot]'",
      "!startsWith(github.event.pull_request.head.ref, 'dependabot/')",
      "needs.validate-pr-e2e-flows.outputs.eligible_internal == 'true'",
    ]) {
      expect(condition).toContain(guard);
    }
  });
});

describe("Workspace preview request resolution", () => {
  test.each([
    [
      "selected flows",
      makePr({ body: "## E2E flows\n- admin\n- account\n" }),
      "account,admin",
      "preview-and-e2e",
    ],
    [
      "all",
      makePr({ body: "## E2E flows\n- all\n" }),
      "all",
      "preview-and-e2e",
    ],
    [
      "none with the label",
      makePr({ body: noneBody, labels: [previewLabel] }),
      "none",
      "preview",
    ],
    [
      "none with the label in another case",
      makePr({ body: noneBody, labels: [{ name: "Workspace-Preview" }] }),
      "none",
      "preview",
    ],
    [
      "selected flows with an unreadable label list",
      makePr({ labels: "unexpected" }),
      "admin",
      "preview-and-e2e",
    ],
  ])("accepts %s", async (_name, pr, flows, demand) => {
    const { calls, outputs, result } = await resolvePr(pr);
    expect(result.exitCode).toBe(0);
    expect(outputs.accepted).toBe("true");
    expect(outputs.reason).toBe(demand);
    expect(outputs.flows).toBe(flows);
    expect(outputs.run_e2e).toBe(String(demand === "preview-and-e2e"));
    expect(JSON.parse(outputs.request ?? "")).toEqual({
      schema: "workspace-preview-request/v1",
      request_id: `pr-${prNumber}-${headSha}`,
      environment_key: `pr-${prNumber}`,
      repository_id: repositoryId,
      pr_number: prNumber,
      head_sha: headSha,
      head_ref: "feat/example",
      base_ref: "main",
      demand,
      flows,
      run_e2e: demand === "preview-and-e2e",
      environment: desiredPreviewEnvironment({
        repository_id: repositoryId,
        pr_number: prNumber,
        head_sha: headSha,
        head_ref: "feat/example",
      }),
    });
    expect(outputs.environment_id).toBe(`wp-a272a6-${prNumber}`);
    expect(outputs.image_tag).toBe(`wp-a272a6-${prNumber}-${headSha}`);
    // Two live reads and nothing else: no status, dispatch or provider write.
    expect(calls).toHaveLength(2);
    expect(writes(calls)).toEqual([]);
  });

  test.each([
    ["none without the label", makePr({ body: noneBody }), "no-demand"],
    [
      "invalid flows even with the label",
      makePr({ body: "## E2E flows\n- unknown\n", labels: [previewLabel] }),
      "invalid-flows",
    ],
    [
      "a missing flows section",
      makePr({ body: "## Summary\n", labels: [previewLabel] }),
      "invalid-flows",
    ],
    ["a moved head", makePr({ sha: newerSha }), "head-moved"],
    ["a closed PR", makePr({ state: "closed" }), "pr-closed"],
    ["a draft PR", makePr({ draft: true }), "pr-draft"],
    [
      "a fork",
      makePr({
        head: {
          ref: "feat/example",
          repo: { full_name: "fork/repo", id: 7, owner: { id: 8 } },
          sha: headSha,
        },
      }),
      "pr-not-internal",
    ],
    [
      "a fork that reuses the repository name",
      makePr({
        head: {
          ref: "feat/example",
          repo: { ...repo, owner: { id: 8 } },
          sha: headSha,
        },
      }),
      "pr-not-internal",
    ],
    [
      "a base other than main",
      makePr({ base: { ref: "release", repo, sha: workflowSha } }),
      "pr-base-not-main",
    ],
    [
      "a base in another repository",
      makePr({
        base: { ref: "main", repo: { ...repo, id: 7 }, sha: workflowSha },
      }),
      "pr-base-not-main",
    ],
    [
      "the persistent nightly branch",
      makePr({ head: { ref: "e2e/nightly", repo, sha: headSha } }),
      "reserved-branch",
    ],
    [
      "the production branch",
      makePr({ head: { ref: "main", repo, sha: headSha } }),
      "reserved-branch",
    ],
    [
      "a Dependabot author",
      makePr({ user: { login: "dependabot[bot]", type: "Bot" } }),
      "pr-dependabot",
    ],
    [
      "a Dependabot branch",
      makePr({
        head: { ref: "dependabot/npm/x", repo, sha: headSha },
      }),
      "pr-dependabot",
    ],
  ])("rejects %s without failing the run", async (_name, pr, reason) => {
    const { calls, outputs, result } = await resolvePr(pr);
    expect(result.exitCode).toBe(0);
    expect(outputs).toEqual({ accepted: "false", reason });
    expect(writes(calls)).toEqual([]);
  });

  test.each([
    ["an unreadable PR", {}, "pr-unreadable"],
    [
      "a PR from another request",
      { [`pulls/${prNumber}`]: makePr({ number: 43 }) },
      "pr-unreadable",
    ],
    [
      "an invalid head ref",
      {
        [`pulls/${prNumber}`]: makePr({
          head: { ref: "feat/bad..ref", repo, sha: headSha },
        }),
      },
      "pr-unreadable",
    ],
    [
      "an unreadable label list with none",
      {
        [`pulls/${prNumber}`]: makePr({ body: noneBody, labels: [{ id: 1 }] }),
      },
      "labels-unreadable",
    ],
  ])("fails closed on %s", async (_name, fixtures, reason) => {
    const { outputs, result } = await runResolve(fixtures);
    expect(result.exitCode).not.toBe(0);
    expect(outputs).toEqual({ accepted: "false", reason });
  });

  test.each([
    [
      "a pull_request_target event",
      { GITHUB_EVENT_NAME: "pull_request_target" },
    ],
    ["another branch", { GITHUB_REF: "refs/heads/feat/example" }],
    ["an unprotected ref", { GITHUB_REF_PROTECTED: "false" }],
    ["another repository", { GITHUB_REPOSITORY_ID: "7" }],
    ["another owner", { GITHUB_REPOSITORY_OWNER_ID: "8" }],
    [
      "another workflow file",
      {
        GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main`,
      },
    ],
    [
      "a workflow from another ref",
      {
        GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/workspace-preview-request.yml@refs/heads/feat/example`,
      },
    ],
    [
      "a workflow commit other than the run's",
      { GITHUB_WORKFLOW_SHA: newerSha },
    ],
    ["the default mode", { WORKSPACE_PREVIEW_MODE: "" }],
    ["a near-miss mode", { WORKSPACE_PREVIEW_MODE: "on-demand " }],
    ["a shell-shaped PR number", { PR_NUMBER: "42;touch pwned" }],
    ["a short head SHA", { HEAD_SHA: "a".repeat(12) }],
    ["an uppercase head SHA", { HEAD_SHA: "A".repeat(40) }],
  ])("refuses %s before reading the PR", async (_name, env) => {
    const { calls, outputs, result } = await resolvePr(makePr(), env);
    expect(result.exitCode).not.toBe(0);
    expect(calls).toEqual([]);
    expect(outputs).toEqual({});
  });

  test("never runs shell text from the PR", async () => {
    const pr = makePr({
      body: "## Summary\n$(touch pwned) `touch pwned`\n\n## E2E flows\n- admin\n",
      head: { ref: "feat/$(touch-pwned)", repo, sha: headSha },
    });
    const { outputs, result } = await resolvePr(pr);
    expect(result.exitCode).toBe(0);
    expect(outputs.accepted).toBe("true");
    expect(JSON.parse(outputs.request ?? "").head_ref).toBe(
      "feat/$(touch-pwned)"
    );
  });

  const realGit = Bun.which("git") ?? "/usr/bin/git";
  const countingGit = `#!/usr/bin/env bash
set -euo pipefail
printf 'git %s\\n' "$*" >> "$GH_FIXTURES/calls.log"
exec "${realGit}" "$@"
`;

  test.each([
    ["reflected checkout shorthand", "@{-1}"],
    ["upstream shorthand", "@{u}"],
    ["reflog syntax", "main@{0}"],
    ["a NUL byte", "feat/bad\0ref"],
  ])("rejects %s before invoking git", async (_name, ref) => {
    const { calls, outputs, result } = await runResolve(
      {
        [`pulls/${prNumber}`]: makePr({
          head: { ref, repo, sha: headSha },
        }),
      },
      {},
      { git: countingGit }
    );
    expect(result.exitCode).not.toBe(0);
    expect(outputs).toEqual({ accepted: "false", reason: "pr-unreadable" });
    expect(calls.filter((call) => call.startsWith("git "))).toEqual([]);
  });

  test("checks repeated branch syntax once across live resolution reads while keeping demand fresh", async () => {
    const { calls, outputs, result } = await runResolve(
      {
        [`pulls/${prNumber}`]: makePr(),
        [`pulls/${prNumber}.read2`]: makePr({ body: "## E2E flows\n- all\n" }),
      },
      {},
      { ...changingPr, git: countingGit }
    );
    expect(result.exitCode).toBe(0);
    expect(outputs.accepted).toBe("true");
    expect(outputs.flows).toBe("all");
    expect(calls.filter((call) => call.startsWith("api "))).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith("git "))).toEqual([
      "git check-ref-format --branch feat/example",
    ]);
  });
});

describe("Workspace preview request identity", () => {
  const requestFor = async (
    pr: Json,
    env: Record<string, string> = {},
    number = prNumber
  ) => {
    const { outputs } = await runResolve({ [`pulls/${number}`]: pr }, env);
    return JSON.parse(outputs.request ?? "{}");
  };

  test("keeps one request per PR head whatever the flows or label", async () => {
    const ids = await Promise.all(
      [
        makePr({ body: "## E2E flows\n- admin\n" }),
        makePr({ body: "## E2E flows\n- all\n", labels: [previewLabel] }),
        makePr({ body: noneBody, labels: [previewLabel] }),
      ].map(async (pr) => (await requestFor(pr)).request_id)
    );
    expect(new Set(ids)).toEqual(new Set([`pr-${prNumber}-${headSha}`]));
  });

  test("keeps one environment and version per PR head whatever the flows or label", async () => {
    const environments = await Promise.all(
      [
        makePr({ body: "## E2E flows\n- admin\n" }),
        makePr({ body: "## E2E flows\n- all\n", labels: [previewLabel] }),
        makePr({ body: noneBody, labels: [previewLabel] }),
      ].map(async (pr) => JSON.stringify((await requestFor(pr)).environment))
    );
    expect(new Set(environments).size).toBe(1);
  });

  test("separates PRs and heads", async () => {
    const other = await requestFor(
      makePr({ number: 43 }),
      { PR_NUMBER: "43" },
      43
    );
    const newer = await requestFor(makePr({ sha: newerSha }), {
      HEAD_SHA: newerSha,
    });
    const current = await requestFor(makePr());
    expect(other.environment_key).toBe("pr-43");
    expect(other.request_id).not.toBe(current.request_id);
    expect(newer.environment_key).toBe(current.environment_key);
    expect(newer.request_id).not.toBe(current.request_id);
    // Another PR gets disjoint resources; a new head keeps the PR's resources
    // and gets a new version.
    expect(other.environment.environment_id).toBe("wp-a272a6-43");
    expect(other.environment.resources.services).not.toEqual(
      current.environment.resources.services
    );
    expect(newer.environment.resources).toEqual(current.environment.resources);
    expect(newer.environment.version.image_tag).not.toBe(
      current.environment.version.image_tag
    );
  });

  test("never accepts a request naming another PR's head", async () => {
    const { outputs, result } = await runResolve(
      {
        [`pulls/${prNumber}`]: makePr(),
        "pulls/43": makePr({ number: 43, sha: newerSha }),
      },
      { HEAD_SHA: headSha, PR_NUMBER: "43" }
    );
    expect(result.exitCode).toBe(0);
    expect(outputs).toEqual({ accepted: "false", reason: "head-moved" });
  });
});

describe("Workspace preview request live recheck", () => {
  test("emits the live demand when an edit lands during resolution", async () => {
    const { calls, outputs, result } = await runResolve(
      {
        [`pulls/${prNumber}`]: makePr(),
        [`pulls/${prNumber}.read2`]: makePr({ body: "## E2E flows\n- all\n" }),
      },
      {},
      changingPr
    );
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(3);
    expect(outputs.flows).toBe("all");
    expect(outputs.request_id).toBe(`pr-${prNumber}-${headSha}`);
  });

  test.each([
    ["flows drop to none", makePr({ body: noneBody }), "no-demand"],
    ["the PR closes", makePr({ state: "closed" }), "pr-closed"],
    ["the head moves", makePr({ sha: newerSha }), "head-moved"],
    ["the PR becomes a draft", makePr({ draft: true }), "pr-draft"],
  ])(
    "drops the request when %s before it is emitted",
    async (_name, changed, reason) => {
      const { outputs, result } = await runResolve(
        {
          [`pulls/${prNumber}`]: makePr(),
          [`pulls/${prNumber}.read2`]: changed,
        },
        {},
        changingPr
      );
      expect(result.exitCode).toBe(0);
      expect(outputs).toEqual({ accepted: "false", reason });
    }
  );

  test("fails rather than guess while the PR keeps changing", async () => {
    const { outputs, result } = await runResolve(
      {
        [`pulls/${prNumber}`]: makePr(),
        [`pulls/${prNumber}.read2`]: makePr({ body: "## E2E flows\n- all\n" }),
        [`pulls/${prNumber}.read3`]: makePr({ body: noneBody }),
      },
      {},
      changingPr
    );
    expect(result.exitCode).not.toBe(0);
    expect(outputs).toEqual({ accepted: "false", reason: "pr-changing" });
  });
});

describe("Workspace preview request revalidation for a later stage", () => {
  const load = () => import(previewRequest);

  test("rereads only the PR the request names, whatever else it claims", async () => {
    const { revalidatePreviewRequest } = await load();
    const seen: string[] = [];
    const live = { ok: true, request: { head_sha: newerSha } };
    const result = revalidatePreviewRequest(
      { PR_NUMBER: "1", HEAD_SHA: headSha },
      { pr_number: 43, head_sha: headSha, environment: { forged: true } },
      (env: Record<string, string>) => {
        seen.push(env.PR_NUMBER ?? "");
        return live;
      }
    );
    // The live head wins; the planner compares it with the request.
    expect(result).toEqual(live);
    expect(seen).toEqual(["43", "43"]);
  });

  test("fails closed on a malformed request or a PR that keeps changing", async () => {
    const { revalidatePreviewRequest } = await load();
    expect(
      revalidatePreviewRequest({}, { pr_number: "1; rm" }, () => {
        throw new Error("must not read");
      })
    ).toEqual({ ok: false, reason: "pr-unreadable" });
    let reads = 0;
    expect(
      revalidatePreviewRequest({}, { pr_number: 42 }, () => {
        reads += 1;
        return { ok: true, request: { flows: String(reads) } };
      })
    ).toEqual({ ok: false, reason: "pr-changing" });
  });
});

describe("Workspace preview request dispatch from PR sync", () => {
  test.each([
    ["opened", {}],
    ["reopened", { EVENT_ACTION: "reopened" }],
    ["ready_for_review", { EVENT_ACTION: "ready_for_review" }],
    ["synchronize", { EVENT_ACTION: "synchronize" }],
    ["edited", { EVENT_ACTION: "edited" }],
  ])("dispatches on %s when flows need a preview", async (_name, env) => {
    const { calls, result } = await runDispatch(makePr(), env);
    expect(result.exitCode).toBe(0);
    expect(dispatches(calls)).toEqual([expectedDispatch()]);
  });

  test("dispatches the live head, not the event's", async () => {
    const { calls } = await runDispatch(makePr({ sha: newerSha }), {
      EVENT_ACTION: "synchronize",
    });
    expect(dispatches(calls)).toEqual([expectedDispatch(newerSha)]);
  });

  test.each([
    ["the label is visible", [previewLabel]],
    ["GitHub serves the PR before the label appears", []],
  ])(
    "dispatches when the workspace-preview label is added to a none PR and %s",
    async (_name, labels) => {
      const { calls } = await runDispatch(makePr({ body: noneBody, labels }), {
        EVENT_ACTION: "labeled",
        EVENT_LABEL: "workspace-preview",
      });
      expect(dispatches(calls)).toEqual([expectedDispatch()]);
    }
  );

  test("reconciles an unchanged selection on a live labelled head after a body edit", async () => {
    const { calls } = await runDispatch(
      makePr({
        body: `Updated summary\n${noneBody}`,
        labels: [previewLabel],
        sha: newerSha,
      }),
      { EVENT_ACTION: "edited" }
    );
    expect(dispatches(calls)).toEqual([expectedDispatch(newerSha)]);
  });

  test.each([
    ["the default mode", makePr(), { WORKSPACE_PREVIEW_MODE: "" }],
    ["a near-miss mode", makePr(), { WORKSPACE_PREVIEW_MODE: "On-Demand" }],
  ])("does nothing in %s", async (_name, pr, env) => {
    const { calls, result } = await runDispatch(pr, env);
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([]);
  });

  test.each([
    ["none without the label", makePr({ body: noneBody }), {}],
    ["invalid flows", makePr({ body: "## Summary\n" }), {}],
    ["a draft", makePr({ draft: true }), {}],
    ["a closed PR", makePr({ state: "closed" }), {}],
    [
      "a fork",
      makePr({
        head: {
          ref: "feat/example",
          repo: { full_name: "fork/repo", id: 7, owner: { id: 8 } },
          sha: headSha,
        },
      }),
      {},
    ],
    [
      "a Dependabot PR",
      makePr({ user: { login: "dependabot[bot]", type: "Bot" } }),
      {},
    ],
    [
      "a base other than main",
      makePr({ base: { ref: "release", repo, sha: workflowSha } }),
      {},
    ],
    [
      "another label",
      makePr({ body: noneBody, labels: [previewLabel] }),
      { EVENT_ACTION: "labeled", EVENT_LABEL: "bug" },
    ],
    [
      "removing the only request",
      makePr({ body: noneBody }),
      { EVENT_ACTION: "unlabeled", EVENT_LABEL: "workspace-preview" },
    ],
  ])("does not dispatch for %s", async (_name, pr, env) => {
    const { calls, result } = await runDispatch(pr, env);
    expect(result.exitCode).toBe(0);
    expect(dispatches(calls)).toEqual([]);
  });

  test("fails visibly when the dispatch is refused", async () => {
    const { result } = await runStep(
      dispatchStep,
      { [`pulls/${prNumber}`]: makePr() },
      {
        ...repositoryEnv,
        EVENT_ACTION: "opened",
        PR_NUMBER: String(prNumber),
        PREVIEW_REQUEST: previewRequest,
        WORKSPACE_PREVIEW_MODE: "on-demand",
      }
    );
    expect(result.exitCode).not.toBe(0);
  });

  test.each([
    ["a title edit", { EVENT_ACTION: "edited" }],
    [
      "adding the label",
      { EVENT_ACTION: "labeled", EVENT_LABEL: "workspace-preview" },
    ],
    [
      "removing the label",
      { EVENT_ACTION: "unlabeled", EVENT_LABEL: "workspace-preview" },
    ],
  ])(
    "requests the new head when %s replaces a queued push",
    async (_name, env) => {
      const { calls, result } = await runDispatch(
        makePr({ sha: newerSha }),
        env
      );
      expect(result.exitCode).toBe(0);
      expect(dispatches(calls)).toEqual([expectedDispatch(newerSha)]);
    }
  );

  test("forwards unreadable labels to the trusted resolver for verification", async () => {
    const { calls } = await runDispatch(
      makePr({ body: noneBody, labels: null })
    );
    expect(dispatches(calls)).toEqual([expectedDispatch()]);
  });
});
