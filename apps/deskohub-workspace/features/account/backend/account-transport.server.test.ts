import "@/shared/testing/workspace-test-env";

import { afterAll, expect, mock, test } from "bun:test";
import { CompanyLookupService as CompanyLookupCapability } from "@deskohub/workspace-backend/features/account/backend/company-lookup.service";
import {
  AccountAccessRefused,
  BackendUnavailable,
  CallerDeletionPending,
  CallerUnauthenticated,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { completeCustomerProfileSchema } from "@/features/account/contracts";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";

const { accountBackend } = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "selects $expected account transport for $setting",
  async ({ setting, expected }) => {
    const backend = await Effect.runPromise(
      accountBackend.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              VERCEL_ENV: "production",
              ...(setting && { WORKSPACE_ACCOUNT_TRANSPORT: setting }),
            })
          )
        )
      )
    );
    expect(backend.transport).toBe(expected);
  }
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type AccountClient = Pick<
  RpcClient,
  | "updateAccountProfile"
  | "completeAccountProfile"
  | "updateAccountLocalePreference"
  | "lookupAresBusiness"
  | "accountCustomerLink"
  | "deleteAccount"
>;

const invalidated = [workspaceCacheTags.reservations];
const updateProfile = mock<AccountClient["updateAccountProfile"]>(() =>
  Effect.succeed({ result: { status: "updated" }, invalidated })
);
const completeProfile = mock<AccountClient["completeAccountProfile"]>(() =>
  Effect.succeed({
    result: {
      completion: { status: "completed", referral: { status: "applied" } },
      forgetRememberedReferral: true,
    },
    invalidated,
  })
);
const saveLocale = mock<AccountClient["updateAccountLocalePreference"]>(() =>
  Effect.succeed({ result: { status: "saved" }, invalidated })
);
const lookupAres = mock<AccountClient["lookupAresBusiness"]>(() =>
  Effect.succeed({ status: "not-found" })
);
const customerLink = mock<AccountClient["accountCustomerLink"]>(() =>
  Effect.succeed({
    accountId: "synthetic-account",
    dotyposCustomerId: "synthetic-customer",
  })
);
const clearingCookie =
  "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";
const deleteAccount = mock<AccountClient["deleteAccount"]>(() =>
  Effect.succeed({
    result: {
      deletion: { status: "deleted" },
      setCookies: [clearingCookie],
      personAnonymisation: {
        reason: "deleted-account",
        accountId: "synthetic-account",
      },
    },
    invalidated,
  })
);

const anonymised: string[] = [];
const originalAnonymisation = AnalyticsPersonAnonymisation.Live;
AnalyticsPersonAnonymisation.Live = Layer.mock(AnalyticsPersonAnonymisation, {
  anonymiseDeletedAccount: (accountId) =>
    Effect.sync(() => void anonymised.push(accountId)),
});
afterAll(() => {
  AnalyticsPersonAnonymisation.Live = originalAnonymisation;
});
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: AccountClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      updateAccountProfile: updateProfile,
      completeAccountProfile: completeProfile,
      updateAccountLocalePreference: saveLocale,
      lookupAresBusiness: lookupAres,
      accountCustomerLink: customerLink,
      deleteAccount,
    })
);
const update = mock(() => undefined);
const rememberedCode = mock(() => Effect.succeed("SYNTHETIC-REF"));
const forgetCode = mock(() => undefined);
const localLookup = mock(() => Effect.succeed({ status: "invalid-ico" }));

mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: mock(() => undefined),
  updateTag: update,
}));
const rememberedModule = await import(
  "@/features/referrals/remembered-referral.service"
);
mock.module("@/features/referrals/remembered-referral.service", () => ({
  ...rememberedModule,
  RememberedReferral: Object.assign(
    class extends rememberedModule.RememberedReferral {},
    {
      Cookies: Layer.empty,
      browserCookie: {
        read: Effect.suspend(rememberedCode),
        write: () => Effect.void,
        clear: Effect.sync(forgetCode),
      },
    }
  ),
}));
mock.module("./company-lookup.service", () => ({
  CompanyLookupService: Object.assign(
    class extends CompanyLookupCapability {},
    {
      Live: Layer.succeed(CompanyLookupCapability, { lookup: localLookup }),
    }
  ),
}));

const {
  completeProfileWithTransport,
  customerLinkWithTransport,
  deleteAccountWithTransport,
  lookupAresBusinessWithTransport,
  saveLocalePreferenceWithTransport,
  updateProfileWithTransport,
} = await import("./account-transport.server");

const configFor = (transport: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      WORKSPACE_ACCOUNT_TRANSPORT: transport,
    })
  );
const withRequest = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  transport = "rpc"
) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(
      Layer.merge(configFor(transport), ReferralReleaseGate.fromDecision(true))
    )
  );

const completion = completeCustomerProfileSchema("cs-CZ").make({
  firstName: "Fixture",
  phone: "",
  referralCode: "SYNTHETIC-REF",
});

test("updates the profile remotely with the entered phone region", async () => {
  update.mockClear();
  const result = await Effect.runPromise(
    withRequest(
      updateProfileWithTransport({ firstName: "Fixture", phone: "" }, "cs-CZ")
    )
  );
  expect(result).toEqual({ status: "updated" });
  expect(updateProfile).toHaveBeenCalledWith({
    released: true,
    phoneRegion: "CZ",
    profile: { firstName: "Fixture", phone: "" },
  });
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
});

test("sends the remembered referral code and forgets it when told", async () => {
  forgetCode.mockClear();
  update.mockClear();
  const result = await Effect.runPromise(
    withRequest(completeProfileWithTransport(completion, "cs-CZ"))
  );
  expect(result).toEqual({
    status: "completed",
    referral: { status: "applied" },
  });
  expect(completeProfile.mock.calls[0]?.[0]).toMatchObject({
    rememberedReferralCode: "SYNTHETIC-REF",
    profile: { referralCode: "SYNTHETIC-REF" },
  });
  expect(forgetCode).toHaveBeenCalledTimes(1);
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
});

test("keeps the remembered referral code when the backend keeps it", async () => {
  forgetCode.mockClear();
  completeProfile.mockImplementationOnce(() =>
    Effect.succeed({
      result: {
        completion: { status: "referral-code-unavailable" },
        forgetRememberedReferral: false,
      },
      invalidated: [],
    })
  );
  const result = await Effect.runPromise(
    withRequest(completeProfileWithTransport(completion, "cs-CZ"))
  );
  expect(result).toEqual({ status: "referral-code-unavailable" });
  expect(forgetCode).not.toHaveBeenCalled();
});

test.each([
  {
    error: new AccountAccessRefused({
      reason: "link-required",
      linkReason: "deletion-requested",
    }),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
  {
    error: new CallerDeletionPending(),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
  {
    error: new CallerUnauthenticated(),
    expected: { reason: "unauthenticated" },
  },
  {
    error: new BackendUnavailable({ reason: "protocol" }),
    expected: { reason: "unavailable" },
  },
])(
  "reads a remote $error._tag as the local refusal",
  async ({ error, expected }) => {
    saveLocale.mockImplementationOnce(() => Effect.fail(error));
    const failure = await Effect.runPromise(
      Effect.flip(
        withRequest(saveLocalePreferenceWithTransport("de-DE", "cs-CZ"))
      )
    );
    expect(failure).toBeInstanceOf(CustomerAccountAccessError);
    expect(failure).toMatchObject(expected);
  }
);

test("carries the cause code of a remote unavailable refusal", async () => {
  lookupAres.mockImplementationOnce(() =>
    Effect.fail(
      new AccountAccessRefused({
        reason: "unavailable",
        code: "dotypos.customer-lookup",
      })
    )
  );
  const failure = await Effect.runPromise(
    Effect.flip(
      withRequest(lookupAresBusinessWithTransport("27074358", "cs-CZ"))
    )
  );
  expect(failure.cause?.code).toBe("dotypos.customer-lookup");
});

test("saves the locale preference remotely", async () => {
  update.mockClear();
  await Effect.runPromise(
    withRequest(saveLocalePreferenceWithTransport("de-DE", "cs-CZ"))
  );
  expect(saveLocale).toHaveBeenLastCalledWith({ locale: "de-DE" });
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
});

test("decodes the remote customer link", async () => {
  const link = await Effect.runPromise(
    withRequest(customerLinkWithTransport("cs-CZ"))
  );
  expect(link).toEqual({
    accountId: "synthetic-account",
    dotyposCustomerId: "synthetic-customer",
  });
});

test("looks up ARES locally without the backend by default", async () => {
  remote.mockClear();
  const outcome = await Effect.runPromise(
    withRequest(lookupAresBusinessWithTransport(" 27074358 ", "cs-CZ"), "local")
  );
  expect(outcome).toEqual({ status: "invalid-ico" });
  expect(localLookup).toHaveBeenCalledWith(" 27074358 ");
  expect(remote).not.toHaveBeenCalled();
});

test("refuses an unclassified preview transport before calling the backend", async () => {
  remote.mockClear();
  const failure = await Effect.runPromise(
    Effect.flip(
      lookupAresBusinessWithTransport("27074358", "cs-CZ").pipe(
        Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              VERCEL_ENV: "preview",
              WORKSPACE_DEPLOYMENT_STAGE: "production",
              WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
            })
          )
        )
      )
    )
  );
  expect(failure).toMatchObject({ reason: "unavailable" });
  expect(remote).not.toHaveBeenCalled();
});

test("returns the backend's cookie-clearing headers with a remote deletion", async () => {
  update.mockClear();
  anonymised.length = 0;
  const outcome = await Effect.runPromise(
    withRequest(deleteAccountWithTransport("cs-CZ"))
  );
  expect(outcome).toEqual({
    status: "deleted",
    accountId: "synthetic-account",
    setCookies: [clearingCookie],
  });
  expect(anonymised).toEqual(["synthetic-account"]);
  expect(deleteAccount).toHaveBeenCalledTimes(1);
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
});

test.each(["reauthentication-required", "refused", "failed"] as const)(
  "answers a remote %s deletion without cookies",
  async (status) => {
    deleteAccount.mockImplementationOnce(() =>
      Effect.succeed({
        result: {
          deletion: { status },
          setCookies: [],
          personAnonymisation: null,
        },
        invalidated: [],
      })
    );
    anonymised.length = 0;
    expect(
      await Effect.runPromise(withRequest(deleteAccountWithTransport("cs-CZ")))
    ).toEqual({ status });
    expect(anonymised).toEqual([]);
  }
);

test.each([
  { error: new CallerUnauthenticated(), status: "reauthentication-required" },
  {
    error: new AccountAccessRefused({ reason: "unverified-email" }),
    status: "reauthentication-required",
  },
  { error: new BackendUnavailable({ reason: "protocol" }), status: "failed" },
  {
    error: new AccountAccessRefused({ reason: "unavailable" }),
    status: "failed",
  },
])(
  "answers a remote $error._tag as a $status deletion",
  async ({ error, status }) => {
    deleteAccount.mockImplementationOnce(() => Effect.fail(error));
    expect(
      await Effect.runPromise(withRequest(deleteAccountWithTransport("cs-CZ")))
    ).toEqual({ status });
  }
);
