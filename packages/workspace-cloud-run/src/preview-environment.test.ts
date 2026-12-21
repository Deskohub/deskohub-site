import { describe, expect, mock, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  environmentIdPattern,
  namesPreviewEnvironmentResource,
  previewAccountLogicalIds,
  previewCloudTasksAgent,
  previewDatabaseSecretLogicalIds,
  previewDeliveryGrantProps,
  previewDeliveryStep,
  previewDeliverySteps,
  previewDeploymentSecret,
  previewEnvironmentId,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewEnvironmentVersion,
  previewFoundationLogicalIds,
  previewFoundationSecrets,
  previewFrontendGrantLogicalId,
  previewFrontendPool,
  previewFrontendPrincipal,
  previewFrontendProvider,
  previewImageRegistry,
  previewInitialServiceDependents,
  previewPublishingDependents,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
  previewRecordPlan,
  previewRecordRemoval,
  previewRecordStack,
  previewRegistryProps,
  previewRevisionTag,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  previewSettingsSecretLogicalIds,
  sandboxSecretIdFromName,
} from "./preview-environment.mjs";
import {
  manualPreviewRefusedServices,
  nightlyWorkerServices,
  previewAutomationQueues,
  previewBackendBranchTag,
  previewCacheInvalidationQueue,
  previewServiceOrigin,
  previewTopicQueues,
  taggedCloudRunOrigin,
} from "./preview-generation";
import { deskohubRepositoryId } from "./preview-proof-target";
import * as sha256 from "./sha256.mjs";
import { sha256Hex } from "./sha256.mjs";

const repositoryId = 1015951989;
const sha = (char: string) => char.repeat(40);
const request = (prNumber: number, headSha = sha("a"), headRef = "feat/x") => ({
  repository_id: repositoryId,
  pr_number: prNumber,
  head_sha: headSha,
  head_ref: headRef,
});

/** Every name one environment owns, across all provider namespaces. */
const ownedNames = (prNumber: number) => {
  const resources = previewEnvironmentResources({ repositoryId, prNumber });
  return [
    ...Object.values(resources.services),
    ...Object.values(resources.service_accounts),
    ...Object.values(resources.queues),
    resources.image_repository,
    previewEnvironmentSecretId(resources.environment_id, "database"),
    previewEnvironmentSecretId(resources.environment_id, "settings"),
    `${resources.state.stack}/${resources.state.stage}/`,
  ];
};

describe("preview environment identity", () => {
  test("scopes the ID to the repository and the PR", () => {
    expect(previewEnvironmentId({ repositoryId, prNumber: 1878 })).toBe(
      "wp-a272a6-1878"
    );
    expect(previewEnvironmentId({ repositoryId: 1, prNumber: 1878 })).not.toBe(
      "wp-a272a6-1878"
    );
  });

  test.each([
    [{ repositoryId, prNumber: 0 }],
    [{ repositoryId, prNumber: "12a" }],
    [{ repositoryId, prNumber: 1_000_000_000 }],
    [{ repositoryId: "x", prNumber: 1 }],
  ])("refuses an unusable scope %#", (scope) => {
    expect(() => previewEnvironmentId(scope)).toThrow();
  });

  test("gives concurrent PRs disjoint names, even where one number prefixes another", () => {
    const prs = [1, 12, 123, 1878, 999_999_999];
    const names = prs.flatMap(ownedNames);
    expect(new Set(names).size).toBe(names.length);
    for (const pr of prs) {
      const { secret_prefix } = previewEnvironmentResources({
        repositoryId,
        prNumber: pr,
      });
      const others = prs.filter((other) => other !== pr).flatMap(ownedNames);
      expect(others.filter((name) => name.startsWith(secret_prefix))).toEqual(
        []
      );
    }
  });

  test("the frontend invokes only through a dedicated per-PR identity", () => {
    const { service_accounts: accounts } = previewEnvironmentResources({
      repositoryId,
      prNumber: 1878,
    });
    expect(accounts["frontend-invoker"].split("@")).toEqual([
      "wp-a272a6-1878-front-inv",
      "deskohub-workspace-sandbox.iam.gserviceaccount.com",
    ]);
  });

  test("never names a pilot, retired, nightly or production resource", () => {
    const names = [1, 1878, 999_999_999].flatMap(ownedNames);
    const reserved = new Set<string>([
      ...manualPreviewRefusedServices,
      ...Object.values(nightlyWorkerServices),
      ...Object.values(previewAutomationQueues),
      previewCacheInvalidationQueue.queueId,
      ...Object.values(previewTopicQueues).map((queue) => queue.queueId),
    ]);
    for (const name of names) {
      expect(reserved.has(name)).toBe(false);
      expect(name.startsWith("workspace-")).toBe(false);
    }
  });

  test("fits Cloud Run, IAM and tag limits at the largest PR number", () => {
    const resources = previewEnvironmentResources({
      repositoryId,
      prNumber: 999_999_999,
    });
    for (const origin of Object.values(resources.service_origins)) {
      expect(taggedCloudRunOrigin(origin, "c-0123456789abcdef")).toBeString();
    }
    for (const account of Object.values(resources.service_accounts)) {
      expect(account.split("@")[0]?.length).toBeLessThanOrEqual(30);
    }
    const version = previewEnvironmentVersion(
      resources.environment_id,
      sha("f")
    );
    expect(version.image_tag.length).toBeLessThanOrEqual(128);
    expect(version.revision_tag).toMatch(/^c-[0-9a-f]{16}$/);
  });

  test("revision tags identify a checked commit prefix across preview updates", () => {
    const id = previewEnvironmentId({ repositoryId, prNumber: 1878 });
    const commit = "0123456789abcdef" + "e".repeat(24);
    const collision = "0123456789abcdef" + "0".repeat(24);
    expect(previewRevisionTag(commit)).toBe("c-0123456789abcdef");
    expect(previewEnvironmentVersion(id, commit).revision_tag).toBe(
      previewRevisionTag(collision)
    );
    expect(previewRevisionTag(sha("d"))).not.toBe(previewRevisionTag(commit));
    for (const invalid of [
      commit.slice(0, 16),
      commit.toUpperCase(),
      commit + "0",
      "",
    ]) {
      expect(() => previewRevisionTag(invalid)).toThrow();
    }
  });

  test("refuses secret purposes that could reach into another PR's names", () => {
    const id = previewEnvironmentId({ repositoryId, prNumber: 1 });
    expect(previewEnvironmentSecretId(id, "dotypos-client-id")).toBe(
      `${id}-dotypos-client-id`
    );
    for (const purpose of ["2-database", "", "-x", "Database", "a--b"]) {
      expect(() => previewEnvironmentSecretId(id, purpose)).toThrow();
    }
  });
});

describe("preview environment version and branch", () => {
  test("depends on the head SHA, not on the head ref", () => {
    const first = desiredPreviewEnvironment(request(1878, sha("a"), "feat/x"));
    const renamed = desiredPreviewEnvironment(
      request(1878, sha("a"), "feat/y")
    );
    const pushed = desiredPreviewEnvironment(request(1878, sha("b"), "feat/x"));
    expect(renamed.version).toEqual(first.version);
    expect(renamed.resources).toEqual(first.resources);
    expect(pushed.resources).toEqual(first.resources);
    expect(pushed.version.image_tag).not.toBe(first.version.image_tag);
  });

  test("gives the same SHA on different PRs different images", () => {
    const one = desiredPreviewEnvironment(request(1, sha("a")));
    const two = desiredPreviewEnvironment(request(2, sha("a")));
    expect(one.version.head_sha).toBe(two.version.head_sha);
    expect(one.version.image_tag).not.toBe(two.version.image_tag);
    expect(one.resources.image_repository).not.toBe(
      two.resources.image_repository
    );
  });

  test("owns the entire Docker repository across a PR's updates", () => {
    const resources = desiredPreviewEnvironment(request(1878)).resources;
    const name =
      "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/wp-a272a6-1878-images";
    const registryUri =
      "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/wp-a272a6-1878-images";
    expect(previewImageRegistry(resources.environment_id)).toEqual({
      id: "wp-a272a6-1878-images",
      name,
      registryUri,
      image: `${registryUri}/backend`,
      packageName: `${name}/packages/backend`,
    });
    expect(resources.image_repository).toBe(`${registryUri}/backend`);
    expect(previewRegistryProps({ repositoryId, prNumber: 1878 })).toEqual({
      repositoryId: "wp-a272a6-1878-images",
      location: resources.region,
      format: "DOCKER",
      mode: "STANDARD_REPOSITORY",
      labels: resources.labels,
      dockerConfig: { immutableTags: true },
    });
    for (const id of [
      "wp-a272a6-0",
      "workspace-api-preview",
      "wp-a272a6-1/other",
      "wp-a272a6-1\n",
    ]) {
      expect(() => previewImageRegistry(id)).toThrow();
    }
  });

  test("binds the lease, Vercel and the integration's Neon branch to the live head ref", () => {
    expect(desiredPreviewEnvironment(request(1878)).branch).toEqual({
      head_ref: "feat/x",
      lease_branch: "feat/x",
      vercel_git_branch: "feat/x",
      neon_branch_name: "preview/feat/x",
      backend_branch_tag: previewBackendBranchTag("feat/x"),
    });
  });

  test("refuses a malformed head", () => {
    expect(() =>
      desiredPreviewEnvironment(request(1, "A".repeat(40)))
    ).toThrow();
    expect(() =>
      desiredPreviewEnvironment(request(1, sha("a"), "refs/heads/x"))
    ).toThrow();
  });
});

test("recognizes only complete Secret Manager names in the sandbox", () => {
  const id = "wp-a272a6-17-database";
  for (const project of ["deskohub-workspace-sandbox", "759037106024"]) {
    expect(sandboxSecretIdFromName(`projects/${project}/secrets/${id}`)).toBe(
      id
    );
  }
  for (const name of [
    undefined,
    null,
    123,
    id,
    `projects/759037106025/secrets/${id}`,
    `projects/other/secrets/${id}`,
    `projects/759037106024/secrets/${id}/versions/1`,
    "projects/759037106024/secrets/",
    `projects/759037106024/secrets/${"s".repeat(256)}`,
    `projects/759037106024/secrets/${id}\n`,
  ])
    expect(sandboxSecretIdFromName(name)).toBeUndefined();
});

describe("preview frontend Workload Identity", () => {
  test("names one deployment subject in the dedicated sandbox pool", () => {
    expect(previewFrontendPool).toBe(
      "projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments"
    );
    expect(previewFrontendProvider).toBe(
      `${previewFrontendPool}/providers/vercel`
    );
    expect(
      environmentIdPattern.test(previewFrontendPool.split("/").at(-1) ?? "")
    ).toBe(false);
    expect(previewFrontendPrincipal("dpl_Synthetic1878")).toBe(
      `principal://iam.googleapis.com/${previewFrontendPool}/subject/dpl_Synthetic1878`
    );
    expect(previewFrontendPrincipal(`dpl_${"a".repeat(64)}`)).toEndWith(
      `/subject/dpl_${"a".repeat(64)}`
    );
  });

  test.each([
    ["no ID", "dpl_"],
    ["a longer ID", `dpl_${"a".repeat(65)}`],
    ["another prefix", "DPL_abc"],
    ["a separator", "dpl_abc-def"],
    ["a path", "dpl_abc/def"],
    ["a trailing newline", "dpl_abc\n"],
    ["a wildcard", "*"],
    ["a boxed string", new String("dpl_abc")],
    ["a number", 1878],
    ["nothing", undefined],
  ])("refuses %s", (_, deploymentId) => {
    expect(() => previewFrontendPrincipal(deploymentId)).toThrow(
      "Invalid deployment ID."
    );
  });
});

describe("per-PR resource names", () => {
  const resources = previewEnvironmentResources({ repositoryId, prNumber: 12 });
  const tasksOrigin = resources.service_origins["tasks-worker"];

  test("recognizes a PR's services, origins, tagged origins and accounts", () => {
    for (const name of [
      ...Object.values(resources.services),
      ...Object.values(resources.service_origins),
      ...Object.values(resources.service_accounts),
      taggedCloudRunOrigin(tasksOrigin, "c-0123456789abcdef"),
      `${tasksOrigin}/api/queues/workspace/paid-fulfillment`,
      tasksOrigin.toUpperCase(),
      `${tasksOrigin}.`,
      `${taggedCloudRunOrigin(tasksOrigin, "c-0123456789abcdef")}./api/queues`,
      resources.service_accounts["tasks-invoker"].toUpperCase(),
      `http://${new URL(tasksOrigin).host}`,
      tasksOrigin.replace("europe-west1", "europe-west3"),
    ]) {
      expect(namesPreviewEnvironmentResource(name)).toBe(true);
    }
  });

  test("ignores pilot, nightly, production and unrelated names", () => {
    const pilotOrigin = previewServiceOrigin("tasks-worker");
    for (const name of [
      ...manualPreviewRefusedServices,
      ...Object.values(nightlyWorkerServices),
      pilotOrigin,
      taggedCloudRunOrigin(pilotOrigin, "g-0123456789abcdef"),
      "workspace-api",
      "https://workspace-tasks-123456789012.europe-west1.run.app",
      resources.environment_id,
      "wp-a272a6-12",
      "wp-a272a6-0-api",
      "wp-a272a-12-api",
      "wp-a272a6-12-1api",
      `https://${resources.services["tasks-worker"]}.example.test`,
      `https://${resources.services["tasks-worker"]}-123456789012.europe-west1.run.app`,
      `https://${resources.services["tasks-worker"]}-${"759037106024"}.europe-west1.run.app.example.test`,
      resources.service_accounts.api.replace(
        "deskohub-workspace-sandbox",
        "deskohub-workspace-production"
      ),
      "",
      "not a url",
      undefined,
      null,
      12,
      new String(resources.services.api),
    ]) {
      expect(namesPreviewEnvironmentResource(name)).toBe(false);
    }
  });
});

describe("preview deployment secret", () => {
  const environmentId = previewEnvironmentId({ repositoryId, prNumber: 1878 });
  const deploymentId = "dpl_Synthetic1878";
  const hash = sha256Hex(deploymentId);
  const untyped = (...args: unknown[]) =>
    Reflect.apply(previewDeploymentSecret, undefined, args);

  test("names version 1 of the deployment's runtime secret in the sandbox", () => {
    const secretId = `${environmentId}-runtime-${hash}`;
    const name = `projects/759037106024/secrets/${secretId}`;
    const key = hash.slice(0, 40);
    expect(previewDeploymentSecret(environmentId, deploymentId)).toEqual({
      secretId,
      name,
      version: `${name}/versions/1`,
      principal: previewFrontendPrincipal(deploymentId),
      logicalIds: {
        secret: `PreviewRecord${key}`,
        api: `PreviewRecordApi${key}`,
        worker: `PreviewRecordWorker${key}`,
        frontend: `PreviewRecordFrontend${key}`,
      },
    });
    expect(secretId).toBe(
      previewEnvironmentSecretId(environmentId, `runtime-${hash}`)
    );
    expect(sandboxSecretIdFromName(name)).toBe(secretId);
  });

  test("is deeply frozen", () => {
    const secret = previewDeploymentSecret(environmentId, deploymentId);
    expect(Object.isFrozen(secret)).toBe(true);
    expect(Object.isFrozen(secret.logicalIds)).toBe(true);
    expect(() => {
      Reflect.set(secret.logicalIds, "secret", "Other");
    }).not.toThrow();
    expect(secret.logicalIds.secret).toStartWith("PreviewRecord");
  });

  test("keeps every logical ID under 63 characters at the longest inputs", () => {
    const longest = previewDeploymentSecret(
      previewEnvironmentId({ repositoryId, prNumber: 999_999_999 }),
      `dpl_${"z".repeat(64)}`
    );
    for (const id of Object.values(longest.logicalIds)) {
      expect(id.length).toBeLessThan(63);
      expect(id).toMatch(/^PreviewRecord(?:Api|Worker|Frontend)?[0-9a-f]{40}$/);
    }
  });

  test("gives each deployment of a PR and each PR of a deployment its own names", () => {
    const secrets = [
      previewDeploymentSecret(environmentId, deploymentId),
      previewDeploymentSecret(environmentId, "dpl_Synthetic1879"),
      previewDeploymentSecret(
        previewEnvironmentId({ repositoryId, prNumber: 1879 }),
        deploymentId
      ),
    ];
    for (const field of ["secretId", "name", "version"] as const) {
      expect(new Set(secrets.map((secret) => secret[field])).size).toBe(3);
    }
    expect(
      new Set(secrets.map(({ logicalIds }) => logicalIds.secret)).size
    ).toBe(2);
    expect(secrets[0]?.principal).toBe(secrets[2]?.principal);
    expect(secrets[0]?.principal).not.toBe(secrets[1]?.principal);
  });

  test.each([
    ["a boxed environment", new String(environmentId), deploymentId],
    ["a padded environment", ` ${environmentId}`, deploymentId],
    ["an environment with a newline", `${environmentId}\n`, deploymentId],
    ["an environment with a suffix", `${environmentId}-api`, deploymentId],
    ["a pilot name", "workspace-sandbox", deploymentId],
    ["no environment", undefined, deploymentId],
    ["a boxed deployment", environmentId, new String(deploymentId)],
    ["a deployment with a newline", environmentId, `${deploymentId}\n`],
    ["a longer deployment", environmentId, `dpl_${"a".repeat(65)}`],
    ["a deployment path", environmentId, "dpl_abc/def"],
    ["a wildcard deployment", environmentId, "*"],
    ["no deployment", environmentId, undefined],
  ])("refuses %s with a TypeError", (_, environment, deployment) => {
    expect(() => untyped(environment, deployment)).toThrow(TypeError);
  });
});

describe("preview record plan", () => {
  const first = "dpl_Synthetic1878";
  const second = "dpl_Synthetic1879";
  const untyped = (...args: unknown[]) =>
    Reflect.apply(previewRecordPlan, undefined, args);
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: 1878,
  });
  const idsOf = (deploymentId: string) =>
    previewDeploymentSecret(resources.environment_id, deploymentId).logicalIds;

  /** Every own property, at any depth, is frozen. */
  const isDeeplyFrozen = (plan: ReturnType<typeof previewRecordPlan>) => {
    const pending: Array<unknown> = [plan];
    for (const value of pending) {
      if (!(value instanceof Object)) continue;
      if (!Object.isFrozen(value)) return false;
      pending.push(
        ...Reflect.ownKeys(value).map((key) => Reflect.get(value, key))
      );
    }
    return true;
  };

  test("names its own stack in the per-PR state bucket", () => {
    expect(previewRecordStack).toBe("DeskohubWorkspacePreviewRecord");
    expect(previewRecordPlan(1878, []).resources.state).toEqual({
      bucket: "deskohub-workspace-sandbox-preview-environments-state",
      stack: "DeskohubWorkspacePreviewEnvironment",
      stage: resources.environment_id,
    });
  });

  test("retires every record with an empty plan of the PR's canonical names", () => {
    for (const prNumber of [1878, "1878"]) {
      const plan = previewRecordPlan(prNumber, []);
      expect(plan).toEqual({ resources, records: [], logicalIds: [] });
      expect(isDeeplyFrozen(plan)).toBe(true);
    }
  });

  type Reader = "api" | "worker" | "frontend";
  const phaseEdges: ReadonlyArray<
    readonly [
      "empty" | "services" | "frontend",
      ReadonlyArray<Reader>,
      ReadonlyArray<readonly [Reader, ReadonlyArray<Reader>]>,
    ]
  > = [
    ["empty", [], []],
    [
      "services",
      ["api", "worker"],
      [
        ["api", []],
        ["worker", []],
      ],
    ],
    [
      "frontend",
      ["api", "worker", "frontend"],
      [
        ["api", ["frontend"]],
        ["worker", ["frontend"]],
        ["frontend", []],
      ],
    ],
  ];
  test.each(phaseEdges)(
    "declares the %s phase's secret and readers with their direct edges",
    (phase, readers, readerEdges) => {
      const ids = idsOf(first);
      const plan = previewRecordPlan(1878, [{ deploymentId: first, phase }]);
      expect(plan.records).toEqual([
        {
          deploymentId: first,
          phase,
          identity: previewDeploymentSecret(resources.environment_id, first),
          readers,
          dependents: {
            [ids.secret]: readers.map((reader) => ids[reader]),
            ...Object.fromEntries(
              readerEdges.map(([reader, downs]) => [
                ids[reader],
                downs.map((down) => ids[down]),
              ])
            ),
          },
        },
      ]);
      expect(plan.logicalIds).toEqual([
        ids.secret,
        ...readers.map((reader) => ids[reader]),
      ]);
      expect(Object.keys(plan.records[0]?.dependents ?? {})).toEqual(
        plan.logicalIds
      );
      expect(isDeeplyFrozen(plan)).toBe(true);
    }
  );

  test.each(["empty", "services", "frontend"] as const)(
    "keeps an outgoing services record before an incoming %s record, with no edge between them",
    (phase) => {
      const plan = previewRecordPlan(1878, [
        { deploymentId: first, phase: "services" },
        { deploymentId: second, phase },
      ]);
      const [outgoing, incoming] = plan.records;
      expect(plan.records.map(({ deploymentId }) => deploymentId)).toEqual([
        first,
        second,
      ]);
      expect(outgoing).toEqual(
        previewRecordPlan(1878, [{ deploymentId: first, phase: "services" }])
          .records[0]
      );
      expect(incoming).toEqual(
        previewRecordPlan(1878, [{ deploymentId: second, phase }]).records[0]
      );
      expect(plan.logicalIds).toEqual([
        ...Object.keys(outgoing?.dependents ?? {}),
        ...Object.keys(incoming?.dependents ?? {}),
      ]);
      const own = (record: typeof outgoing) =>
        new Set(Object.keys(record?.dependents ?? {}));
      for (const record of plan.records) {
        for (const downs of Object.values(record.dependents)) {
          for (const down of downs) expect(own(record).has(down)).toBe(true);
        }
      }
      expect(isDeeplyFrozen(plan)).toBe(true);
    }
  );

  test.each(["services", "frontend"] as const)(
    "keeps an outgoing empty record before an incoming %s record, with no edge between them",
    (phase) => {
      const plan = previewRecordPlan(1878, [
        { deploymentId: first, phase: "empty" },
        { deploymentId: second, phase },
      ]);
      const [outgoing, incoming] = plan.records;
      expect(outgoing).toEqual(
        previewRecordPlan(1878, [{ deploymentId: first, phase: "empty" }])
          .records[0]
      );
      expect(incoming).toEqual(
        previewRecordPlan(1878, [{ deploymentId: second, phase }]).records[0]
      );
      expect(plan.logicalIds).toEqual([
        idsOf(first).secret,
        ...Object.keys(incoming?.dependents ?? {}),
      ]);
      expect(outgoing?.dependents).toEqual({ [idsOf(first).secret]: [] });
      expect(isDeeplyFrozen(plan)).toBe(true);
    }
  );

  test("accepts null-prototype records and ignores the input once planned", () => {
    const record = Object.assign(Object.create(null), {
      deploymentId: first,
      phase: "frontend",
    });
    const input = [record];
    const plan = previewRecordPlan(1878, input);
    record.phase = "empty";
    input.push({ deploymentId: second, phase: "empty" });
    expect(plan.records.map(({ phase }) => phase)).toEqual(["frontend"]);
  });

  const valid = { deploymentId: first, phase: "frontend" };
  const accessor = Object.defineProperty(
    { phase: "frontend" },
    "deploymentId",
    {
      enumerable: true,
      get: () => first,
    }
  );
  const hidden = Object.defineProperty({ phase: "frontend" }, "deploymentId", {
    enumerable: false,
    value: first,
  });
  const inherited = Object.assign(Object.create({ deploymentId: first }), {
    phase: "frontend",
  });
  const sparse: unknown[] = [];
  sparse.length = 1;
  const accessorElement = Object.defineProperty([], "0", {
    enumerable: true,
    get: () => valid,
  });
  const extendedArray = Object.assign([valid], { extra: 1 });
  class Subclassed extends Array {}
  test.each([
    ["no PR number", undefined, []],
    ["a boxed PR number", new Number(1878), []],
    ["a PR number object", { toString: () => "1878" }, []],
    ["a zero PR number", 0, []],
    ["a padded PR number", "01878", []],
    ["a fractional PR number", 1878.5, []],
    ["a negative PR number", -1878, []],
    ["a ten-digit PR number", 1_000_000_000, []],
    ["no deployments", 1878, undefined],
    ["a record alone", 1878, valid],
    ["an array-like", 1878, { 0: valid, length: 1 }],
    ["a sparse array", 1878, sparse],
    ["an array with another field", 1878, extendedArray],
    ["an array subclass", 1878, Subclassed.from([valid])],
    ["an accessor element", 1878, accessorElement],
    [
      "three deployments",
      1878,
      [
        { deploymentId: first, phase: "services" },
        { deploymentId: second, phase: "services" },
        { deploymentId: "dpl_Synthetic1880", phase: "frontend" },
      ],
    ],
    [
      "a repeated deployment",
      1878,
      [
        { deploymentId: first, phase: "services" },
        { deploymentId: first, phase: "frontend" },
      ],
    ],
    [
      "an outgoing frontend record",
      1878,
      [
        { deploymentId: first, phase: "frontend" },
        { deploymentId: second, phase: "services" },
      ],
    ],
    [
      "an outgoing frontend record beside an incoming frontend record",
      1878,
      [
        { deploymentId: first, phase: "frontend" },
        { deploymentId: second, phase: "frontend" },
      ],
    ],
    [
      "an outgoing frontend record beside an incoming empty record",
      1878,
      [
        { deploymentId: first, phase: "frontend" },
        { deploymentId: second, phase: "empty" },
      ],
    ],
    [
      "two empty records",
      1878,
      [
        { deploymentId: first, phase: "empty" },
        { deploymentId: second, phase: "empty" },
      ],
    ],
    ["an unknown phase", 1878, [{ deploymentId: first, phase: "deleting" }]],
    [
      "an inherited phase name",
      1878,
      [{ deploymentId: first, phase: "toString" }],
    ],
    ["a padded phase", 1878, [{ deploymentId: first, phase: "frontend " }]],
    [
      "a boxed phase",
      1878,
      [{ deploymentId: first, phase: new String("empty") }],
    ],
    [
      "a boxed deployment",
      1878,
      [{ deploymentId: new String(first), phase: "empty" }],
    ],
    [
      "a deployment with a newline",
      1878,
      [{ deploymentId: `${first}\n`, phase: "empty" }],
    ],
    ["a wildcard deployment", 1878, [{ deploymentId: "*", phase: "empty" }]],
    ["a missing phase", 1878, [{ deploymentId: first }]],
    ["an unknown field", 1878, [{ ...valid, extra: true }]],
    ["a symbol field", 1878, [{ ...valid, [Symbol("x")]: true }]],
    ["an accessor field", 1878, [accessor]],
    ["a hidden field", 1878, [hidden]],
    ["an inherited field", 1878, [inherited]],
    ["an array record", 1878, [Object.assign([], valid)]],
    [
      "a class instance",
      1878,
      [
        new (class {
          deploymentId = first;
          phase = "frontend";
        })(),
      ],
    ],
  ])("refuses %s with a TypeError", (_, prNumber, deployments) => {
    expect(() => untyped(prNumber, deployments)).toThrow(TypeError);
  });

  test("refuses deployments whose logical IDs collide in the truncated hash", () => {
    const hash = sha256.sha256Hex;
    const prefix = sha256Hex(first).slice(0, 40);
    mock.module("./sha256.mjs", () => ({
      ...sha256,
      sha256Hex: (value: string) =>
        value === second ? `${prefix}${"0".repeat(24)}` : hash(value),
    }));
    try {
      expect(idsOf(second)).toEqual(idsOf(first));
      expect(() =>
        previewRecordPlan(1878, [
          { deploymentId: first, phase: "services" },
          { deploymentId: second, phase: "empty" },
        ])
      ).toThrow(TypeError);
    } finally {
      mock.module("./sha256.mjs", () => ({ ...sha256, sha256Hex: hash }));
    }
    expect(idsOf(second)).not.toEqual(idsOf(first));
  });
});

describe("preview record removal", () => {
  const first = "dpl_Synthetic1878";
  const second = "dpl_Synthetic1879";
  const untyped = (...args: unknown[]) =>
    Reflect.apply(previewRecordRemoval, undefined, args);
  const { environment_id: environmentId } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: 1878,
  });
  const ids = previewDeploymentSecret(environmentId, first).logicalIds;

  type Phase = "empty" | "services" | "frontend";
  const at = (deploymentId: string, phase: Phase) => ({ deploymentId, phase });
  const replacements = [[], [at(second, "services")], [at(second, "frontend")]];

  const steps = [
    ["frontend", "frontend", "services", [ids.frontend]],
    ["services", "services", "empty", [ids.api, ids.worker]],
    ["container", "empty", undefined, [ids.secret]],
  ] as const;

  for (const [remove, from, to, retired] of steps) {
    for (const newer of replacements) {
      // The oldest frontend never shares the stack with a replacement.
      if (remove === "frontend" && newer.length > 0) continue;
      const label = newer[0] ? ` beside a ${newer[0].phase} replacement` : "";
      test(`${remove} moves the oldest record from ${from} to ${to ?? "gone"}${label}`, () => {
        const deployments = [at(first, from), ...newer];
        const removal = previewRecordRemoval(1878, deployments, remove);
        const after = to === undefined ? newer : [at(first, to), ...newer];
        expect(removal).toEqual({
          before: previewRecordPlan(1878, deployments),
          after: previewRecordPlan(1878, after),
          retired: [...retired],
        });
        expect(removal.retired).toEqual(
          removal.before.logicalIds.filter(
            (id) => !removal.after.logicalIds.includes(id)
          )
        );
        // The replacement is untouched.
        if (newer.length > 0) {
          expect(removal.after.records.at(-1)).toEqual(
            removal.before.records.at(-1)
          );
        }
        expect(Object.isFrozen(removal)).toBe(true);
        expect(Object.isFrozen(removal.retired)).toBe(true);
        expect(Object.isFrozen(removal.after.records)).toBe(true);
        deployments.length = 0;
        expect(removal.before.records[0]?.phase).toBe(from);
      });
    }
  }

  test.each([
    ["an unknown removal", 1878, [at(first, "frontend")], "secret"],
    ["a capitalised removal", 1878, [at(first, "frontend")], "Frontend"],
    ["a boxed removal", 1878, [at(first, "frontend")], new String("frontend")],
    ["no removal", 1878, [at(first, "frontend")], undefined],
    ["an inherited removal name", 1878, [at(first, "frontend")], "toString"],
    ["no record", 1878, [], "container"],
    ["no deployments", 1878, undefined, "container"],
    ["a record alone", 1878, at(first, "empty"), "container"],
    ["a boxed PR number", new Number(1878), [at(first, "empty")], "container"],
    [
      "a frontend removal from services",
      1878,
      [at(first, "services")],
      "frontend",
    ],
    ["a frontend removal from empty", 1878, [at(first, "empty")], "frontend"],
    [
      "a services removal from frontend",
      1878,
      [at(first, "frontend")],
      "services",
    ],
    ["a services removal from empty", 1878, [at(first, "empty")], "services"],
    [
      "a container removal from services",
      1878,
      [at(first, "services")],
      "container",
    ],
    [
      "a container removal from frontend",
      1878,
      [at(first, "frontend")],
      "container",
    ],
    [
      "a services removal beside an empty replacement",
      1878,
      [at(first, "services"), at(second, "empty")],
      "services",
    ],
    [
      "a container removal beside an empty replacement",
      1878,
      [at(first, "empty"), at(second, "empty")],
      "container",
    ],
    [
      "a frontend removal aimed at the newest record",
      1878,
      [at(first, "services"), at(second, "frontend")],
      "frontend",
    ],
    [
      "a services removal aimed at the newest record",
      1878,
      [at(first, "empty"), at(second, "services")],
      "services",
    ],
    [
      "a container removal aimed past a services record",
      1878,
      [at(first, "services"), at(second, "services")],
      "container",
    ],
    [
      "an outgoing frontend record",
      1878,
      [at(first, "frontend"), at(second, "services")],
      "frontend",
    ],
    [
      "an extra field",
      1878,
      [{ ...at(first, "empty"), extra: 1 }],
      "container",
    ],
  ])("refuses %s with a TypeError", (_, prNumber, deployments, remove) => {
    expect(() => untyped(prNumber, deployments, remove)).toThrow(TypeError);
  });

  test("refuses a call without arguments", () => {
    expect(() => untyped()).toThrow(TypeError);
  });
});

describe("preview foundation settings secret plan", () => {
  test("exports frozen settings secret logical IDs and foundation secret registry", () => {
    expect(previewSettingsSecretLogicalIds).toEqual({
      secret: "PreviewEnvironmentSettingsSecret",
      accessors: {
        api: "PreviewEnvironmentSettingsSecretAccessorApi",
        worker: "PreviewEnvironmentSettingsSecretAccessorWorker",
      },
    });
    expect(Object.isFrozen(previewSettingsSecretLogicalIds)).toBe(true);
    expect(Object.isFrozen(previewSettingsSecretLogicalIds.accessors)).toBe(
      true
    );
    expect(previewFoundationSecrets).toEqual({
      database: previewDatabaseSecretLogicalIds,
      settings: previewSettingsSecretLogicalIds,
    });
    expect(previewFoundationSecrets.database).toBe(
      previewDatabaseSecretLogicalIds
    );
    expect(previewFoundationSecrets.settings).toBe(
      previewSettingsSecretLogicalIds
    );
    expect(Object.isFrozen(previewFoundationSecrets)).toBe(true);
  });

  test("extends previewFoundationLogicalIds with settings secret and accessors before tasks invoker grants", () => {
    expect(previewFoundationLogicalIds).toEqual([
      ...Object.values(previewAccountLogicalIds),
      ...Object.values(previewQueueLogicalIds),
      previewDatabaseSecretLogicalIds.secret,
      previewDatabaseSecretLogicalIds.accessors.api,
      previewDatabaseSecretLogicalIds.accessors.worker,
      previewSettingsSecretLogicalIds.secret,
      previewSettingsSecretLogicalIds.accessors.api,
      previewSettingsSecretLogicalIds.accessors.worker,
      previewQueueInvokerGrantLogicalIds.tokenCreator,
      previewQueueInvokerGrantLogicalIds.actAs.api,
      previewQueueInvokerGrantLogicalIds.actAs.worker,
    ]);
    expect(new Set(previewFoundationLogicalIds).size).toBe(
      previewFoundationLogicalIds.length
    );
    expect(Object.isFrozen(previewFoundationLogicalIds)).toBe(true);
  });

  test("extends previewDeliveryGrantProps with api and worker settings accessors for both project spellings", () => {
    const resources = previewEnvironmentResources({
      repositoryId,
      prNumber: 1878,
    });
    for (const parent of [
      previewSandboxProject,
      previewSandboxProjectNumber,
    ] as const) {
      expect(previewDeliveryGrantProps(resources, parent)).toEqual([
        {
          logicalId: previewDatabaseSecretLogicalIds.accessors.api,
          props: {
            kind: "secretmanager.secret",
            name: `projects/${parent}/secrets/${resources.environment_id}-database`,
            role: "roles/secretmanager.secretAccessor",
            member: `serviceAccount:${resources.service_accounts.api}`,
          },
        },
        {
          logicalId: previewDatabaseSecretLogicalIds.accessors.worker,
          props: {
            kind: "secretmanager.secret",
            name: `projects/${parent}/secrets/${resources.environment_id}-database`,
            role: "roles/secretmanager.secretAccessor",
            member: `serviceAccount:${resources.service_accounts.worker}`,
          },
        },
        {
          logicalId: previewSettingsSecretLogicalIds.accessors.api,
          props: {
            kind: "secretmanager.secret",
            name: `projects/${parent}/secrets/${resources.environment_id}-settings`,
            role: "roles/secretmanager.secretAccessor",
            member: `serviceAccount:${resources.service_accounts.api}`,
          },
        },
        {
          logicalId: previewSettingsSecretLogicalIds.accessors.worker,
          props: {
            kind: "secretmanager.secret",
            name: `projects/${parent}/secrets/${resources.environment_id}-settings`,
            role: "roles/secretmanager.secretAccessor",
            member: `serviceAccount:${resources.service_accounts.worker}`,
          },
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.tokenCreator,
          props: {
            kind: "iam.serviceAccount",
            name: `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`,
            role: "roles/iam.serviceAccountTokenCreator",
            member: previewCloudTasksAgent,
          },
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.api,
          props: {
            kind: "iam.serviceAccount",
            name: `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`,
            role: "roles/iam.serviceAccountUser",
            member: `serviceAccount:${resources.service_accounts.api}`,
          },
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.worker,
          props: {
            kind: "iam.serviceAccount",
            name: `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`,
            role: "roles/iam.serviceAccountUser",
            member: `serviceAccount:${resources.service_accounts.worker}`,
          },
        },
      ]);
    }
  });

  test("makes only api and tasks-worker depend on their settings accessors, never scheduler-worker", () => {
    expect(Object.keys(previewInitialServiceDependents)).toEqual([
      ...previewFoundationLogicalIds,
    ]);
    expect(
      previewInitialServiceDependents[previewSettingsSecretLogicalIds.secret]
    ).toEqual([]);
    expect(
      previewInitialServiceDependents[
        previewSettingsSecretLogicalIds.accessors.api
      ]
    ).toEqual([previewServiceLogicalIds.api]);
    expect(
      previewInitialServiceDependents[
        previewSettingsSecretLogicalIds.accessors.worker
      ]
    ).toEqual([previewServiceLogicalIds["tasks-worker"]]);
    expect(
      previewInitialServiceDependents[
        previewDatabaseSecretLogicalIds.accessors.worker
      ]
    ).toEqual([
      previewServiceLogicalIds["tasks-worker"],
      previewServiceLogicalIds["scheduler-worker"],
    ]);
    expect(
      previewInitialServiceDependents[
        previewAccountLogicalIds["frontend-invoker"]
      ]
    ).toEqual([
      previewServiceInvokerLogicalIds.api,
      previewFrontendGrantLogicalId,
    ]);
    for (const id of [
      previewSettingsSecretLogicalIds.secret,
      previewSettingsSecretLogicalIds.accessors.api,
      previewSettingsSecretLogicalIds.accessors.worker,
    ]) {
      expect(previewPublishingDependents[id]).toEqual([]);
    }
  });

  test("inserts settings-access and settings-secret immediately after database-secret and before tasks-invocation", () => {
    const ids = previewDeliverySteps.map(({ id }) => id);
    expect(ids).toEqual([
      "tasks-worker-invoker",
      "scheduler-worker-invoker",
      "tasks-worker-service",
      "scheduler-worker-service",
      "api-service",
      "database-access",
      "database-secret",
      "settings-access",
      "settings-secret",
      "tasks-invocation",
      "api-account",
      "worker-account",
      "tasks-invoker-account",
      "scheduler-invoker-account",
      "frontend-invoker-account",
    ]);
    expect(previewDeliveryStep("tasks-worker-service")).toEqual({
      id: "tasks-worker-service",
      kind: "service",
      target: "tasks-worker",
      rows: [
        {
          logicalId: previewServiceLogicalIds["tasks-worker"],
          parents: [
            previewAccountLogicalIds.worker,
            previewDatabaseSecretLogicalIds.accessors.worker,
            previewSettingsSecretLogicalIds.accessors.worker,
          ],
        },
      ],
    });
    expect(previewDeliveryStep("scheduler-worker-service")).toEqual({
      id: "scheduler-worker-service",
      kind: "service",
      target: "scheduler-worker",
      rows: [
        {
          logicalId: previewServiceLogicalIds["scheduler-worker"],
          parents: [
            previewAccountLogicalIds.worker,
            previewDatabaseSecretLogicalIds.accessors.worker,
          ],
        },
      ],
    });
    expect(previewDeliveryStep("api-service")).toEqual({
      id: "api-service",
      kind: "service",
      target: "api",
      rows: [
        {
          logicalId: previewServiceLogicalIds.api,
          parents: [
            previewAccountLogicalIds.api,
            previewDatabaseSecretLogicalIds.accessors.api,
            previewSettingsSecretLogicalIds.accessors.api,
          ],
        },
      ],
    });
    expect(previewDeliveryStep("settings-access")).toEqual({
      id: "settings-access",
      kind: "grant",
      target: "settings",
      rows: [
        {
          logicalId: previewSettingsSecretLogicalIds.accessors.api,
          parents: [
            previewSettingsSecretLogicalIds.secret,
            previewAccountLogicalIds.api,
          ],
        },
        {
          logicalId: previewSettingsSecretLogicalIds.accessors.worker,
          parents: [
            previewSettingsSecretLogicalIds.secret,
            previewAccountLogicalIds.worker,
          ],
        },
      ],
    });
    expect(previewDeliveryStep("settings-secret")).toEqual({
      id: "settings-secret",
      kind: "secret",
      target: "settings",
      rows: [
        {
          logicalId: previewSettingsSecretLogicalIds.secret,
          parents: [],
        },
      ],
    });
  });
});
