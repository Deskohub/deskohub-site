import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { GoogleIdToken } from "@deskohub/google-oidc";
import { previewFrontendProvider } from "@deskohub/workspace-cloud-run/preview-environment";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Exit, Fiber, Layer, Redacted, Scope } from "effect";
import { HttpClient } from "effect/http";
import {
  frontendEnv,
  otherDatabaseUrl,
  previewTarget,
} from "./preview-cache-receiver.test-utils";
import { previewFrontendIdentity } from "./preview-frontend-identity";
import {
  exchangesOf,
  fakeGoogle,
  identityInputFor,
  subjectTokens,
} from "./preview-frontend-identity.test-utils";
import { apiCallerOf, bindingFor } from "./preview-frontend-startup.test-utils";

const own = previewTarget();
/** Another PR built from the same head commit. */
const sibling = previewTarget({
  prNumber: 1879,
  headRef: "feat/1879-sibling",
  deploymentId: "dpl_SyntheticSibling1879",
});
/** A second deployment of the same PR and commit. */
const redeploy = previewTarget({ deploymentId: "dpl_SyntheticRedeploy1878" });
/** The PR's previous push. */
const stale = previewTarget({
  commitSha: "b".repeat(40),
  deploymentId: "dpl_SyntheticStale1878",
});

const stsAudience = `//iam.googleapis.com/${previewFrontendProvider}`;
const unavailable = new BackendUnavailable({ reason: "authorization" });

const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(
  (method) => spyOn(console, method)
);
afterEach(() => {
  for (const spy of consoleSpies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockClear();
  }
});

const setup = (expected = own, google = fakeGoogle()) => {
  const subject = subjectTokens(expected.deploymentId);
  const identity = previewFrontendIdentity(identityInputFor(expected), {
    getSubjectToken: subject.getSubjectToken,
    httpClient: google.client,
  });
  return { subject, google, identity };
};

/** Calls the factory with arguments its types would reject. */
const untypedIdentity = (
  ...args: unknown[]
): Effect.Effect<unknown, unknown, Scope.Scope> =>
  Reflect.apply(previewFrontendIdentity, undefined, args);

const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flip(effect));

describe("previewFrontendIdentity", () => {
  test("contacts nothing until authorization runs", async () => {
    const { subject, google, identity } = setup();
    expect(subject.reads).toBe(0);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { authorization } = yield* identity;
          expect(subject.reads).toBe(0);
          expect(google.calls).toHaveLength(0);
          yield* authorization;
        })
      )
    );
    expect(subject.reads).toBe(1);
    expect(google.calls).toHaveLength(2);
  });

  test("sends exactly the PR's invoker, audience and frontend provider", async () => {
    const { google, identity } = setup();
    const token = await Effect.runPromise(
      Effect.scoped(Effect.flatMap(identity, (id) => id.authorization))
    );
    const { sts, iam } = await exchangesOf(google);
    const { invoker, audience } = apiCallerOf(own);
    expect(sts).toEqual([
      {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        audience: stsAudience,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        subject_token: `synthetic-vercel-oidc-${own.deploymentId}-1`,
      },
    ]);
    expect(iam).toEqual([
      {
        url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(invoker)}:generateIdToken`,
        authorization: "Bearer synthetic-access-1",
        body: { audience, includeEmail: true },
      },
    ]);
    expect(Redacted.isRedacted(token)).toBe(true);
    expect(String(token)).not.toContain(Redacted.value(token));
  });

  test("concurrent and later runs share one cached token", async () => {
    const { subject, google, identity } = setup();
    const tokens = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { authorization } = yield* identity;
          const first = yield* Effect.all(
            [authorization, authorization, authorization],
            { concurrency: "unbounded" }
          );
          return [...first, yield* authorization];
        })
      )
    );
    expect(new Set(tokens.map(Redacted.value)).size).toBe(1);
    expect(subject.reads).toBe(1);
    expect(google.calls).toHaveLength(2);
  });

  test("sibling PRs on the same commit each mint their own identity", async () => {
    const google = fakeGoogle();
    const ownSetup = setup(own, google);
    const siblingSetup = setup(sibling, google);
    const [ownToken, siblingToken] = await Effect.runPromise(
      Effect.scoped(
        Effect.all([ownSetup.identity, siblingSetup.identity]).pipe(
          Effect.flatMap(([a, b]) =>
            Effect.all([a.authorization, b.authorization])
          )
        )
      )
    );
    expect(Redacted.value(ownToken)).not.toBe(Redacted.value(siblingToken));
    const { sts, iam } = await exchangesOf(google);
    expect(sts.map(({ subject_token }) => subject_token)).toEqual([
      `synthetic-vercel-oidc-${own.deploymentId}-1`,
      `synthetic-vercel-oidc-${sibling.deploymentId}-1`,
    ]);
    expect(sts.every(({ audience }) => audience === stsAudience)).toBe(true);
    expect(apiCallerOf(own).invoker).not.toBe(apiCallerOf(sibling).invoker);
    expect(iam.map(({ url, body }) => ({ url, body }))).toEqual(
      [own, sibling].map((expected) => {
        const { invoker, audience } = apiCallerOf(expected);
        return {
          url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(invoker)}:generateIdToken`,
          body: { audience, includeEmail: true },
        };
      })
    );
  });

  test("two deployments of one PR never share a token in a common scope", async () => {
    const google = fakeGoogle();
    const first = setup(own, google);
    const second = setup(redeploy, google);
    expect(apiCallerOf(redeploy)).toEqual(apiCallerOf(own));
    // An outer layer build that already holds a token cache of its own.
    const memoMap = Layer.makeMemoMapUnsafe();
    const stray = fakeGoogle();
    const [a, b, again] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.buildWithMemoMap(
            GoogleIdToken.Default,
            memoMap,
            yield* Effect.scope
          ).pipe(Effect.provideService(HttpClient.HttpClient, stray.client));
          const one = yield* first.identity;
          const two = yield* second.identity;
          return [
            yield* one.authorization,
            yield* two.authorization,
            yield* two.authorization,
          ] as const;
        })
      ).pipe(Effect.provideService(Layer.CurrentMemoMap, memoMap))
    );
    expect(Redacted.value(a)).not.toBe(Redacted.value(b));
    expect(Redacted.value(again)).toBe(Redacted.value(b));
    expect(first.subject.reads).toBe(1);
    expect(second.subject.reads).toBe(1);
    expect(stray.calls).toHaveLength(0);
    const { sts } = await exchangesOf(google);
    expect(sts.map(({ subject_token }) => subject_token)).toEqual([
      `synthetic-vercel-oidc-${own.deploymentId}-1`,
      `synthetic-vercel-oidc-${redeploy.deploymentId}-1`,
    ]);
  });

  test("each run of one identity effect has its own cache", async () => {
    const { subject, identity } = setup();
    const once = Effect.scoped(
      Effect.flatMap(identity, (id) => id.authorization)
    );
    const [a, b] = await Effect.runPromise(
      Effect.scoped(Effect.all([once, once]))
    );
    expect(Redacted.value(a)).not.toBe(Redacted.value(b));
    expect(subject.reads).toBe(2);
  });

  describe("refuses local inputs it cannot bind, with zero reads", () => {
    const valid = () => identityInputFor(own);
    const cases: [string, () => unknown][] = [
      ["a stale binding", () => ({ ...valid(), binding: bindingFor(stale) })],
      [
        "a sibling's binding",
        () => ({ ...valid(), binding: bindingFor(sibling) }),
      ],
      [
        "a corrupt binding",
        () => ({ ...valid(), binding: new Uint8Array([1]) }),
      ],
      [
        "another deployment's Vercel env",
        () => ({ ...valid(), env: frontendEnv(redeploy) }),
      ],
      ["empty Vercel env", () => ({ ...valid(), env: {} })],
      [
        "another database",
        () => ({ ...valid(), databaseUrl: Redacted.make(otherDatabaseUrl) }),
      ],
      [
        "a plaintext database URL",
        () => ({
          ...valid(),
          databaseUrl: Redacted.value(valid().databaseUrl),
        }),
      ],
      [
        "a missing binding",
        () => {
          const { binding: _, ...rest } = valid();
          return rest;
        },
      ],
      ["inherited fields", () => Object.create(valid())],
      [
        "a throwing field",
        () =>
          Object.defineProperty({ ...valid() }, "env", {
            enumerable: true,
            get: () => {
              throw new Error("synthetic");
            },
          }),
      ],
      ["null", () => null],
    ];
    test.each(cases)("%s", async (_, input) => {
      const google = fakeGoogle();
      const subject = subjectTokens("refused");
      const identity = untypedIdentity(input(), {
        getSubjectToken: subject.getSubjectToken,
        httpClient: google.client,
      });
      expect(await failureOf(Effect.scoped(identity))).toEqual(unavailable);
      expect(subject.reads).toBe(0);
      expect(google.calls).toHaveLength(0);
    });
  });

  describe("refuses dependencies it cannot use", () => {
    const google = fakeGoogle();
    const getSubjectToken = () => Promise.resolve("synthetic");
    const cases: [string, () => unknown][] = [
      ["a missing client", () => ({ getSubjectToken })],
      ["a missing subject token", () => ({ httpClient: google.client })],
      [
        "a non-function subject token",
        () => ({ getSubjectToken: "synthetic", httpClient: google.client }),
      ],
      [
        "a non-client",
        () => ({ getSubjectToken, httpClient: { execute: () => undefined } }),
      ],
      [
        "inherited dependencies",
        () => Object.create({ getSubjectToken, httpClient: google.client }),
      ],
      [
        "a throwing dependency",
        () =>
          Object.defineProperty(
            { httpClient: google.client },
            "getSubjectToken",
            {
              get: () => {
                throw new Error("synthetic");
              },
            }
          ),
      ],
      ["undefined", () => undefined],
    ];
    test.each(cases)("%s", async (_, dependencies) => {
      const identity = untypedIdentity(identityInputFor(own), dependencies());
      expect(await failureOf(Effect.scoped(identity))).toEqual(unavailable);
      expect(google.calls).toHaveLength(0);
    });
  });

  test("reads every argument once, at the call, and ignores later changes", async () => {
    const google = fakeGoogle();
    const subject = subjectTokens("snapshot");
    const reads: Record<string, number> = {};
    const counted = <Fields extends object>(fields: Fields) =>
      Object.defineProperties(
        { ...fields },
        Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            key,
            {
              enumerable: true,
              get: () => {
                reads[key] = (reads[key] ?? 0) + 1;
                return value;
              },
            },
          ])
        )
      );
    const input = identityInputFor(own);
    const env = { ...input.env };
    const binding = new Uint8Array(input.binding);
    const identity = previewFrontendIdentity(
      counted({ ...input, env, binding }),
      counted({
        getSubjectToken: subject.getSubjectToken,
        httpClient: google.client,
      })
    );
    const snapshot = { ...reads };
    expect(snapshot).toEqual({
      binding: 1,
      env: 1,
      databaseUrl: 1,
      getSubjectToken: 1,
      httpClient: 1,
    });
    env.VERCEL_DEPLOYMENT_ID = sibling.deploymentId;
    binding.fill(0);
    const token = await Effect.runPromise(
      Effect.scoped(Effect.flatMap(identity, (id) => id.authorization))
    );
    expect(Redacted.isRedacted(token)).toBe(true);
    expect(reads).toEqual(snapshot);
    const { iam } = await exchangesOf(google);
    expect(iam[0]?.body).toEqual({
      audience: apiCallerOf(own).audience,
      includeEmail: true,
    });
  });

  test("ignores replaced dependencies after the call", async () => {
    const google = fakeGoogle();
    const other = fakeGoogle();
    const subject = subjectTokens("original");
    const dependencies = {
      getSubjectToken: subject.getSubjectToken,
      httpClient: google.client,
    };
    const identity = previewFrontendIdentity(
      identityInputFor(own),
      dependencies
    );
    dependencies.getSubjectToken = () => Promise.resolve("replaced");
    dependencies.httpClient = other.client;
    await Effect.runPromise(
      Effect.scoped(Effect.flatMap(identity, (id) => id.authorization))
    );
    expect(subject.reads).toBe(1);
    expect(google.calls).toHaveLength(2);
    expect(other.calls).toHaveLength(0);
  });

  describe("maps provider failures to authorization unavailable", () => {
    const cases: [string, () => ReturnType<typeof setup>][] = [
      [
        "an STS rejection",
        () =>
          setup(
            own,
            fakeGoogle((phase) =>
              phase === "sts"
                ? Effect.succeed(new Response(null, { status: 403 }))
                : undefined
            )
          ),
      ],
      [
        "an IAM rejection",
        () =>
          setup(
            own,
            fakeGoogle((phase) =>
              phase === "iam"
                ? Effect.succeed(new Response(null, { status: 403 }))
                : undefined
            )
          ),
      ],
      [
        "a transport defect",
        () =>
          setup(
            own,
            fakeGoogle(() => Effect.die(new Error("synthetic")))
          ),
      ],
      [
        "a rejected subject token",
        () => {
          const google = fakeGoogle();
          return {
            subject: subjectTokens("unused"),
            google,
            identity: previewFrontendIdentity(identityInputFor(own), {
              getSubjectToken: () => Promise.reject(new Error("synthetic")),
              httpClient: google.client,
            }),
          };
        },
      ],
      [
        "a throwing subject token",
        () => {
          const google = fakeGoogle();
          return {
            subject: subjectTokens("unused"),
            google,
            identity: previewFrontendIdentity(identityInputFor(own), {
              getSubjectToken: () => {
                throw new Error("synthetic");
              },
              httpClient: google.client,
            }),
          };
        },
      ],
    ];
    test.each(cases)("%s", async (_, make) => {
      const { identity } = make();
      const error = await failureOf(
        Effect.scoped(Effect.flatMap(identity, (id) => id.authorization))
      );
      expect(error).toEqual(unavailable);
      expect(JSON.stringify(error)).not.toContain("synthetic-vercel-oidc");
    });
  });

  test("a failed mint is not cached", async () => {
    let failNext = true;
    const google = fakeGoogle((phase) => {
      if (phase !== "sts" || !failNext) return undefined;
      failNext = false;
      return Effect.succeed(new Response(null, { status: 403 }));
    });
    const { subject, identity } = setup(own, google);
    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(identity, ({ authorization }) =>
          Effect.all([Effect.flip(authorization), authorization])
        )
      )
    );
    expect(results[0]).toEqual(unavailable);
    expect(Redacted.isRedacted(results[1])).toBe(true);
    expect(subject.reads).toBe(2);
  });

  test("refuses authorization once its scope closes, even when cached", async () => {
    const { subject, google, identity } = setup();
    const scope = await Effect.runPromise(Scope.make());
    const { authorization } = await Effect.runPromise(
      Scope.provide(identity, scope)
    );
    await Effect.runPromise(authorization);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(await failureOf(authorization)).toEqual(unavailable);
    expect(subject.reads).toBe(1);
    expect(google.calls).toHaveLength(2);
  });

  test("refuses authorization once its scope closes mid-mint", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const google = fakeGoogle((phase) =>
      phase === "sts"
        ? Effect.promise(() => gate).pipe(
            Effect.as(Response.json({ access_token: "synthetic-access" }))
          )
        : undefined
    );
    const { identity } = setup(own, google);
    const scope = await Effect.runPromise(Scope.make());
    const { authorization } = await Effect.runPromise(
      Scope.provide(identity, scope)
    );
    const pending = Effect.runPromise(Effect.exit(authorization));
    while (google.calls.length === 0) await Bun.sleep(1);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    release();
    expect(await pending).toEqual(Exit.fail(unavailable));
    expect(google.calls).toHaveLength(1);
    expect(await failureOf(authorization)).toEqual(unavailable);
  });

  test("a caller's own interruption stays an interruption", async () => {
    const google = fakeGoogle((phase) =>
      phase === "sts" ? Effect.never : undefined
    );
    const { identity } = setup(own, google);
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { authorization } = yield* identity;
          const fiber = yield* Effect.forkChild(authorization);
          while (google.calls.length === 0) yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        })
      )
    );
    expect(Exit.hasInterrupts(exit)).toBe(true);
  });

  test("evicts only the exact rejected token", async () => {
    const google = fakeGoogle();
    const first = setup(own, google);
    const second = setup(redeploy, google);
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const one = yield* first.identity;
          const two = yield* second.identity;
          const token = yield* one.authorization;
          const otherToken = yield* two.authorization;
          yield* one.invalidateAuthorization(
            Redacted.make(Redacted.value(token))
          );
          yield* one.invalidateAuthorization(otherToken);
          const kept = yield* one.authorization;
          yield* one.invalidateAuthorization(token);
          const replaced = yield* one.authorization;
          const otherKept = yield* two.authorization;
          return { token, kept, replaced, otherToken, otherKept };
        })
      )
    );
    expect(result.kept).toBe(result.token);
    expect(Redacted.value(result.replaced)).not.toBe(
      Redacted.value(result.token)
    );
    expect(result.otherKept).toBe(result.otherToken);
    expect(first.subject.reads).toBe(2);
    expect(second.subject.reads).toBe(1);
  });
});
