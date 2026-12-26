import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { Context, Effect, Layer, Option } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import type { IWorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";

// Served outside Next.js, a request never reaches Next's request APIs or the
// Next.js edge's gates, which decide through React `cache` and a nested
// runner.
const nextRequestApi = mock(() => {
  throw new Error("Next.js request API reached outside Next.js");
});
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: nextRequestApi,
  cookies: nextRequestApi,
}));
mock.module("@/features/feature-flags/backend/release-gate.server", () => ({
  releaseGateForRequest: () => {
    throw new Error("Next.js edge release gate loaded");
  },
}));

// PostHog answers from each request's own headers, so a decision shared
// across requests would show.
const evaluations: string[] = [];
class RequestFeatureFlags extends Context.Service<
  RequestFeatureFlags,
  IWorkspaceFeatureFlagService
>()("@deskohub-workspace/feature-flags/WorkspaceFeatureFlagService") {}
const { currentRequestHeaders, withWorkspaceRequestContext } = await import(
  "@/shared/backend/workspace-request-context"
);
// Release gates decide over the backend service, so mock it where they read it.
const realFeatureFlagService = await import(
  "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service"
);
mock.module(
  "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service",
  () => ({
    ...realFeatureFlagService,
    WorkspaceFeatureFlagService: Object.assign(RequestFeatureFlags, {
      Default: Layer.succeed(RequestFeatureFlags, {
        isEnabled: (key: string) =>
          currentRequestHeaders.pipe(
            Effect.orDie,
            Effect.map((headers) => {
              evaluations.push(`${headers.get("x-test-request")} ${key}`);
              return (headers.get("x-test-flags") ?? "")
                .split(",")
                .includes(key);
            })
          ),
        decision: () =>
          Effect.die("account state is never stored; it reads isOpen"),
        evaluateFlags: () => Effect.die("not used by release gates"),
        constantValue: () => Effect.succeed(Option.none()),
      }),
    }),
  })
);

const { CustomerAgentConnections } = await import(
  "@/features/account/backend/auth/customer-agent-connections.service"
);
const { CustomerPasskeys } = await import(
  "@/features/account/backend/auth/customer-passkeys.service"
);
const { CurrentCustomerAccount } = await import(
  "@/features/account/backend/current-customer-account"
);
const { CustomerAuthentication } = await import(
  "@/features/account/backend/customer-authentication.service"
);
const { testSessionProfile } = await import(
  "./customer-authentication.test-utils"
);
const { CustomerAvatarService } = await import(
  "@/features/account/backend/customer-avatar.service"
);
const { CustomerProfileService } = await import(
  "@/features/account/backend/customer-profile.service"
);
const { ReferralServiceMock } = await import(
  "@/features/referrals/referral.service.mock"
);
const { ReferralSignupIntentRepository } = await import(
  "@/features/referrals/signup-intent.repository"
);
const { ReviewAccountsMock } = await import(
  "@/features/review-accounts/backend/review-accounts.repository.mock"
);
const { accountStateCapabilitiesForRun } = await import(
  "@deskohub/workspace-backend/features/account/backend/account-state-capabilities"
);
const { runAccountReleaseLayers } = await import(
  "./account-state-capabilities"
);
const { loadAccountState } = await import("./account-state");

const requestName = currentRequestHeaders.pipe(
  Effect.orDie,
  Effect.map((headers) => headers.get("x-test-request") ?? "missing")
);

const requestSession = requestName.pipe(
  Effect.map((name) => ({
    accountId: customerAccountIdSchema.make(`account-${name}`),
    email: reservationCustomerEmailSchema.make(testEmailAddress(name)),
    deletionRequested: false,
    ...testSessionProfile,
  }))
);

/** The account services over fakes that answer for each request's session. */
const services = {
  authentication: Layer.mock(CustomerAuthentication, {
    currentUser: requestSession,
  }),
  currentAccount: Layer.mock(CurrentCustomerAccount, {
    resolve: requestSession.pipe(
      Effect.map((session) => ({
        kind: "linked" as const,
        session,
        reviewMarker: "absent" as const,
        account: {
          accountId: session.accountId,
          dotyposCustomerId: DotyposCustomerIdSchema.make(
            `customer-${session.accountId}`
          ),
        },
        autoLinked: false,
      }))
    ),
  }),
  profile: Layer.mock(CustomerProfileService, {
    load: () =>
      Effect.succeed({
        firstName: "Ada",
        lastName: "Lovelace",
        phone: null,
        billing: null,
      }),
  }),
  avatar: Layer.mock(CustomerAvatarService, {
    lookup: () => Effect.succeed(null),
  }),
  passkeys: Layer.mock(CustomerPasskeys, { list: Effect.succeed([]) }),
  assistants: Layer.mock(CustomerAgentConnections, {
    list: Effect.succeed([]),
  }),
  reviewAccounts: ReviewAccountsMock({
    isReviewAccount: () => Effect.succeed(false),
  }),
  referrals: ReferralServiceMock({
    getAccountSummary: () =>
      Effect.succeed({
        code: ReferralCode.make("RFL12345"),
        inviteeCount: 0,
        eligibleInviteeCount: 0,
        discount: "0",
        savings: [],
      }),
    hasSettledReferral: () => Effect.succeed(true),
  }),
  signupIntents: Layer.mock(ReferralSignupIntentRepository, {
    find: () => Effect.succeed(undefined),
  }),
};

/** One request served outside Next.js, with its own capabilities. */
const serve = (request: {
  readonly name: string;
  readonly flags: string;
  readonly referralCode?: string;
}) =>
  loadAccountState.pipe(
    Effect.provide(
      accountStateCapabilitiesForRun(
        { referralCode: request.referralCode },
        services,
        runAccountReleaseLayers
      )
    ),
    withWorkspaceRequestContext(
      new Headers({
        "x-test-request": request.name,
        "x-test-flags": request.flags,
      })
    )
  );

test("decides each request's gates from its own context, once each, without Next.js", async () => {
  const [released, withheld] = await Effect.runPromise(
    Effect.all(
      [
        serve({
          name: "released",
          flags: "referrals,login_passkeys,account_avatars",
          referralCode: "rfl12345",
        }),
        serve({ name: "withheld", flags: "", referralCode: "RFL12345" }),
      ],
      { concurrency: "unbounded" }
    )
  );

  expect(released).toMatchObject({
    kind: "linked",
    email: testEmailAddress("released"),
    referralsEnabled: true,
    passkeys: { passkeys: [] },
    avatar: { kind: "available", avatar: null },
    // The client's code is settled, so the client forgets it.
    rememberedReferralCodeUsed: true,
  });
  expect(withheld).toMatchObject({
    kind: "linked",
    email: testEmailAddress("withheld"),
    referralsEnabled: false,
    avatar: { kind: "hidden" },
  });
  expect(withheld).not.toHaveProperty("passkeys");
  expect(withheld).not.toHaveProperty("rememberedReferralCodeUsed");
  expect(evaluations.toSorted()).toEqual([
    "released account_avatars",
    "released login_passkeys",
    "released referrals",
    "withheld account_avatars",
    "withheld login_passkeys",
    "withheld referrals",
  ]);
  expect(nextRequestApi).not.toHaveBeenCalled();
});
