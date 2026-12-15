import { describe, expect, test } from "bun:test";
import { desiredPreviewEnvironment } from "./preview-environment.mjs";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
} from "./preview-generation";
import { previewApiService } from "./preview-identity.mjs";
import {
  type PreviewProbeResponse,
  verifyPreviewProbeResponse,
} from "./preview-probe-response";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "chore/1878-frontend-preview-proof",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-proof-1878",
  databaseEndpoint: "b".repeat(64),
  ...overrides,
});

const generationOf = (expected: PreviewProofTarget) => {
  const generation = previewProofIdentity(expected)?.generation;
  if (!generation) throw new Error("synthetic target must have an identity");
  return generation;
};

/** The body the per-PR API declares, derived here without the verifier. */
const declaredBody = (expected = target()) => {
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });
  const workerTag = `c-${expected.commitSha.slice(0, 16)}`;
  return {
    commitSha: expected.commitSha,
    generation: generationOf(expected),
    cloudRunRevision: `${desired.resources.services.api}-${workerTag}`,
    workerTag,
  };
};

const headersFor = (body: Record<string, string>) =>
  new Headers({
    "cache-control": "private, no-store",
    "content-type": "application/json",
    [backendRevisionHeader]: body.commitSha ?? "",
    [cloudRunRevisionHeader]: body.cloudRunRevision ?? "",
    [previewGenerationHeader]: body.generation ?? "",
  });

const responseFor = (
  expected = target(),
  overrides: Partial<PreviewProbeResponse> = {}
): PreviewProbeResponse => {
  const body = declaredBody(expected);
  return { status: 200, headers: headersFor(body), body, ...overrides };
};

describe("verifyPreviewProbeResponse", () => {
  test("accepts the declared API response and returns a fresh proof", () => {
    const response = responseFor();
    const proof = verifyPreviewProbeResponse(target(), response);
    expect(proof).toEqual(declaredBody());
    expect(Object.is(proof, response.body)).toBe(false);
    expect(Object.keys(proof ?? {}).sort()).toEqual([
      "cloudRunRevision",
      "commitSha",
      "generation",
      "workerTag",
    ]);
  });

  test("accepts a null-prototype body after JSON round trips", () => {
    const body = Object.assign(Object.create(null), declaredBody());
    expect(
      verifyPreviewProbeResponse(target(), responseFor(target(), { body }))
    ).toEqual(declaredBody());
    const parsed = JSON.parse(JSON.stringify(declaredBody()));
    expect(
      verifyPreviewProbeResponse(
        target(),
        responseFor(target(), { body: parsed })
      )
    ).toEqual(declaredBody());
  });

  // Siblings at one commit: another PR, a redeploy and a recreated database.
  const siblings: readonly [string, PreviewProofTarget][] = [
    ["another PR", target({ prNumber: 1879, headRef: "chore/other" })],
    ["another head ref", target({ headRef: "chore/1878-recreated" })],
    ["another deployment", target({ deploymentId: "dpl_Synthetic1879" })],
    ["another Neon branch", target({ neonBranchId: "br-synthetic-other" })],
    ["another database", target({ databaseEndpoint: "c".repeat(64) })],
  ];

  test.each(siblings)("refuses a concurrent sibling on %s", (_, sibling) => {
    expect(verifyPreviewProbeResponse(sibling, responseFor())).toBeUndefined();
    expect(
      verifyPreviewProbeResponse(target(), responseFor(sibling))
    ).toBeUndefined();
    expect(verifyPreviewProbeResponse(sibling, responseFor(sibling))).toEqual(
      declaredBody(sibling)
    );
  });

  test.each(siblings)(
    "refuses headers and body swapped with %s",
    (_, sibling) => {
      const ours = declaredBody();
      const theirs = declaredBody(sibling);
      expect(
        verifyPreviewProbeResponse(target(), {
          status: 200,
          headers: headersFor(theirs),
          body: ours,
        })
      ).toBeUndefined();
      expect(
        verifyPreviewProbeResponse(target(), {
          status: 200,
          headers: headersFor(ours),
          body: theirs,
        })
      ).toBeUndefined();
    }
  );

  test("refuses a stale revision of the same PR", () => {
    const stale = target({ commitSha: "9".repeat(40) });
    expect(
      verifyPreviewProbeResponse(target(), responseFor(stale))
    ).toBeUndefined();
    const body = { ...declaredBody(), commitSha: stale.commitSha };
    expect(
      verifyPreviewProbeResponse(target(), {
        status: 200,
        headers: headersFor(body),
        body,
      })
    ).toBeUndefined();
  });

  const swappedFields: readonly [string, Record<string, string>][] = [
    [
      "the field values swapped",
      {
        commitSha: declaredBody().generation,
        generation: declaredBody().commitSha,
      },
    ],
    [
      "the pilot API revision",
      {
        cloudRunRevision: `${previewApiService}-${declaredBody().workerTag}`,
      },
    ],
    [
      "a tasks worker revision",
      {
        cloudRunRevision: `${
          desiredPreviewEnvironment({
            repository_id: deskohubRepositoryId,
            pr_number: 1878,
            head_ref: target().headRef,
            head_sha: target().commitSha,
          }).resources.services["tasks-worker"]
        }-${declaredBody().workerTag}`,
      },
    ],
    ["another worker tag", { workerTag: "c-0000000000000000" }],
    ["an uppercase commit", { commitSha: "A".repeat(40) }],
  ];

  test.each(swappedFields)("refuses a response with %s", (_, overrides) => {
    const body = { ...declaredBody(), ...overrides };
    expect(
      verifyPreviewProbeResponse(target(), {
        status: 200,
        headers: headersFor(body),
        body,
      })
    ).toBeUndefined();
  });

  test.each([
    backendRevisionHeader,
    cloudRunRevisionHeader,
    previewGenerationHeader,
  ])("refuses a missing, changed or repeated %s header", (name) => {
    const missing = responseFor();
    missing.headers.delete(name);
    expect(verifyPreviewProbeResponse(target(), missing)).toBeUndefined();

    const changed = responseFor();
    changed.headers.set(name, `${changed.headers.get(name)}x`);
    expect(verifyPreviewProbeResponse(target(), changed)).toBeUndefined();

    const repeated = responseFor();
    repeated.headers.append(name, repeated.headers.get(name) ?? "");
    expect(verifyPreviewProbeResponse(target(), repeated)).toBeUndefined();
  });

  test.each([0, 201, 204, 304, 401, 503])("refuses status %d", (status) => {
    expect(
      verifyPreviewProbeResponse(target(), responseFor(target(), { status }))
    ).toBeUndefined();
  });

  test("refuses extra, missing or non-string body fields", () => {
    const declared = declaredBody();
    const { workerTag: _, ...missing } = declared;
    const bodies: unknown[] = [
      { ...declared, deploymentId: target().deploymentId },
      { ...declared, [Symbol("extra")]: "x" },
      missing,
      { ...declared, generation: [declared.generation] },
      { ...declared, commitSha: undefined },
    ];
    for (const body of bodies) {
      expect(
        verifyPreviewProbeResponse(target(), responseFor(target(), { body }))
      ).toBeUndefined();
    }
  });

  test("refuses inherited and non-plain bodies", () => {
    const declared = declaredBody();
    class Proof {
      commitSha = declared.commitSha;
      generation = declared.generation;
      cloudRunRevision = declared.cloudRunRevision;
      workerTag = declared.workerTag;
    }
    const bodies: unknown[] = [
      Object.create(declared),
      new Proof(),
      Object.assign([], declared),
      JSON.stringify(declared),
      null,
      undefined,
      42,
    ];
    for (const body of bodies) {
      expect(
        verifyPreviewProbeResponse(target(), responseFor(target(), { body }))
      ).toBeUndefined();
    }
  });

  test("never throws on hostile or malformed input", () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("hostile");
        },
      }
    );
    const throwingHeaders = new Headers();
    throwingHeaders.get = () => {
      throw new Error("hostile");
    };
    const cases: [unknown, unknown][] = [
      [target(), responseFor(target(), { body: hostile })],
      [target(), responseFor(target(), { headers: throwingHeaders })],
      [
        target(),
        {
          ...responseFor(),
          headers: Object.fromEntries(responseFor().headers),
        },
      ],
      [target(), null],
      [target(), undefined],
      [{ ...target(), prNumber: 0 }, responseFor()],
      [{ ...target(), headRef: "main" }, responseFor()],
      [{ ...target(), commitSha: "a".repeat(39) }, responseFor()],
      [{ ...target(), deploymentId: "Synthetic" }, responseFor()],
      [null, responseFor()],
    ];
    for (const args of cases) {
      const verify = () =>
        Reflect.apply(verifyPreviewProbeResponse, undefined, args);
      expect(verify).not.toThrow();
      expect(verify()).toBeUndefined();
    }
  });
});
