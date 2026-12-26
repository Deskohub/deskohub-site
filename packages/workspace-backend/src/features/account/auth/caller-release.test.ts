import { expect, test } from "bun:test";
import { decodePostHogFeatureFlagValue } from "@deskohub/analytics-posthog/feature-flags";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import {
  Caller,
  CallerAuthenticationUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result } from "effect";
import { makeRecordingWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import { decidePaymentRelease } from "../../checkout/checkout-release-decision";
import {
  type FeatureFlagAudience,
  getCurrentFeatureFlagAudience,
  workspaceReleaseSubject,
} from "../../feature-flags/backend/subject";
import { WorkspaceFeatureFlagSourcesLoader } from "../../feature-flags/backend/workspace-feature-flag.service";
import { decideReleaseForCaller } from "./caller-release";

const accountId = customerAccountIdSchema.make("synthetic-release-account");
const accountSubject = getPostHogAccountDistinctId(accountId);
const visitorId = "synthetic-visitor";
const cookie = "__Secure-better-auth.session_token=synthetic-session";

type CallerSession = NonNullable<(typeof Caller.Service)["session"]>;

const signedInSession = (
  standing: { readonly deletionPending?: true; readonly review?: true } = {}
): CallerSession =>
  Result.succeed(
    Option.some({
      customer: {
        accountId,
        email: testEmailAddress("caller-release"),
        locale: null,
      },
      deletionPending: standing.deletionPending ?? false,
      review: standing.review ?? false,
    })
  );

const caller = (
  overrides: Partial<typeof Caller.Service> = {}
): typeof Caller.Service => ({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  ...overrides,
});

/** Runs `decision` for `current`, whose ledger's latest decision is `ledger`. */
const decideFor = async <A, E>(
  current: typeof Caller.Service,
  decision: Effect.Effect<A, E>,
  ledger?: "grant" | "withdraw"
) => {
  const database = await makeRecordingWorkspaceDatabase(() =>
    ledger
      ? [[ledger, "a".repeat(64), "cs-CZ", "2026-01-01 00:00:00+00", "banner"]]
      : []
  );
  const value = await Effect.runPromise(
    decideReleaseForCaller(decision).pipe(
      Effect.provide(
        Layer.merge(database.layer, Layer.succeed(Caller, current))
      )
    )
  );
  return { value, ledgerReads: database.statements.length };
};

const audience = getCurrentFeatureFlagAudience(undefined);
const consented = { analyticsConsent: { visitorId } };

test.each<
  [string, Partial<typeof Caller.Service>, "grant" | "withdraw" | undefined]
>([
  ["a visitor who didn't consent", {}, undefined],
  [
    "a consenting visitor without an identifier",
    { analyticsConsent: {} },
    undefined,
  ],
  [
    "a signed-in customer whose device didn't consent",
    { cookie, session: signedInSession() },
    "grant",
  ],
  [
    "a customer whose account withdrew consent",
    { ...consented, cookie, session: signedInSession() },
    "withdraw",
  ],
  [
    "a customer without a consent decision",
    { ...consented, cookie, session: signedInSession() },
    undefined,
  ],
  [
    "a customer whose account is being deleted",
    {
      ...consented,
      cookie,
      session: signedInSession({ deletionPending: true }),
    },
    "grant",
  ],
  [
    "a review account",
    { ...consented, cookie, session: signedInSession({ review: true }) },
    "grant",
  ],
  [
    "a customer whose session can't be read",
    {
      ...consented,
      cookie,
      session: Result.fail(new CallerAuthenticationUnavailable()),
    },
    "grant",
  ],
])("evaluates releases anonymously for %s", async (_who, who, ledger) => {
  const { value } = await decideFor(caller(who), audience, ledger);
  expect(value.subject).toEqual(workspaceReleaseSubject);
  expect(value.account).toBeUndefined();
});

test("evaluates releases for a consenting signed-out visitor", async () => {
  const { value, ledgerReads } = await decideFor(caller(consented), audience);
  expect(String(value.subject.distinctId)).toBe(visitorId);
  expect(value.account).toBeUndefined();
  expect(ledgerReads).toBe(0);
});

test("evaluates releases for the account that consented, reading its consent once", async () => {
  const { value, ledgerReads } = await decideFor(
    caller({ ...consented, cookie, session: signedInSession() }),
    Effect.andThen(audience, audience),
    "grant"
  );
  expect(value.subject.distinctId).toBe(accountSubject);
  expect(value.account).toBe(accountSubject);
  expect(ledgerReads).toBe(1);
});

test("never takes a visitor identifier for an account", async () => {
  const { value } = await decideFor(
    caller({ analyticsConsent: { visitorId: accountSubject } }),
    audience
  );
  expect(value.subject).toEqual(workspaceReleaseSubject);
});

test("reads no consent for switches that are the same for everyone", async () => {
  const { ledgerReads } = await decideFor(
    caller({ ...consented, cookie, session: signedInSession() }),
    Effect.void,
    "grant"
  );
  expect(ledgerReads).toBe(0);
});

test("decides every payment switch in one request scope, and each call in its own", async () => {
  const audiences: FeatureFlagAudience[] = [];
  let builds = 0;
  const evaluate = audience.pipe(
    Effect.tap((current) => Effect.sync(() => audiences.push(current)))
  );
  const sources = Layer.succeed(WorkspaceFeatureFlagSourcesLoader, async () => {
    builds += 1;
    return {
      globalValues: async () => undefined,
      globalValue: async () => undefined,
      constancy: async () => ({ kind: "per-request" as const }),
      liveConstantValue: () => Effect.succeedNone,
      makeRequestFlags: () => ({
        evaluate: () =>
          Effect.as(evaluate, {
            getFlag: (key) =>
              decodePostHogFeatureFlagValue(postHogFeatureFlags, key)(true),
          }),
        isEnabled: () => Effect.as(evaluate, true),
      }),
    };
  });
  const decision = decidePaymentRelease.pipe(Effect.provide(sources));

  const { value } = await decideFor(caller(consented), decision);
  expect(Object.values(value)).not.toContain(false);
  expect(builds).toBe(1);
  expect(new Set(audiences.map(({ request }) => request)).size).toBe(1);

  await decideFor(caller(consented), decision);
  expect(new Set(audiences.map(({ request }) => request)).size).toBe(2);
});
