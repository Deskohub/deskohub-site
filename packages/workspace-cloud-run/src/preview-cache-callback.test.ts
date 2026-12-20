import { describe, expect, spyOn, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import {
  type PreviewCacheCallbackInput,
  previewCacheCallbackTarget,
  previewCacheInvalidator,
} from "./preview-cache-callback";
import { desiredPreviewEnvironment } from "./preview-environment.mjs";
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
import { sha256Hex } from "./sha256.mjs";

// Synthetic Neon URLs and Vercel hosts: no real endpoint or credential.
const directUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-cache-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const pooledUrl = directUrl.replace("-000001.", "-000001-pooler.");
const otherUrl = directUrl.replace("-000001.", "-000002.");

const endpoint = (url: string) => {
  const value = previewDatabaseEndpoint(url);
  if (!value) throw new Error("synthetic URL must parse");
  return value;
};

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-cache",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-cache-1878",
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

/** The env the per-PR stack declares for a role, derived without the verifier. */
const workerEnv = (
  expected = target(),
  role: PreviewRole = "tasks-worker"
): Record<string, string | undefined> => {
  const { resources } = desired(expected);
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const service = resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(
      deploymentFor(expected).origin
    ),
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      resources.service_origins["tasks-worker"],
      tag
    ),
  };
};

const hostFor = (expected: PreviewProofTarget) =>
  `workspace-${expected.deploymentId.slice(4).toLowerCase()}.vercel.app`;

/** The Vercel settings the approved deployment runs with. */
const frontendEnv = (
  expected = target()
): Record<string, string | undefined> => ({
  VERCEL_ENV: "preview",
  VERCEL_GIT_PROVIDER: "github",
  VERCEL_GIT_REPO_ID: String(deskohubRepositoryId),
  VERCEL_GIT_COMMIT_REF: expected.headRef,
  VERCEL_GIT_COMMIT_SHA: expected.commitSha,
  VERCEL_DEPLOYMENT_ID: expected.deploymentId,
  VERCEL_URL: hostFor(expected),
  WORKSPACE_API_ORIGIN: "https://other.invalid",
});

const deploymentFor = (expected = target()) => ({
  id: expected.deploymentId,
  origin: `https://${hostFor(expected)}`,
});

const workerInput = (
  overrides: Partial<PreviewCacheCallbackInput> = {}
): PreviewCacheCallbackInput => {
  const expected = overrides.expected ?? target();
  return {
    expected,
    deployment: deploymentFor(expected),
    env: workerEnv(expected),
    databaseUrl: Redacted.make(directUrl),
    ...overrides,
  };
};

const frontendInput = (
  overrides: Partial<PreviewCacheCallbackInput> = {}
): PreviewCacheCallbackInput => {
  const expected = overrides.expected ?? target();
  return {
    expected,
    deployment: deploymentFor(expected),
    env: frontendEnv(expected),
    databaseUrl: Redacted.make(directUrl),
    ...overrides,
  };
};

const generationOf = (expected: PreviewProofTarget) => {
  const generation = previewProofIdentity(expected)?.generation;
  if (!generation) throw new Error("synthetic target must resolve");
  return generation;
};

/** Calls with arguments the signature would reject, as an untyped caller can. */
const untyped = (
  derive: (input: PreviewCacheCallbackInput) => unknown,
  ...args: unknown[]
): unknown => Reflect.apply(derive, undefined, args);

const fingerprintKey = "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256";
const rawOriginKey = "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN";

const sides = [
  ["tasks worker", previewCacheCallbackTarget, workerInput],
  ["frontend", previewCacheInvalidator, frontendInput],
] as const;

describe("previewCacheCallbackTarget", () => {
  test("derives the approved deployment's callback from the verified worker", () => {
    const expected = target();
    const { origin } = deploymentFor(expected);
    const result = previewCacheCallbackTarget(workerInput());
    expect(result).toEqual({
      url: `${origin}/api/internal/cache-invalidations`,
      audience: origin,
      generation: generationOf(expected),
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(
      previewCacheCallbackTarget(
        workerInput({ databaseUrl: Redacted.make(pooledUrl) })
      )
    ).toEqual(result);
  });

  test("requires the revision's own fingerprint of the approved origin", () => {
    const own = workerInput();
    const { origin } = own.deployment;
    const digest = sha256Hex(origin);
    const sibling = deploymentFor(
      target({
        prNumber: 1879,
        headRef: "feat/1879-sibling",
        deploymentId: "dpl_Synthetic1879",
      })
    ).origin;
    const stale = deploymentFor(
      target({ deploymentId: "dpl_Synthetic1878Older" })
    ).origin;
    const withDigest = (value: string | undefined) =>
      previewCacheCallbackTarget({
        ...own,
        env: { ...own.env, [fingerprintKey]: value },
      });
    expect(withDigest(digest)).toBeDefined();
    for (const value of [
      undefined,
      "",
      "not-a-digest",
      digest.slice(0, 63),
      `${digest}0`,
      ` ${digest}`,
      `${digest}\n`,
      `sha256:${digest}`,
      digest.toUpperCase(),
      sha256Hex(sibling),
      sha256Hex(stale),
      sha256Hex(`${origin}/`),
      sha256Hex(origin.toUpperCase()),
      origin,
    ]) {
      expect(withDigest(value)).toBeUndefined();
    }
    const env = { ...own.env };
    delete env[fingerprintKey];
    expect(previewCacheCallbackTarget({ ...own, env })).toBeUndefined();
  });

  test("refuses a fingerprint the revision only inherits", () => {
    const own = workerInput();
    const env = { ...own.env };
    delete env[fingerprintKey];
    Object.setPrototypeOf(env, {
      [fingerprintKey]: sha256Hex(own.deployment.origin),
    });
    expect(previewCacheCallbackTarget({ ...own, env })).toBeUndefined();
  });

  test("refuses any own raw frontend origin, even a matching one", () => {
    const own = workerInput();
    const { origin } = own.deployment;
    const foreign = deploymentFor(
      target({ deploymentId: "dpl_Sibling" })
    ).origin;
    // Combined: a correct fingerprint does not excuse a raw setting.
    for (const value of [origin, foreign, "", undefined]) {
      expect(
        previewCacheCallbackTarget({
          ...own,
          env: { ...own.env, [rawOriginKey]: value },
        })
      ).toBeUndefined();
    }
    const unpinned = { ...own.env };
    delete unpinned[fingerprintKey];
    expect(
      previewCacheCallbackTarget({
        ...own,
        env: { ...unpinned, [rawOriginKey]: origin },
      })
    ).toBeUndefined();
    // An inherited raw setting is not the revision's own and changes nothing.
    const env = { ...own.env };
    Object.setPrototypeOf(env, { [rawOriginKey]: foreign });
    expect(previewCacheCallbackTarget({ ...own, env })).toEqual(
      previewCacheCallbackTarget(own)
    );
  });

  test("takes the callback URL and audience from the controller, never the runtime", () => {
    const own = workerInput();
    const foreign = deploymentFor(
      target({ deploymentId: "dpl_Sibling" })
    ).origin;
    // A runtime that fingerprints another origin cannot redirect the callback.
    expect(
      previewCacheCallbackTarget({
        ...own,
        deployment: { ...own.deployment, origin: foreign },
      })
    ).toBeUndefined();
    const result = previewCacheCallbackTarget({
      ...own,
      env: {
        ...own.env,
        WORKSPACE_API_ORIGIN: foreign,
        VERCEL_URL: hostFor(target({ deploymentId: "dpl_Sibling" })),
      },
    });
    expect(result?.url).toBe(
      `${own.deployment.origin}/api/internal/cache-invalidations`
    );
    expect(result?.audience).toBe(own.deployment.origin);
  });

  test.each(["api", "scheduler-worker"] as const)(
    "refuses the %s of the same PR",
    (role) => {
      expect(
        previewCacheCallbackTarget(
          workerInput({ env: workerEnv(target(), role) })
        )
      ).toBeUndefined();
    }
  );

  test("refuses a worker that proves another role or an extra mismatch", () => {
    const env = workerEnv();
    for (const key of Object.keys(env).filter((key) => key !== "PORT")) {
      for (const value of [undefined, "", "other"]) {
        expect(
          previewCacheCallbackTarget(
            workerInput({ env: { ...env, [key]: value } })
          )
        ).toBeUndefined();
      }
    }
  });
});

describe("previewCacheInvalidator", () => {
  test("names the PR's worker account for the approved deployment", () => {
    const expected = target();
    const { origin } = deploymentFor(expected);
    const result = previewCacheInvalidator(frontendInput());
    expect(result).toEqual({
      email: desired(expected).resources.service_accounts.worker,
      audience: origin,
      generation: generationOf(expected),
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(result?.email).toMatch(/@deskohub-workspace-sandbox\./);
    expect(
      previewCacheInvalidator(
        frontendInput({ databaseUrl: Redacted.make(pooledUrl) })
      )
    ).toEqual(result);
  });

  test("refuses missing, inherited, stale and foreign Vercel settings", () => {
    const env = frontendEnv();
    for (const key of Object.keys(env).filter((key) =>
      key.startsWith("VERCEL_")
    )) {
      for (const value of [undefined, "", "other"]) {
        expect(
          previewCacheInvalidator(
            frontendInput({ env: { ...env, [key]: value } })
          )
        ).toBeUndefined();
      }
    }
    expect(
      previewCacheInvalidator(frontendInput({ env: Object.create(env) }))
    ).toBeUndefined();
  });

  test("refuses a Vercel host other than the approved deployment's", () => {
    for (const host of [
      "workspace-sibling.vercel.app",
      "workspace-git-main.vercel.app",
      "workspace.example.com",
    ]) {
      expect(
        previewCacheInvalidator(
          frontendInput({ env: { ...frontendEnv(), VERCEL_URL: host } })
        )
      ).toBeUndefined();
    }
  });

  test("refuses a worker container", () => {
    expect(
      previewCacheInvalidator(frontendInput({ env: workerEnv() }))
    ).toBeUndefined();
  });
});

describe.each(sides)("%s side", (_, derive, input) => {
  test("refuses a sibling PR at the same head commit", () => {
    const own = target();
    const sibling = target({
      prNumber: 1879,
      headRef: "feat/1879-sibling",
      deploymentId: "dpl_Synthetic1879",
      neonBranchId: "br-synthetic-cache-1879",
    });
    // Each side of each PR verifies only against its own target.
    const ownResult = derive(input({ expected: own }));
    const siblingResult = derive(input({ expected: sibling }));
    expect(ownResult).toBeDefined();
    expect(siblingResult).toBeDefined();
    expect(siblingResult?.generation).not.toBe(ownResult?.generation);
    expect(siblingResult?.audience).not.toBe(ownResult?.audience);
    const ownEnv = input({ expected: own }).env;
    expect(derive(input({ expected: sibling, env: ownEnv }))).toBeUndefined();
    expect(
      derive(input({ expected: sibling, deployment: deploymentFor(own) }))
    ).toBeUndefined();
  });

  test("refuses the old runtime once a later commit's deployment is approved", () => {
    const old = target();
    const later = target({
      commitSha: "b".repeat(40),
      deploymentId: "dpl_Synthetic1878Later",
    });
    const laterResult = derive(input({ expected: later }));
    expect(laterResult).toBeDefined();
    expect(laterResult?.generation).not.toBe(generationOf(old));
    expect(
      derive(input({ expected: later, env: input({ expected: old }).env }))
    ).toBeUndefined();
    expect(
      derive(input({ expected: later, deployment: deploymentFor(old) }))
    ).toBeUndefined();
    // A newer deployment of the same commit replaces the approved one too.
    const redeployed = target({ deploymentId: "dpl_Synthetic1878Again" });
    expect(
      derive(input({ expected: redeployed, env: input({ expected: old }).env }))
    ).toBeUndefined();
  });

  test("refuses a deployment ID other than the approved one", () => {
    for (const id of ["dpl_Other", "", undefined, 1, { toString: () => "x" }]) {
      expect(
        untyped(derive, {
          ...input(),
          deployment: { ...deploymentFor(), id },
        })
      ).toBeUndefined();
    }
  });

  test("refuses any origin but the exact immutable deployment origin", () => {
    const host = hostFor(target());
    for (const origin of [
      `https://${host}/`,
      `https://${host}/api`,
      `https://${host}?x=1`,
      `https://${host}#x`,
      `https://${host}:443`,
      `https://user@${host}`,
      `https://user:secret@${host}`,
      `http://${host}`,
      `https://${host.toUpperCase()}`,
      `https://${host}.`,
      ` https://${host}`,
      "https://workspace-git-feat-1878-preview-cache-deskohub.vercel.app",
      "https://workspace.example.com",
      "https://vercel.app",
      "https://-bad.vercel.app",
      "https://",
      "not a url",
      "",
      undefined,
      new String(`https://${host}`),
    ]) {
      const env = { ...input().env, VERCEL_URL: String(origin).slice(8) };
      expect(
        untyped(derive, {
          ...input(),
          env,
          deployment: { ...deploymentFor(), origin },
        })
      ).toBeUndefined();
    }
  });

  test("refuses another database endpoint and an unredacted URL", () => {
    for (const url of [
      otherUrl,
      `${directUrl}&host=ep-synthetic-cache-000002.eu-central-1.aws.neon.tech`,
      "postgresql://synthetic@localhost/neondb",
      "",
    ]) {
      expect(
        derive(input({ databaseUrl: Redacted.make(url) }))
      ).toBeUndefined();
    }
    expect(
      untyped(derive, { ...input(), databaseUrl: directUrl })
    ).toBeUndefined();
  });

  test("refuses a malformed expected target", () => {
    for (const overrides of [
      { prNumber: 0 },
      { headRef: "main" },
      { commitSha: "A".repeat(40) },
      { deploymentId: "deployment" },
      { databaseEndpoint: "0" },
    ]) {
      const expected = { ...target(), ...overrides };
      expect(
        untyped(derive, {
          ...input(),
          expected,
          deployment: { ...deploymentFor(), id: expected.deploymentId },
        })
      ).toBeUndefined();
    }
  });

  test("fails closed without logging when a reader throws", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => spyOn(console, method).mockImplementation(() => undefined)
    );
    const throwing = <T extends object>(value: T, key: keyof T & string) =>
      Object.defineProperty({ ...value }, key, {
        enumerable: true,
        get: () => {
          throw new Error(`secret ${directUrl}`);
        },
      });
    const base = input();
    const cases: unknown[] = [
      undefined,
      null,
      {},
      throwing(base, "expected"),
      throwing(base, "deployment"),
      throwing(base, "env"),
      throwing(base, "databaseUrl"),
      { ...base, expected: throwing(base.expected, "commitSha") },
      { ...base, deployment: throwing(base.deployment, "origin") },
      { ...base, env: throwing(base.env, "VERCEL_URL") },
      { ...base, env: throwing(base.env, "K_SERVICE") },
      { ...base, deployment: null },
      { ...base, env: null },
      { ...base, expected: null },
      {
        ...base,
        env: new Proxy(base.env, {
          ownKeys: () => {
            throw new Error("broken reader");
          },
        }),
      },
    ];
    try {
      for (const value of cases) {
        expect(() => untyped(derive, value)).not.toThrow();
        expect(untyped(derive, value)).toBeUndefined();
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("reads each input once, so drifting getters cannot pass a check", () => {
    const base = input();
    const reads = new Map<string, number>();
    const drifting = <T extends object>(value: T, name: string): T => {
      const result = { ...value };
      for (const [key, good] of Object.entries(value)) {
        Object.defineProperty(result, key, {
          enumerable: true,
          get: () => {
            const count = (reads.get(`${name}.${key}`) ?? 0) + 1;
            reads.set(`${name}.${key}`, count);
            // Later reads point nowhere.
            return count === 1 ? good : undefined;
          },
        });
      }
      return result;
    };
    const result = untyped(
      derive,
      drifting(
        {
          expected: drifting(base.expected, "expected"),
          deployment: drifting(base.deployment, "deployment"),
          env: drifting(base.env, "env"),
          databaseUrl: base.databaseUrl,
        },
        "input"
      )
    );
    expect(result).toEqual(derive(base));
    expect(result).toBeDefined();
    expect([...reads.values()].every((count) => count === 1)).toBe(true);
  });

  test("never mutates its input and its result cannot be changed", () => {
    const base = input();
    const before = structuredClone({ ...base, databaseUrl: undefined });
    const frozen = Object.freeze({
      ...base,
      expected: Object.freeze({ ...base.expected }),
      deployment: Object.freeze({ ...base.deployment }),
      env: Object.freeze({ ...base.env }),
    });
    const result = derive(frozen);
    expect(result).toBeDefined();
    expect({ ...base, databaseUrl: undefined }).toEqual(before);
    expect(
      result && Reflect.set(result, "audience", "https://other.vercel.app")
    ).toBe(false);
    expect(result?.audience).toBe(base.deployment.origin);
    // Changing the input afterwards leaves the derived values alone.
    const deployment = deploymentFor();
    const kept = derive(input({ deployment }));
    deployment.origin = "https://other.vercel.app";
    expect(kept?.audience).toBe(base.deployment.origin);
  });

  test("returns nothing that names the database or the request", () => {
    const result = derive(input());
    const text = JSON.stringify(result);
    expect(text).not.toContain("neon");
    expect(text).not.toContain("synthetic:");
    expect(Object.keys(result ?? {}).sort()).toEqual(
      Object.keys(result ?? {}).includes("email")
        ? ["audience", "email", "generation"]
        : ["audience", "generation", "url"]
    );
  });
});
