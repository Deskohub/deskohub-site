import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import {
  BackendUnavailable,
  CallerAuthenticationUnavailable,
  CallerDeletionPending,
  CallerEmailUnverified,
  CallerForbidden,
  CallerUnauthenticated,
  ReferralNoticeAccessRefused,
  ReferralsUnavailable,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { accountActionError } from "@/features/account/account-action-guards";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
  customerAccountUnavailable,
} from "@/features/account/customer-account";
import { m } from "@/features/i18n";
import { ReferralService } from "@/features/referrals/referral.service";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const { referralsBackend } = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "selects $expected referral transport for $setting",
  async ({ setting, expected }) => {
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_REFERRALS_TRANSPORT: setting }),
    });

    const backend = await Effect.runPromise(
      referralsBackend.pipe(Effect.provide(ConfigProvider.layer(config)))
    );
    expect(backend.transport).toBe(expected);
  }
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type ReferralsClient = Pick<
  RpcClient,
  "referralAccountSummary" | "acknowledgeSignupReferralNotice"
>;

const invalidated = [
  workspaceCacheTags.reservations,
  workspaceCacheTags.calendar,
];
const notice = mock<ReferralsClient["acknowledgeSignupReferralNotice"]>(() =>
  Effect.succeed({ result: { status: "acknowledged" }, invalidated })
);
const summary = mock<ReferralsClient["referralAccountSummary"]>(() =>
  Effect.succeed({
    result: {
      code: ReferralCode.make("SYNTHETIC-REF"),
      inviteeCount: 0,
      eligibleInviteeCount: 0,
      discount: "0",
      savings: [],
    },
    invalidated,
  })
);
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: ReferralsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      acknowledgeSignupReferralNotice: notice,
      referralAccountSummary: summary,
    })
);
const revalidate = mock(() => undefined);
const update = mock(() => undefined);
const afterResponse: Array<() => Promise<void>> = [];
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: revalidate,
  updateTag: update,
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
}));

const {
  acknowledgeReferralNoticeWithTransport,
  referralOverviewWithTransport,
} = await import("./referrals-transport.server");

const rpcConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    VERCEL_ENV: "production",
    WORKSPACE_REFERRALS_TRANSPORT: "rpc",
  })
);
const withRpcRequest = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  released = true,
  config = rpcConfig
) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(
      Layer.merge(config, ReferralReleaseGate.fromDecision(released))
    )
  );

test.each([
  {
    error: new CallerUnauthenticated(),
    message: m.accountSessionExpired({}, { locale: "en-US" }),
  },
  {
    error: new CallerDeletionPending(),
    message: m.accountDeletionPendingError({}, { locale: "en-US" }),
  },
  {
    error: new CallerEmailUnverified(),
    message: m.accountUnavailableDescription({}, { locale: "en-US" }),
  },
  {
    error: new ReferralNoticeAccessRefused({ reason: "profile-error" }),
    message: m.accountUnavailableDescription({}, { locale: "en-US" }),
  },
  {
    error: new BackendUnavailable({ reason: "protocol" }),
    message: m.accountUnavailableDescription({}, { locale: "en-US" }),
  },
])(
  "preserves the notice message for $error._tag",
  async ({ error, message }) => {
    notice.mockImplementationOnce(() => Effect.fail(error));
    const refusal = await Effect.runPromise(
      withRpcRequest(acknowledgeReferralNoticeWithTransport("en-US")).pipe(
        Effect.flip,
        Effect.map(accountActionError("en-US"))
      )
    );
    expect(refusal.message).toBe(message);
  }
);

const sessionExpired = new CustomerAccountAccessError({
  reason: "unauthenticated",
});
const deletionRequested = new CustomerAccountAccessError({
  reason: "link-required",
  linkReason: "deletion-requested",
});
const noticeUnavailable = customerAccountUnavailable(
  "referral.signup-acknowledge"
);

test.each([
  { error: new CallerUnauthenticated(), expected: sessionExpired },
  { error: new CallerDeletionPending(), expected: deletionRequested },
  {
    error: new CallerEmailUnverified(),
    expected: new CustomerAccountAccessError({ reason: "unverified-email" }),
  },
  {
    error: new CallerForbidden(),
    expected: customerAccountUnavailable("account.review"),
  },
  {
    error: new CallerAuthenticationUnavailable(),
    expected: customerAccountUnavailable("authentication.session"),
  },
  {
    error: new ReferralNoticeAccessRefused({ reason: "unauthenticated" }),
    expected: sessionExpired,
  },
  {
    error: new ReferralNoticeAccessRefused({ reason: "deletion-pending" }),
    expected: deletionRequested,
  },
  {
    error: new ReferralNoticeAccessRefused({ reason: "profile-error" }),
    expected: noticeUnavailable,
  },
  { error: new ReferralsUnavailable(), expected: noticeUnavailable },
  {
    error: new BackendUnavailable({ reason: "protocol" }),
    expected: noticeUnavailable,
  },
])(
  "reads $error._tag as the account's refusal",
  async ({ error, expected }) => {
    notice.mockImplementationOnce(() => Effect.fail(error));
    const refusal = await Effect.runPromise(
      Effect.flip(
        withRpcRequest(acknowledgeReferralNoticeWithTransport("en-US"))
      )
    );
    if (!(refusal instanceof CustomerAccountAccessError)) throw refusal;
    const { reason, linkReason, cause } = refusal;
    expect({ reason, linkReason, cause }).toEqual({
      reason: expected.reason,
      linkReason: expected.linkReason,
      cause: expected.cause,
    });
  }
);

test("refuses a withheld notice before calling the backend", async () => {
  remote.mockClear();
  const failure = await Effect.runPromise(
    Effect.flip(
      withRpcRequest(acknowledgeReferralNoticeWithTransport("en-US"), false)
    )
  );
  expect(failure._tag).toBe("AccountFeatureWithheldError");
  expect(remote).not.toHaveBeenCalled();
});

test.each([
  {
    released: false,
    message: m.accountUnavailableDescription({}, { locale: "en-US" }),
  },
  {
    released: true,
    message: m.accountUnavailableDescription({}, { locale: "en-US" }),
  },
])(
  "reports the notice error with no preview binding when released is $released",
  async ({ released, message }) => {
    remote.mockClear();
    const previewConfig = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        VERCEL_ENV: "preview",
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_REFERRALS_TRANSPORT: "rpc",
      })
    );
    const refusal = await Effect.runPromise(
      withRpcRequest(
        acknowledgeReferralNoticeWithTransport("en-US"),
        released,
        previewConfig
      ).pipe(Effect.flip, Effect.map(accountActionError("en-US")))
    );
    expect(refusal.message).toBe(message);
    expect(remote).not.toHaveBeenCalled();
  }
);

test("updates all action tags before returning the acknowledgment", async () => {
  update.mockClear();
  const result = await Effect.runPromise(
    withRpcRequest(acknowledgeReferralNoticeWithTransport("en-US"))
  );
  expect(result.status).toBe("acknowledged");
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
});

test("revalidates every page tag after rendering", async () => {
  const localOverview = mock(() =>
    Effect.die("RPC mode called the local loader")
  );
  const account = {
    accountId: customerAccountIdSchema.make("synthetic-referrals"),
    dotyposCustomerId: DotyposCustomerIdSchema.make("synthetic-customer"),
  };
  const result = await Effect.runPromise(
    withRpcRequest(referralOverviewWithTransport(account)).pipe(
      Effect.provide(
        Layer.mock(ReferralService, { getAccountSummary: localOverview })
      )
    )
  );
  expect(result.summary.code).toBe("SYNTHETIC-REF");
  expect(summary).toHaveBeenCalledWith({ released: true, ...account });
  expect(localOverview).not.toHaveBeenCalled();
  expect(revalidate).not.toHaveBeenCalled();
  const callback = afterResponse.pop();
  if (!callback) throw new Error("Expected cache revalidation after rendering");
  await callback();
  expect(revalidate.mock.calls).toEqual(invalidated.map((tag) => [tag, "max"]));
});
