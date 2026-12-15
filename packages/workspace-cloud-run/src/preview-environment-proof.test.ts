import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import { desiredPreviewEnvironment } from "./preview-environment.mjs";
import { verifyPreviewEnvironmentProof } from "./preview-environment-proof";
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

// Synthetic Neon URLs: no real endpoint or credential.
const directUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-proof-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const pooledUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-proof-000001-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const otherUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-proof-000002.eu-central-1.aws.neon.tech/neondb?sslmode=require";

const endpoint = (url: string) => {
  const value = previewDatabaseEndpoint(url);
  if (!value) throw new Error("synthetic URL must parse");
  return value;
};

const roles: readonly PreviewRole[] = [
  "api",
  "tasks-worker",
  "scheduler-worker",
];

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "chore/1878-preview-revision-proof",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-proof-1878",
  databaseEndpoint: endpoint(directUrl),
  ...overrides,
});

/** The env the per-PR stack declares, derived here without the verifier. */
const declaredEnv = (role: PreviewRole, expected = target()) => {
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const service = desired.resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    K_CONFIGURATION: service,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      desired.resources.service_origins["tasks-worker"],
      tag
    ),
  } satisfies Record<string, string | undefined>;
};

interface VerifyCase {
  readonly expected?: PreviewProofTarget;
  readonly role?: PreviewRole;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly url?: string;
}

const verify = ({
  expected = target(),
  role = "api",
  env = declaredEnv(role, expected),
  url = directUrl,
}: VerifyCase = {}) =>
  verifyPreviewEnvironmentProof({
    expected,
    role,
    env,
    databaseUrl: Redacted.make(url),
  });

describe("verifyPreviewEnvironmentProof", () => {
  test.each(roles)("proves the declared %s revision", (role) => {
    const expected = target();
    const tag = `c-${"a".repeat(16)}`;
    expect(verify({ role })).toEqual({
      commitSha: expected.commitSha,
      cloudRunRevision: declaredEnv(role).K_REVISION,
      generation: previewProofIdentity(expected)?.generation ?? "",
      workerTag: tag,
    });
  });

  test("accepts the pooled and direct URLs of the same endpoint", () => {
    expect(verify({ url: pooledUrl })).toEqual(verify({ url: directUrl }));
    expect(verify({ url: pooledUrl })).toBeDefined();
  });

  test.each([
    ["another endpoint", otherUrl],
    ["a non-Neon host", "postgresql://synthetic:synthetic@localhost/neondb"],
    [
      "a host override",
      `${directUrl}&host=ep-synthetic-proof-000002.eu-central-1.aws.neon.tech`,
    ],
    ["a malformed URL", "not a url"],
    ["an empty URL", ""],
  ])("refuses %s", (_, url) => {
    expect(verify({ url })).toBeUndefined();
  });

  test("refuses a sibling PR's environment", () => {
    expect(
      verify({ env: declaredEnv("api", target({ prNumber: 1879 })) })
    ).toBeUndefined();
  });

  test("refuses another role's environment", () => {
    expect(
      verify({ role: "api", env: declaredEnv("tasks-worker") })
    ).toBeUndefined();
    expect(
      verify({
        role: "api",
        env: { ...declaredEnv("api"), WORKSPACE_SERVICE_ROLE: "tasks-worker" },
      })
    ).toBeUndefined();
  });

  test("refuses another head", () => {
    expect(
      verify({ env: declaredEnv("api", target({ commitSha: "b".repeat(40) })) })
    ).toBeUndefined();
    expect(
      verify({ env: declaredEnv("api", target({ headRef: "feat/other" })) })
    ).toBeUndefined();
  });

  test("refuses another deployment, Neon branch or endpoint", () => {
    for (const overrides of [
      { deploymentId: "dpl_Synthetic1879" },
      { neonBranchId: "br-synthetic-proof-1879" },
      { databaseEndpoint: endpoint(otherUrl) },
    ]) {
      expect(
        verify({ env: declaredEnv("api", target(overrides)) })
      ).toBeUndefined();
    }
  });

  test("refuses an endpoint binding that disagrees with the database URL", () => {
    const expected = target({ databaseEndpoint: endpoint(otherUrl) });
    expect(verify({ expected, url: directUrl })).toBeUndefined();
    expect(verify({ expected, url: otherUrl })).toBeDefined();
  });

  const tampered = [
    "K_SERVICE",
    "K_REVISION",
    "WORKSPACE_SERVICE_ROLE",
    "WORKSPACE_DEPLOYMENT_STAGE",
    "WORKSPACE_PREVIEW_COMMIT_SHA",
    "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
    "WORKSPACE_PREVIEW_BRANCH_TAG",
    "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
    "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
  ] as const;

  test.each(tampered)("refuses a changed %s", (name) => {
    const env = { ...declaredEnv("api"), [name]: "x" };
    expect(verify({ env })).toBeUndefined();
  });

  test.each(tampered)("refuses a missing %s", (name) => {
    const { [name]: _removed, ...env } = declaredEnv("api");
    expect(verify({ env })).toBeUndefined();
    expect(verify({ env: { ...env, [name]: undefined } })).toBeUndefined();
  });

  test("refuses a full SHA abbreviated, padded or uppercased", () => {
    const sha = target().commitSha;
    for (const value of [sha.slice(0, 16), ` ${sha}`, sha.toUpperCase()]) {
      expect(
        verify({
          env: { ...declaredEnv("api"), WORKSPACE_PREVIEW_COMMIT_SHA: value },
        })
      ).toBeUndefined();
    }
  });

  test("refuses another stage and the manual preview's worker", () => {
    expect(
      verify({
        env: {
          ...declaredEnv("api"),
          WORKSPACE_DEPLOYMENT_STAGE: "production",
        },
      })
    ).toBeUndefined();
    expect(
      verify({
        env: {
          ...declaredEnv("api"),
          WORKSPACE_PREVIEW_WORKER_ORIGIN:
            "https://g-0123456789abcdef---workspace-tasks-preview-759037106024.europe-west1.run.app",
        },
      })
    ).toBeUndefined();
  });

  test.each([
    ["a malformed PR number", { prNumber: 0 }],
    ["a reserved head ref", { headRef: "main" }],
    ["a short SHA", { commitSha: "a".repeat(16) }],
    ["a malformed deployment", { deploymentId: "deployment" }],
    ["a malformed Neon branch", { neonBranchId: "main" }],
    ["a malformed endpoint", { databaseEndpoint: "A".repeat(64) }],
  ])("refuses an expected target with %s", (_, overrides) => {
    const expected = target(overrides);
    expect(
      verify({ expected, env: declaredEnv("api", target()) })
    ).toBeUndefined();
  });

  test("never throws on malformed input", () => {
    const cases: unknown[] = [
      null,
      undefined,
      { expected: null, role: "api", env: {}, databaseUrl: Redacted.make("") },
      {
        expected: target(),
        role: "webhooks",
        env: declaredEnv("api"),
        databaseUrl: Redacted.make(directUrl),
      },
      {
        expected: target(),
        role: "__proto__",
        env: {},
        databaseUrl: Redacted.make(directUrl),
      },
      {
        expected: target(),
        role: "api",
        env: null,
        databaseUrl: Redacted.make(directUrl),
      },
      {
        expected: target(),
        role: "api",
        env: declaredEnv("api"),
        databaseUrl: directUrl,
      },
      {
        expected: target(),
        role: "api",
        env: declaredEnv("api"),
        databaseUrl: Redacted.make(42),
      },
    ];
    for (const input of cases) {
      expect(
        Reflect.apply(verifyPreviewEnvironmentProof, undefined, [input])
      ).toBeUndefined();
    }
  });

  test("ignores inherited env values", () => {
    const env = Object.create(declaredEnv("api"));
    expect(verify({ env })).toBeUndefined();
  });
});
