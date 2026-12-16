import { describe, expect, test } from "bun:test";
import type { PostHogFeatureFlagDefinition } from "@deskohub/analytics-posthog/feature-flags/management";
import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import { Effect, Option } from "effect";
import {
  CurrentFeatureFlagAccount,
  CurrentVisitorIdentity,
  CurrentWorkspaceRequestHeaders,
  withAnonymousVisitor,
} from "../../../shared/backend/workspace-request-context";
import { RequestHeaderReader } from "../../../shared/request-headers";
import { makeFeatureFlagClassifier } from "./feature-flag-classification";
import {
  makeRequestFlagEvaluation,
  makeRunEvaluations,
} from "./request-flag-evaluation";
import {
  getCurrentFeatureFlagAudience,
  workspaceReleaseSubject,
} from "./subject";

const account = PostHogDistinctId.make("workspace-account:synthetic-target");
const other = PostHogDistinctId.make("workspace-account:synthetic-other");
const key = "saved_payment_methods";
const definitions = [
  { key, exactDistinctIds: [account], variants: [], payloads: {} },
  { key: "account_avatars", variants: [], payloads: {} },
  {
    key: "cowork_passes",
    constantEnabledValue: true,
    variants: [],
    payloads: {},
  },
] satisfies PostHogFeatureFlagDefinition[];

const classify = (overrides: { saved_payment_methods?: boolean }) =>
  Effect.runPromise(
    makeFeatureFlagClassifier({ snapshot: undefined })({
      definitions: Effect.succeed(definitions),
      overrides,
    })
  );

const harness = async (
  production = true,
  overrides: { saved_payment_methods?: boolean } = {}
) => {
  const classification = await classify(overrides);
  let accountReads = 0;
  const remote: (readonly string[])[] = [];
  const subjects: PostHogDistinctId[] = [];
  let verified: PostHogDistinctId | undefined;
  const { evaluateRequestFlags } = makeRequestFlagEvaluation({
    classification: () =>
      Promise.resolve({ classified: true, ...classification }),
    audience: getCurrentFeatureFlagAudience(() =>
      Effect.sync(() => {
        accountReads++;
        return verified;
      })
    ),
    remoteEvaluationPolicy: Effect.succeed(production ? "allowed" : "disabled"),
    featureFlags: Effect.succeed({
      shutdown: Effect.void,
      evaluateFlags: ({ options, subject }) =>
        Effect.sync(() => {
          subjects.push(subject.distinctId);
          remote.push(options?.flagKeys ?? []);
          // PostHog returns an empty result under quota pressure.
          return {
            getFlag: () => undefined,
            getFlagPayload: () => undefined,
            isEnabled: () => false,
            raw: {
              getFlag: () => undefined,
              getFlagPayload: () => undefined,
              isEnabled: () => false,
            },
          };
        }),
    }),
  });
  const read = (id?: PostHogDistinctId, trusted = true) => {
    verified = trusted ? id : undefined;
    return Effect.runPromise(
      evaluateRequestFlags(makeRunEvaluations(), [key]).pipe(
        Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
        Effect.provideService(
          CurrentVisitorIdentity,
          Option.some(id ? { distinctId: id } : {})
        ),
        Effect.map((flags) => flags.getFlag(key))
      )
    );
  };
  return {
    classification,
    remote,
    read,
    accountReads: () => accountReads,
    subjects,
    all: () =>
      Effect.runPromise(
        evaluateRequestFlags(makeRunEvaluations()).pipe(
          Effect.provideService(
            RequestHeaderReader,
            Effect.succeed(new Headers())
          )
        )
      ),
  };
};

describe("account-only flag decisions", () => {
  test("matches only the exact account locally, even while another flag needs PostHog", async () => {
    const h = await harness();
    expect(h.classification.values[key]).toBeUndefined();
    expect(JSON.stringify(h.classification)).not.toContain(account);
    expect(await h.read(account)).toBe(true);
    expect(await h.read(other)).toBe(false);
    expect(await h.read()).toBe(false);
    expect(await h.read(account)).toBe(true);
    expect(h.remote).toEqual([]);
  });
  test("a quota-limited batch keeps local decisions and excludes their keys from the request", async () => {
    const h = await harness();
    await h.read(account);
    const flags = await h.all();
    expect(flags.getFlag(key)).toBe(true);
    expect(flags.getFlag("cowork_passes")).toBe(true);
    expect(flags.getFlag("account_avatars")).toBeUndefined();
    expect(h.subjects).toEqual([account]);
    expect(h.remote[0]).toContain("account_avatars");
    expect(h.remote[0]).not.toContain(key);
    expect(h.remote[0]).not.toContain("cowork_passes");
  });
  test("anonymous requests reuse a quota-limited remote answer without caching account decisions", async () => {
    const h = await harness();
    expect((await h.all()).getFlag(key)).toBe(false);
    expect(await h.read(account)).toBe(true);
    expect(await h.read()).toBe(false);
    expect((await h.all()).getFlag(key)).toBe(false);
    expect(h.subjects).toEqual([workspaceReleaseSubject.distinctId]);
  });

  test("a live account condition never releases a preview", async () => {
    const h = await harness(false);
    expect(await h.read(account)).toBe(false);
    expect(h.remote).toEqual([]);
    expect(h.accountReads()).toBe(0);
  });

  test("a visitor ID matching the rule without a verified account cannot opt in", async () => {
    const h = await harness();
    expect(await h.read(account, false)).toBe(false);
    expect(h.remote).toEqual([]);
  });

  test("a denied API grant supersedes a website grant and an account-shaped visitor", async () => {
    const audience = getCurrentFeatureFlagAudience(() =>
      Effect.succeed(account)
    );
    const headers = new Headers();
    const read = audience.pipe(
      Effect.provideService(CurrentWorkspaceRequestHeaders, headers),
      Effect.provideService(
        CurrentVisitorIdentity,
        Option.some({ distinctId: account })
      ),
      Effect.provideService(
        CurrentFeatureFlagAccount,
        Effect.succeed(undefined)
      )
    );
    expect(await Effect.runPromise(read)).toEqual({
      subject: workspaceReleaseSubject,
      request: headers,
    });
    expect(await Effect.runPromise(withAnonymousVisitor(audience))).toEqual({
      subject: workspaceReleaseSubject,
      request: undefined,
    });
  });

  test("an ordinary visitor can still evaluate remote flags but cannot become an account", async () => {
    const visitor = PostHogDistinctId.make("synthetic-browser");
    const headers = new Headers();
    const read = (distinctId: PostHogDistinctId) =>
      Effect.runPromise(
        getCurrentFeatureFlagAudience(undefined).pipe(
          Effect.provideService(CurrentWorkspaceRequestHeaders, headers),
          Effect.provideService(
            CurrentVisitorIdentity,
            Option.some({ distinctId })
          )
        )
      );
    expect(await read(visitor)).toEqual({
      subject: { distinctId: visitor, sendFeatureFlagEvents: true },
      request: headers,
    });
    expect(await read(account)).toEqual({
      subject: workspaceReleaseSubject,
      request: headers,
    });
  });

  test.each([true, false])(
    "a constant override of %p never reads account state",
    async (enabled) => {
      const h = await harness(false, { saved_payment_methods: enabled });
      expect(await h.read(account)).toBe(enabled);
      expect(await h.read(other)).toBe(enabled);
      expect(h.remote).toEqual([]);
      expect(h.accountReads()).toBe(0);
    }
  );
});
