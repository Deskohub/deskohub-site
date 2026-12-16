import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import {
  desiredPreviewEnvironment,
  previewQueueEnqueuers,
  previewQueueTopics,
} from "./preview-environment.mjs";
import type { PreviewEnvironmentProofInput } from "./preview-environment-proof";
import {
  type PreviewRole,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  taggedCloudRunOrigin,
} from "./preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";
import { previewTaskRouting } from "./preview-task-destination";

// Synthetic Neon URLs: no real endpoint or credential.
const directUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-tasks-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const otherUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-tasks-000002.eu-central-1.aws.neon.tech/neondb?sslmode=require";

const endpoint = (url: string) => {
  const value = previewDatabaseEndpoint(url);
  if (!value) throw new Error("synthetic URL must parse");
  return value;
};

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-task-publisher",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-tasks-1878",
  databaseEndpoint: endpoint(directUrl),
  ...overrides,
});

const desired = (expected: PreviewProofTarget) =>
  desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });

/** The env the per-PR stack declares, derived here without the verifier. */
const declaredEnv = (role: PreviewRole, expected = target()) => {
  const { resources } = desired(expected);
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const service = resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      resources.service_origins["tasks-worker"],
      tag
    ),
  } satisfies Record<string, string | undefined>;
};

const proofInput = (
  role: PreviewRole = "api",
  expected = target(),
  url = directUrl
): PreviewEnvironmentProofInput => ({
  expected,
  role,
  env: declaredEnv(role, expected),
  databaseUrl: Redacted.make(url),
});

/** The destination written out from the PR's declared names. */
const expectedDestination = (topic: string, expected = target()) => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing synthetic preview identity");
  const {
    environment_id: id,
    resources: { project },
  } = desired(expected);
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const suffix = topic.replace(/^workspace-/, "");
  return {
    projectId: "deskohub-workspace-sandbox",
    location: "europe-west1",
    workerUrl: `https://${tag}---${id}-tasks-759037106024.europe-west1.run.app`,
    invokerServiceAccountEmail: `${id}-tasks-inv@${project}.iam.gserviceaccount.com`,
    audience: `https://${id}-tasks-759037106024.europe-west1.run.app`,
    previewGeneration: identity.generation,
    queueId: `${id}-${suffix}`,
  };
};

const runtimeOf = {
  api: "api",
  "tasks-worker": "worker",
  "scheduler-worker": "worker",
} as const;

const roles = [
  "api",
  "tasks-worker",
  "scheduler-worker",
] as const satisfies readonly PreviewRole[];

const previewTaskDestination = (
  input: PreviewEnvironmentProofInput,
  topic: string
) => previewTaskRouting(input)?.(topic);

/** Calls with arguments the signature would reject, as an untyped caller can. */
const destinationOf = (...args: unknown[]) =>
  Reflect.apply(previewTaskDestination, undefined, args);

const allowed = roles.flatMap((role) =>
  previewQueueTopics
    .filter((topic) => previewQueueEnqueuers[topic].includes(runtimeOf[role]))
    .map((topic) => [role, topic] as const)
);

const refused = roles.flatMap((role) =>
  previewQueueTopics
    .filter((topic) => !previewQueueEnqueuers[topic].includes(runtimeOf[role]))
    .map((topic) => [role, topic] as const)
);

describe("previewTaskDestination", () => {
  test.each(allowed)("routes %s's %s to the PR's own queue", (role, topic) => {
    expect(previewTaskDestination(proofInput(role), topic)).toEqual(
      expectedDestination(topic)
    );
  });

  test("covers both allowed and refused role-topic pairs", () => {
    expect(allowed.length).toBeGreaterThan(0);
    expect(refused).toContainEqual(["api", "workspace-email-automation-unit"]);
  });

  test("routes hold cleanup only from the API, though its contract lists both workers", () => {
    const topic = "workspace-reservation-hold-cleanup";
    expect(allowed).toContainEqual(["api", topic]);
    expect(refused).toContainEqual(["tasks-worker", topic]);
    expect(refused).toContainEqual(["scheduler-worker", topic]);
    expect(previewTaskDestination(proofInput("api"), topic)).toEqual(
      expectedDestination(topic)
    );
    for (const role of ["tasks-worker", "scheduler-worker"] as const) {
      expect(previewTaskDestination(proofInput(role), topic)).toBeUndefined();
      expect(
        previewTaskDestination(proofInput(role), "workspace-paid-fulfillment")
      ).toBeDefined();
    }
  });

  test.each(refused)(
    "refuses %s for %s, which its runtime may not enqueue",
    (role, topic) => {
      expect(previewTaskDestination(proofInput(role), topic)).toBeUndefined();
    }
  );

  test("returns only strings and a frozen result", () => {
    const destination = previewTaskDestination(
      proofInput(),
      "workspace-cache-invalidation"
    );
    expect(Object.isFrozen(destination)).toBe(true);
    expect(Object.keys(destination ?? {}).sort()).toEqual([
      "audience",
      "invokerServiceAccountEmail",
      "location",
      "previewGeneration",
      "projectId",
      "queueId",
      "workerUrl",
    ]);
    for (const value of Object.values(destination ?? {})) {
      expect(value).toBeString();
    }
  });

  test("never carries the database URL or its credential", () => {
    const destination = previewTaskDestination(
      proofInput(),
      "workspace-cache-invalidation"
    );
    const text = JSON.stringify(destination);
    expect(text).not.toContain("synthetic:synthetic");
    expect(text).not.toContain("neon.tech");
  });

  test("gives same-SHA sibling PRs disjoint destinations", () => {
    const sibling = target({
      prNumber: 1879,
      headRef: "feat/1879-sibling",
      deploymentId: "dpl_Synthetic1879",
      neonBranchId: "br-synthetic-tasks-1879",
    });
    const topic = "workspace-paid-fulfillment";
    const mine = previewTaskDestination(proofInput("api"), topic);
    const theirs = previewTaskDestination(proofInput("api", sibling), topic);
    expect(theirs).toEqual(expectedDestination(topic, sibling));
    expect(mine?.projectId).toBe(theirs?.projectId ?? "");
    for (const key of [
      "workerUrl",
      "invokerServiceAccountEmail",
      "audience",
      "previewGeneration",
      "queueId",
    ] as const) {
      expect(mine?.[key]).not.toBe(theirs?.[key]);
    }
  });

  test("refuses a sibling PR's environment under this PR's target", () => {
    const sibling = target({ prNumber: 1879 });
    expect(
      previewTaskDestination(
        { ...proofInput("api"), env: declaredEnv("api", sibling) },
        "workspace-paid-fulfillment"
      )
    ).toBeUndefined();
  });

  test.each([
    ["another head", { commitSha: "b".repeat(40) }],
    ["another head ref", { headRef: "feat/other" }],
    ["another deployment", { deploymentId: "dpl_Synthetic1879" }],
    ["another Neon branch", { neonBranchId: "br-synthetic-tasks-1879" }],
    ["another endpoint", { databaseEndpoint: endpoint(otherUrl) }],
  ])("refuses an environment for %s", (_, overrides) => {
    expect(
      previewTaskDestination(
        { ...proofInput("api"), env: declaredEnv("api", target(overrides)) },
        "workspace-paid-fulfillment"
      )
    ).toBeUndefined();
  });

  test("refuses a database URL on another endpoint", () => {
    expect(
      previewTaskDestination(
        proofInput("api", target(), otherUrl),
        "workspace-paid-fulfillment"
      )
    ).toBeUndefined();
  });

  test("refuses another role's environment", () => {
    expect(
      previewTaskDestination(
        { ...proofInput("api"), env: declaredEnv("tasks-worker") },
        "workspace-paid-fulfillment"
      )
    ).toBeUndefined();
  });

  test.each([
    "workspace-cache-invalidation ",
    "WORKSPACE-CACHE-INVALIDATION",
    "cache-invalidation",
    "workspace-reservation-hold-cleanup-preview",
    "workspace-default",
    "toString",
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "",
  ])("refuses the topic %p", (topic) => {
    expect(previewTaskDestination(proofInput("api"), topic)).toBeUndefined();
  });

  test("refuses a non-string topic that names a queue topic", () => {
    const topic = { toString: () => "workspace-cache-invalidation" };
    expect(destinationOf(proofInput("api"), topic)).toBeUndefined();
    expect(
      destinationOf(proofInput("api"), Object("workspace-cache-invalidation"))
    ).toBeUndefined();
  });

  test.each([
    ["webhooks", "webhooks"],
    ["an inherited key", "toString"],
    ["the worker runtime name", "worker"],
    ["an invoker", "tasks-invoker"],
    ["a boxed role", Object("api")],
  ])("refuses the role %s", (_, role) => {
    expect(
      destinationOf(
        { ...proofInput("api"), role },
        "workspace-cache-invalidation"
      )
    ).toBeUndefined();
  });

  test.each([
    ["no input", undefined],
    ["null", null],
    ["no target", { ...proofInput(), expected: undefined }],
    ["a malformed target", { ...proofInput(), expected: { prNumber: "1878" } }],
    ["no env", { ...proofInput(), env: undefined }],
    ["a plain database URL", { ...proofInput(), databaseUrl: directUrl }],
    [
      "a throwing getter",
      Object.defineProperty({}, "expected", {
        get: () => {
          throw new Error("boom");
        },
      }),
    ],
  ])("refuses %s without throwing", (_, input) => {
    expect(
      destinationOf(input, "workspace-cache-invalidation")
    ).toBeUndefined();
  });

  test("reads each target field once, so a getter cannot retarget it", () => {
    const real = target();
    const sibling = target({ prNumber: 1879 });
    const reads = new Map<string, number>();
    const expected = {};
    for (const key of [
      "prNumber",
      "headRef",
      "commitSha",
      "deploymentId",
      "neonBranchId",
      "databaseEndpoint",
    ] as const) {
      Object.defineProperty(expected, key, {
        enumerable: true,
        get: () => {
          const count = (reads.get(key) ?? 0) + 1;
          reads.set(key, count);
          return count === 1 ? real[key] : sibling[key];
        },
      });
    }
    const topic = "workspace-cache-invalidation";
    expect(destinationOf({ ...proofInput("api"), expected }, topic)).toEqual(
      expectedDestination(topic)
    );
    expect(Math.max(...reads.values())).toBe(1);
  });

  test("reads the input's fields once, so a getter cannot swap them", () => {
    const honest = proofInput("api");
    const sibling = proofInput("api", target({ prNumber: 1879 }));
    const reads = new Map<string, number>();
    const input = {};
    for (const key of ["expected", "role", "env", "databaseUrl"] as const) {
      Object.defineProperty(input, key, {
        get: () => {
          const count = (reads.get(key) ?? 0) + 1;
          reads.set(key, count);
          return count === 1 ? honest[key] : sibling[key];
        },
      });
    }
    const topic = "workspace-cache-invalidation";
    expect(destinationOf(input, topic)).toEqual(expectedDestination(topic));
    expect(Math.max(...reads.values())).toBe(1);
  });

  test("reads each env value once, so a getter cannot pass then change", () => {
    const honest = declaredEnv("api");
    const env: Record<string, string> = {};
    let reads = 0;
    for (const [name, value] of Object.entries(honest)) {
      Object.defineProperty(env, name, {
        enumerable: true,
        get: () => {
          reads += 1;
          return value;
        },
      });
    }
    const topic = "workspace-cache-invalidation";
    expect(
      previewTaskDestination({ ...proofInput("api"), env }, topic)
    ).toEqual(expectedDestination(topic));
    expect(reads).toBe(Object.keys(honest).length);
  });
});
