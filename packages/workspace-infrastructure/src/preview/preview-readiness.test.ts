import { expect, test } from "bun:test";
import { previewProbeRoute } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { previewSandboxProject } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewFrontendRoute } from "@deskohub/workspace-cloud-run/preview-frontend-route";
import { previewProbePath } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { HttpRouter } from "effect/http";
import * as Redacted from "effect/Redacted";

import { sandboxServiceAccount } from "../config/stack-config.test-utils";
import { previewAction } from "./preview-environment.test-utils";

// This Bun entry point also loads the protected GitHub action outside the
// infrastructure package's TypeScript root.
const { inspectRequestedPreview } = await import(
  new URL("./inspect-requested-preview.mjs", import.meta.url).href
);
const {
  beforeRepository,
  concurrentPreviews,
  setup,
  firstRollout,
  rollout,
  sha,
  host,
  writerFingerprint,
} = await previewAction("provider-inventory.test-utils");

const sameHead = () =>
  concurrentPreviews(undefined, false, [sha("a"), sha("a")]);

const databaseFor = (pr: number, environmentId: string) => ({
  secretId: `${environmentId}-database`,
  version: "4",
  endpoint: writerFingerprint(pr),
  neonProjectId: "integration-project",
  neonBranchId: `br-pr-${pr}`,
});

const sharedEnqueuer = {
  role: "roles/cloudtasks.enqueuer",
  members: [
    `serviceAccount:${sandboxServiceAccount("workspace-api", previewSandboxProject)}`,
  ],
};

// The caller, frontend and API start with separate inputs. Only the two
// synthetic HTTP requests connect them. The service env is the actual
// revision the protected inventory reads, not a proof assembled for the test.
interface Revision {
  name: string;
  service: string;
  containers: [{ env: { name: string; value?: string }[] }];
}

const serveFrontend = (pr: number, commitSha: string, revision: Revision) => {
  const expected = {
    prNumber: pr,
    headRef: `feat/pr-${pr}`,
    commitSha,
    deploymentId: `dpl_${pr}x${commitSha.slice(0, 6)}`,
    neonBranchId: `br-pr-${pr}`,
    databaseEndpoint: writerFingerprint(pr),
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing synthetic target");
  const { desired, generation } = identity;
  const database = databaseFor(pr, desired.environment_id);
  const databaseUrl = Redacted.make(
    `postgresql://ep-pr-${pr}.eu-central-1.aws.neon.tech/neondb`
  );
  const api = HttpRouter.toWebHandler(
    previewProbeRoute({
      expected,
      databaseUrl,
      env: {
        ...Object.fromEntries(
          revision.containers[0].env.map(({ name, value }) => [name, value])
        ),
        K_SERVICE: revision.service,
        K_REVISION: revision.name.split("/").at(-1),
      },
    }),
    { disableLogger: true }
  );
  const deploymentOrigin = `https://${host(pr, commitSha)}`;
  const frontend = previewFrontendRoute(
    {
      expected,
      deploymentOrigin,
      databaseUrl,
      env: {
        VERCEL_ENV: "preview",
        VERCEL_GIT_PROVIDER: "github",
        VERCEL_GIT_REPO_ID: "1015951989",
        VERCEL_URL: host(pr, commitSha),
        VERCEL_DEPLOYMENT_ID: expected.deploymentId,
        VERCEL_GIT_COMMIT_REF: expected.headRef,
        VERCEL_GIT_COMMIT_SHA: commitSha,
      },
    },
    ({ url, init, invoker, audience }) => {
      const service = desired.resources.service_origins.api;
      const tagged = service.replace(
        "https://",
        `https://${desired.version.revision_tag}---`
      );
      if (
        url !== tagged + previewProbePath ||
        audience !== service ||
        invoker !== desired.resources.service_accounts["frontend-invoker"]
      ) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return api.handler(new Request(url, init));
    }
  );
  const calls: string[] = [];
  const sendFrontend = (url: string, init: RequestInit) => {
    calls.push(url);
    return frontend(new Request(url, init));
  };
  const observed = (flows: string) => ({
    state: "observed",
    pr_number: pr,
    head_sha: commitSha,
    generation,
    flows,
    run_e2e: flows !== "none",
  });
  return {
    observed,
    database,
    sendFrontend,
    calls,
    dispose: api.dispose,
    url: deploymentOrigin + previewProbePath,
  };
};

test("two same-head requests traverse both handlers, then only the pushed PR needs a rollout", async () => {
  const {
    suite,
    runs: [own, sibling],
    serve,
  } = sameHead();
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [{ name: "workspace-preview" }];
  const a = serveFrontend(1, sha("a"), own.deployed.api.revision);
  const b = serveFrontend(2, sha("a"), sibling.deployed.api.revision);
  const first = () => inspectRequestedPreview({ ...own.options, ...a });
  const second = () => inspectRequestedPreview({ ...sibling.options, ...b });
  try {
    expect(await Promise.all([first(), second()])).toEqual([
      a.observed("none"),
      b.observed("admin"),
    ]);
    expect(a.calls).toEqual([a.url]);
    expect(b.calls).toEqual([b.url]);
    expect(a.observed("none").generation).not.toBe(
      b.observed("admin").generation
    );

    // Reuse the same deployment for a different selection on the same head.
    pr.body = "## E2E flows\n- all\n";
    expect(await first()).toEqual(a.observed("all"));
    const next = sha("b");
    suite.approvals.shift();
    const candidate = suite.add(1, next, null);
    const digest = suite.publish(candidate);
    const current = {
      ...own.options,
      env: { ...own.options.env, HEAD_SHA: next },
    };
    expect(await first()).toEqual({ state: "refused", reason: "head-moved" });
    expect(
      await Promise.all([
        inspectRequestedPreview({ ...current, ...a }),
        second(),
      ])
    ).toEqual([
      { state: "provision-required", action: "update" },
      b.observed("admin"),
    ]);
    expect(a.calls).toHaveLength(2);
    // Simulate rollout completion without changing the sibling's inventory.
    const { deployed } = serve(candidate.requested.environment, {
      digest,
      deployment: suite.approvals.at(-1).vercel_deployment_id,
    });
    const updated = serveFrontend(1, next, deployed.api.revision);
    try {
      expect(updated.observed("admin").generation).not.toBe(
        a.observed("all").generation
      );
      expect(
        await Promise.all([
          inspectRequestedPreview({ ...current, ...updated }),
          second(),
        ])
      ).toEqual([updated.observed("admin"), b.observed("admin")]);
      expect(updated.calls).toEqual([updated.url]);
      expect(b.calls).toEqual([b.url, b.url, b.url]);
      expect(suite.writes).toEqual([]);
    } finally {
      await updated.dispose();
    }
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
});

test("no demand skips before provider reads and stale, invalid or untrusted requests fail closed", async () => {
  const suite = setup();
  const { options } = firstRollout(suite, 1);
  const pr = suite.world.prs.get(1);
  let providerCalls = 0;
  const unexpected = () => {
    providerCalls++;
    throw new Error("Unexpected provider call");
  };
  const inspect = (env = options.env) =>
    inspectRequestedPreview({
      ...options,
      env,
      request: unexpected,
      connectCoordinator: unexpected,
      sendFrontend: unexpected,
    });
  pr.body = "## E2E flows\n- none\n";
  expect(await inspect()).toEqual({ state: "skipped", reason: "no-demand" });
  expect(await inspect({ ...options.env, HEAD_SHA: sha("b") })).toEqual({
    state: "refused",
    reason: "head-moved",
  });
  pr.labels = null;
  expect(await inspect()).toEqual({
    state: "refused",
    reason: "labels-unreadable",
  });
  pr.labels = [{ name: "workspace-preview" }];
  for (const body of [
    "",
    "## E2E flows\n- none\n- admin\n",
    "## E2E flows\n- made-up\n",
  ]) {
    pr.body = body;
    expect(await inspect()).toEqual({
      state: "refused",
      reason: "invalid-flows",
    });
  }
  pr.body = "## E2E flows\n- admin\n";
  for (const change of [
    { WORKSPACE_PREVIEW_MODE: undefined },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REPOSITORY: "someone/else" },
    { HEAD_SHA: sha("b") },
    { GITHUB_WORKFLOW_REF: "different.yml" },
  ]) {
    expect((await inspect({ ...options.env, ...change })).state).toBe(
      "refused"
    );
  }
  pr.state = "closed";
  expect(await inspect()).toEqual({ state: "refused", reason: "pr-closed" });
  expect(providerCalls).toBe(0);
});

test("the first requested repository needs an approved empty preview and still cannot claim a build", async () => {
  const suite = setup();
  const first = beforeRepository(suite, 1);
  const second = beforeRepository(suite, 2, {}, (url: URL) => {
    if (url.hostname === "artifactregistry.googleapis.com") {
      return new Response(null, { status: 404 });
    }
  });
  const result = await Promise.all(
    [first, second].map(({ options }) => inspectRequestedPreview(options))
  );
  expect(result).toEqual([
    { state: "repository-required" },
    { state: "refused", reason: "registry-unverified" },
  ]);
  expect(suite.writes).toEqual([]);
});

test("demand must remain current through the final repository read", async () => {
  const suite = setup();
  let reads = 0;
  const { options } = beforeRepository(suite, 1, {}, (url: URL) => {
    if (url.hostname === "artifactregistry.googleapis.com" && ++reads === 2) {
      suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
    }
  });
  expect(await inspectRequestedPreview(options)).toEqual({
    state: "refused",
    reason: "checkpoint-stale",
  });
  expect(suite.writes).toEqual([]);
});

test("creation requires an empty stage, and no observation can claim a missing image", async () => {
  const suite = setup();
  const { options, calls } = firstRollout(suite, 1);
  const missing = rollout(suite, suite.add(2, sha("b"), null));
  expect(
    await Promise.all([
      inspectRequestedPreview(options),
      inspectRequestedPreview(missing.options),
    ])
  ).toEqual([
    { state: "provision-required", action: "create" },
    { state: "refused", reason: "image-required" },
  ]);
  expect(calls.filter((call: string) => call === "stage")).toHaveLength(4);
  expect(suite.writes).toEqual([]);
  const occupied = firstRollout(setup(), 1, {}, () => ({
    nextPageToken: "unconfirmed",
  }));
  expect(await inspectRequestedPreview(occupied.options)).toEqual({
    state: "refused",
    reason: "stage-not-verified-empty",
  });
});

test("two same-head requests verify separate stages and refuse a stale database pin", async () => {
  const suite = setup();
  const a = firstRollout(suite, 1);
  const b = firstRollout(suite, 2);
  expect(a.desired.environment_id).not.toEqual(b.desired.environment_id);
  const create = { state: "provision-required", action: "create" };
  expect(
    await Promise.all(
      [a, b].map(({ options }) => inspectRequestedPreview(options))
    )
  ).toEqual([create, create]);
  expect(
    await inspectRequestedPreview({
      ...a.options,
      database: databaseFor(1, a.desired.environment_id),
    })
  ).toEqual({ state: "refused", reason: "provision-unverified" });
  expect(suite.writes).toEqual([]);
});

test("a prepared stage cannot hide new resources or a change to the requested flows", async () => {
  const occupied = firstRollout(setup(), 1, {}, (read: number) =>
    read === 3 ? { nextPageToken: "unconfirmed" } : undefined
  );
  expect(await inspectRequestedPreview(occupied.options)).toEqual({
    state: "refused",
    reason: "stage-not-verified-empty",
  });
  const suite = setup();
  const changed = firstRollout(suite, 1, {}, (read: number) => {
    if (read === 3) suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
  });
  expect(await inspectRequestedPreview(changed.options)).toEqual({
    state: "refused",
    reason: "request-stale",
  });
  expect(suite.writes).toEqual([]);
});

test("an update requires the serving version and the same PR's independently pinned database", async () => {
  const {
    suite,
    runs: [own, sibling],
  } = concurrentPreviews(undefined, true, [sha("a"), sha("a")]);
  const database = databaseFor(1, own.desired.environment_id);
  for (const pin of [
    undefined,
    databaseFor(2, sibling.desired.environment_id),
    { ...database, version: "5" },
    { ...database, endpoint: writerFingerprint(2) },
  ]) {
    expect(
      await inspectRequestedPreview({ ...own.options, database: pin })
    ).toEqual({ state: "refused", reason: "provision-unverified" });
  }
  expect(await inspectRequestedPreview({ ...own.options, database })).toEqual({
    state: "provision-required",
    action: "update",
  });
  expect(suite.writes).toEqual([]);
});

test("project-wide enqueue access or an unreadable policy blocks creation, update and reuse", async () => {
  const {
    suite,
    runs: [own, sibling],
  } = concurrentPreviews(undefined, true, [sha("a"), sha("a")]);
  const first = firstRollout(suite, 3);
  const b = serveFrontend(2, sha("a"), sibling.deployed.api.revision);
  try {
    const database = databaseFor(1, own.desired.environment_id);
    for (const [bindings, reason] of [
      [[sharedEnqueuer], "project-queue-enqueuer"],
      [null, "project-queue-unverified"],
    ]) {
      suite.projectPolicy.bindings = bindings;
      for (const input of [
        first.options,
        { ...own.options, database },
        { ...sibling.options, ...b },
      ]) {
        expect(await inspectRequestedPreview(input)).toEqual({
          state: "refused",
          reason,
        });
      }
    }
    expect(b.calls).toEqual([]);
    expect(suite.writes).toEqual([]);
  } finally {
    await b.dispose();
  }
});

test("a project grant added during the second stage inspection blocks creation", async () => {
  const suite = setup();
  const first = firstRollout(suite, 1, {}, (read: number) => {
    if (read === 3) suite.projectPolicy.bindings = [sharedEnqueuer];
  });
  expect(await inspectRequestedPreview(first.options)).toEqual({
    state: "refused",
    reason: "project-queue-enqueuer",
  });
  expect(suite.writes).toEqual([]);
});

test("an update with an unverified serving image never reports provision-required", async () => {
  const {
    runs: [own],
    suite,
  } = concurrentPreviews(undefined, true);
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    own.deployed[role].revision.containers[0].image =
      `${own.desired.resources.image_repository}@sha256:${"f".repeat(64)}`;
  }
  expect(await inspectRequestedPreview(own.options)).toEqual({
    state: "refused",
    reason: "previous-image-unverified",
  });
  expect(suite.writes).toEqual([]);
});

test("a reused rollout must prove its own database and frontend on every attempt", async () => {
  const {
    suite,
    runs: [own, sibling],
  } = sameHead();
  const a = serveFrontend(1, sha("a"), own.deployed.api.revision);
  const b = serveFrontend(2, sha("a"), sibling.deployed.api.revision);
  const refused = { state: "refused", reason: "probe-unverified" };
  try {
    expect(await inspectRequestedPreview(own.options)).toEqual({
      state: "refused",
      reason: "probe-unconfigured",
    });
    for (const database of [b.database, { ...a.database, version: "5" }]) {
      expect(
        await inspectRequestedPreview({ ...own.options, ...a, database })
      ).toEqual(refused);
    }
    expect(a.calls).toEqual([]);
    // Feed the controller a valid answer actually produced by the sibling.
    expect(
      await inspectRequestedPreview({
        ...own.options,
        database: a.database,
        sendFrontend: (_: string, init: RequestInit) =>
          b.sendFrontend(b.url, init),
      })
    ).toEqual(refused);
    expect(b.calls).toEqual([b.url]);
    expect(
      await inspectRequestedPreview({
        ...own.options,
        ...a,
        sendFrontend: () => {
          throw new Error("private provider details");
        },
      })
    ).toEqual(refused);
    expect(
      await inspectRequestedPreview({
        ...own.options,
        ...a,
        requested: sibling.options.requested,
        readLease: () => undefined,
        readApprovals: () => [],
        deploymentOrigin: b.url,
      })
    ).toEqual(a.observed("admin"));
    expect(a.calls).toEqual([a.url]);
    expect(suite.writes).toEqual([]);
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
});

for (const change of [
  "approval withdrawn",
  "lease lost",
  "rerun",
  "build changed",
  "service row rewritten",
  "frontend grant replaced",
  "frontend provider disabled",
  "database grant replaced",
  "version changed",
  "project enqueue permission granted",
  "demand withdrawn",
  "head moved",
  "flow selection changed",
]) {
  test(`a successful probe cannot hide a change during the exchange: ${change}`, async () => {
    const {
      suite,
      queues,
      runs: [own],
    } = sameHead();
    const a = serveFrontend(1, sha("a"), own.deployed.api.revision);
    const pr = suite.world.prs.get(1);
    let status = 0;
    const sendFrontend = async (url: string, init: RequestInit) => {
      const reply = await a.sendFrontend(url, init);
      status = reply.status;
      switch (change) {
        case "approval withdrawn":
          suite.approvals.shift();
          break;
        case "lease lost":
          own.lease.acquired = false;
          break;
        case "rerun":
          own.candidate.run.run_attempt++;
          break;
        case "build changed":
          own.candidate.entry.generation = "222";
          break;
        case "service row rewritten":
          queues.putObject(own.serviceRows.api.key, own.serviceRows.api.row);
          break;
        case "frontend grant replaced":
          own.frontend.policy.etag = "AQI=";
          break;
        case "frontend provider disabled":
          suite.federation.provider.disabled = true;
          break;
        case "database grant replaced":
          own.accessPolicy.etag = "replacement";
          break;
        case "version changed":
          own.metadata.etag = '"replacement"';
          break;
        case "project enqueue permission granted":
          suite.projectPolicy.bindings = [sharedEnqueuer];
          break;
        case "demand withdrawn":
          pr.body = "## E2E flows\n- none\n";
          break;
        case "head moved":
          pr.head.sha = sha("f");
          break;
        case "flow selection changed":
          pr.body = "## E2E flows\n- account\n";
          break;
      }
      return reply;
    };
    try {
      const result = await inspectRequestedPreview({
        ...own.options,
        database: a.database,
        sendFrontend,
      });
      expect(status).toBe(200);
      expect(result.state).toBe("refused");
      expect(Object.keys(result).sort()).toEqual(["reason", "state"]);
      if (change === "flow selection changed") {
        expect(result.reason).toBe("request-stale");
        expect(await inspectRequestedPreview({ ...own.options, ...a })).toEqual(
          a.observed("account")
        );
      }
      expect(suite.writes).toEqual([]);
    } finally {
      await a.dispose();
    }
  });
}
