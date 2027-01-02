import { syntheticSealedStateKeyRing } from "@/shared/testing/sealed-state-keys.test-utils";
import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  AccountEntryPackHoldings,
  AccountUnlimitedPassHolding,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import {
  AccountAccessRefused,
  CallerDeletionPending,
  CallerForbidden,
  CallerUnauthenticated,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { orderIdSchema } from "@/features/order";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { plainDateStringSchema } from "@/shared/utils/temporal";

const { passesBackend } = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "selects $expected passes transport for $setting",
  async ({ setting, expected }) => {
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_PASSES_TRANSPORT: setting }),
    });
    const backend = await Effect.runPromise(
      passesBackend.pipe(Effect.provide(ConfigProvider.layer(config)))
    );
    expect(backend.transport).toBe(expected);
  }
);

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const accountId: CustomerAccountId =
  customerAccountIdSchema.make("synthetic-account");
const day = (value: string) => plainDateStringSchema.make(value);

const entryPacks: AccountEntryPackHoldings = {
  held: [
    {
      orderId,
      tier: "open-space",
      entryCount: 10,
      entriesLeft: 4,
      boughtAt: "2026-06-01T08:00:00Z",
      validUntil: day("2026-12-01"),
      status: "active",
      bookable: true,
      canViewOrderStatus: true,
      gift: { buyerName: "Fixture Buyer" },
    },
  ],
  boughtForOthers: [
    {
      orderId,
      invitation: "sent",
      claimed: false,
      canResend: true,
      product: { kind: "entry-pack", tier: "open-space", size: 5 },
    },
  ],
};
const unlimitedPass: AccountUnlimitedPassHolding = {
  autoRenewal: {
    status: "pending",
    nextRenewalOn: day("2026-07-01"),
    amount: { value: 599000, currency: "CZK", exponent: 2 },
    canChangeCard: true,
    latestCardOrderId: "dhswap-test-order",
  },
  orderId,
  tier: "reserved-desk",
  boughtForYou: false,
  firstDay: day("2026-06-01"),
  lastDay: day("2026-06-30"),
  seating: { kind: "assigned", name: "Desk 4" },
  canViewOrderStatus: true,
  renewable: false,
  status: "active",
  day: 3,
  totalDays: 30,
  daysLeft: 28,
};
const startDates = {
  status: "ready" as const,
  today: day("2026-06-10"),
  lastStartDate: day("2026-08-10"),
  starts: {
    "open-space": [day("2026-06-10")],
    "reserved-desk": [],
    "reserved-desk-workstation": {
      "2x27-qhd": [day("2026-06-11")],
      "2x32-qhd": [],
      "2x27-4k": [],
      "2x32-4k": [],
    },
  },
};

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type PassesClient = Pick<
  RpcClient,
  | "accountEntryPacks"
  | "accountUnlimitedPasses"
  | "unlimitedPassStartDates"
  | "resolveEntryPackGiftInvitation"
  | "resendEntryPackInvitation"
  | "cancelUnlimitedAutoRenewal"
>;
const invalidated = [workspaceCacheTag(workspaceCacheTags.reservations)];
const entryPackRead = mock<PassesClient["accountEntryPacks"]>(() =>
  Effect.succeed({ result: entryPacks, invalidated })
);
const unlimitedRead = mock<PassesClient["accountUnlimitedPasses"]>(() =>
  Effect.succeed({ result: [unlimitedPass], invalidated: [] })
);
const startDatesRead = mock<PassesClient["unlimitedPassStartDates"]>(() =>
  Effect.succeed(startDates)
);
const giftEmail = testEmailAddress("passes-gift-transport");
const giftRead = mock<PassesClient["resolveEntryPackGiftInvitation"]>(() =>
  Effect.succeed({
    orderId,
    email: giftEmail,
    holderAccountId: accountId,
  })
);
const resendCall = mock<PassesClient["resendEntryPackInvitation"]>(() =>
  Effect.succeed("queued" as const)
);
const cancelCall = mock<PassesClient["cancelUnlimitedAutoRenewal"]>(() =>
  Effect.succeed("cancelled" as const)
);
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: PassesClient) => Effect.Effect<unknown, unknown>,
    _policy?: Parameters<typeof rpcModule.withWorkspaceRpcClient>[3]
  ) =>
    run({
      accountEntryPacks: entryPackRead,
      accountUnlimitedPasses: unlimitedRead,
      unlimitedPassStartDates: startDatesRead,
      resolveEntryPackGiftInvitation: giftRead,
      resendEntryPackInvitation: resendCall,
      cancelUnlimitedAutoRenewal: cancelCall,
    })
);
const revalidate = mock((_tag: string, _profile: string) => undefined);
const afterResponse: Array<() => Promise<void>> = [];
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: revalidate,
  updateTag: mock(() => undefined),
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
}));

const localStartDates = mock(
  (_input: {
    readonly startsOn?: string;
    readonly buyerAccountId?: CustomerAccountId;
    readonly predecessorOrderIds?: Iterable<string>;
  }) => Effect.succeed(startDates)
);
mock.module("./unlimited-pass-start-dates", () => ({
  readUnlimitedPassStartDates: localStartDates,
}));

const entryPackGiftModule = await import("./entry-pack-gift");
const localGift = mock((_secret: string) =>
  Effect.succeed({ orderId, email: giftEmail, holderAccountId: accountId })
);
mock.module("./entry-pack-gift", () => ({
  ...entryPackGiftModule,
  resolveEntryPackGiftInvitation: localGift,
}));

const entryPackGiftResendModule = await import("./entry-pack-gift-resend");
const localResend = mock<
  typeof entryPackGiftResendModule.requestEntryPackGiftResend
>(() => Effect.succeed("queued" as const));
mock.module("./entry-pack-gift-resend", () => ({
  ...entryPackGiftResendModule,
  requestEntryPackGiftResend: localResend,
}));

const renewalManagement = await import(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management"
);
const localCancel = mock((_orderId: string) =>
  Effect.succeed("cancelled" as const)
);
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management",
  () => ({
    ...renewalManagement,
    cancelSessionUnlimitedAutoRenewal: localCancel,
  })
);

const buildLocalCheckout = mock(() => signedInAccount);
mock.module("./pass-checkout-transport.server", () => ({
  unlimitedPurchaseLayer: Layer.suspend(buildLocalCheckout),
}));

const {
  entryPackGiftInvitationWithTransport,
  entryPackInvitationResendWithTransport,
  unlimitedAutoRenewalCancellationWithTransport,
  accountEntryPackHoldingsWithTransport,
  accountUnlimitedPassHoldingsWithTransport,
  unlimitedPassStartDatesWithTransport,
} = await import("./passes-transport.server");

const transportConfig = (transport: "local" | "rpc") =>
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      WORKSPACE_PASSES_TRANSPORT: transport,
    })
  );

const requireActive = mock<
  () => Effect.Effect<typeof testCustomerSession, CustomerAccountAccessError>
>(() => Effect.succeed({ ...testCustomerSession, accountId }));
const signedInAccount = Layer.succeed(CurrentCustomerAccount, {
  peek: Effect.die("not read"),
  resolve: Effect.die("not read"),
  requireActive: Effect.suspend(requireActive),
});

const withRequest = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  transport: "local" | "rpc" = "rpc"
) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(Layer.merge(transportConfig(transport), signedInAccount))
  );

test("reads entry packs over RPC and expires its tags after the response", async () => {
  afterResponse.length = 0;
  revalidate.mockClear();
  const holdings = await Effect.runPromise(
    withRequest(accountEntryPackHoldingsWithTransport("en-US"))
  );
  expect(holdings).toEqual(entryPacks);
  expect(revalidate).not.toHaveBeenCalled();
  for (const callback of afterResponse) await callback();
  expect(revalidate).toHaveBeenCalledWith(
    workspaceCacheTags.reservations,
    "max"
  );
});

test.each([
  {
    error: new CallerForbidden(),
    expected: { held: [], boughtForOthers: [] },
  },
  { error: new CallerUnauthenticated(), expected: "unavailable" },
])(
  "answers an entry pack read refused with $error._tag",
  async ({ error, expected }) => {
    entryPackRead.mockImplementationOnce(() => Effect.fail(error));
    const holdings = await Effect.runPromise(
      withRequest(accountEntryPackHoldingsWithTransport("en-US"))
    );
    expect(holdings).toEqual(expected);
  }
);

test("reads unlimited passes over RPC and shows none for a refused session", async () => {
  afterResponse.length = 0;
  revalidate.mockClear();
  unlimitedRead.mockImplementationOnce(() =>
    Effect.succeed({ result: [unlimitedPass], invalidated })
  );
  expect(
    await Effect.runPromise(
      withRequest(accountUnlimitedPassHoldingsWithTransport("en-US"))
    )
  ).toEqual([unlimitedPass]);
  expect(revalidate).not.toHaveBeenCalled();
  for (const callback of afterResponse) await callback();
  expect(revalidate.mock.calls).toEqual(invalidated.map((tag) => [tag, "max"]));

  unlimitedRead.mockImplementationOnce(() =>
    Effect.fail(new CallerUnauthenticated())
  );
  expect(
    await Effect.runPromise(
      withRequest(accountUnlimitedPassHoldingsWithTransport("en-US"))
    )
  ).toEqual([]);
});

test("sends the start date request over RPC without reading the session", async () => {
  requireActive.mockClear();
  localStartDates.mockClear();
  buildLocalCheckout.mockClear();
  const dates = await Effect.runPromise(
    withRequest(
      unlimitedPassStartDatesWithTransport({
        locale: "en-US",
        startsOn: day("2026-06-10"),
        predecessorOrderIds: new Set([orderId]),
      })
    )
  );
  expect(dates).toEqual(startDates);
  expect(startDatesRead).toHaveBeenLastCalledWith({
    startsOn: "2026-06-10",
    predecessorOrderIds: [orderId],
  });
  expect(requireActive).not.toHaveBeenCalled();
  expect(localStartDates).not.toHaveBeenCalled();
  expect(buildLocalCheckout).not.toHaveBeenCalled();
});

test("reads start dates locally for the signed-in buyer of predecessors", async () => {
  remote.mockClear();
  buildLocalCheckout.mockClear();
  localStartDates.mockClear();
  await Effect.runPromise(
    withRequest(
      unlimitedPassStartDatesWithTransport({
        locale: "en-US",
        predecessorOrderIds: new Set([orderId]),
      }),
      "local"
    )
  );
  expect(buildLocalCheckout).toHaveBeenCalledTimes(1);
  expect(localStartDates).toHaveBeenCalledWith({
    buyerAccountId: accountId,
  });
  expect(remote).not.toHaveBeenCalled();
});

test("reads start dates locally for a signed-in buyer in a new tab", async () => {
  requireActive.mockClear();
  localStartDates.mockClear();
  await Effect.runPromise(
    withRequest(
      unlimitedPassStartDatesWithTransport({
        locale: "en-US",
        predecessorOrderIds: new Set<typeof orderId>(),
      }),
      "local"
    )
  );
  expect(localStartDates).toHaveBeenCalledWith({ buyerAccountId: accountId });
});

test("reads anonymous start dates locally when signed out", async () => {
  localStartDates.mockClear();
  requireActive.mockImplementationOnce(() =>
    Effect.fail(new CustomerAccountAccessError({ reason: "unauthenticated" }))
  );
  await Effect.runPromise(
    withRequest(
      unlimitedPassStartDatesWithTransport({
        locale: "en-US",
        predecessorOrderIds: new Set<typeof orderId>(),
      }),
      "local"
    )
  );
  expect(localStartDates).toHaveBeenCalledWith({});
});

test("resolves a gift invitation over RPC as a public caller", async () => {
  remote.mockClear();
  giftRead.mockClear();
  localGift.mockClear();
  const invitation = await Effect.runPromise(
    withRequest(
      entryPackGiftInvitationWithTransport({
        locale: "cs-CZ",
        secret: "gift-secret",
      })
    )
  );

  expect(invitation).toEqual({
    orderId,
    email: giftEmail,
    holderAccountId: accountId,
  });
  expect(giftRead).toHaveBeenCalledWith({ secret: "gift-secret" });
  const [caller] = remote.mock.calls[0] ?? [];
  expect(caller?.locale).toBe("cs-CZ");
  expect(caller?.cookie).toBeUndefined();
  expect(localGift).not.toHaveBeenCalled();
});

test("an unusable gift link resolves to nothing over RPC", async () => {
  giftRead.mockImplementationOnce(() => Effect.succeed(null));
  const invitation = await Effect.runPromise(
    withRequest(
      entryPackGiftInvitationWithTransport({
        locale: "en-US",
        secret: "stale-secret",
      })
    )
  );

  expect(invitation).toBeUndefined();
});

test("resolves a gift invitation locally without RPC", async () => {
  remote.mockClear();
  localGift.mockClear();
  const invitation = await Effect.runPromise(
    withRequest(
      entryPackGiftInvitationWithTransport({
        locale: "en-US",
        secret: "gift-secret",
      }).pipe(
        // The local database layer is built but never queried here.
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              VERCEL_ENV: "production",
              WORKSPACE_PASSES_TRANSPORT: "local",
              DATABASE_URL: "postgres://synthetic@127.0.0.1:1/synthetic",
              CHECKOUT_PAY_STATE_KEYS: syntheticSealedStateKeyRing(["test", 1]),
            })
          )
        )
      ),
      "local"
    )
  );

  expect(invitation).toEqual({
    orderId,
    email: giftEmail,
    holderAccountId: accountId,
  });
  expect(localGift).toHaveBeenCalledWith("gift-secret");
  expect(remote).not.toHaveBeenCalled();
});

let passesReleased = true;
const releaseGate = Layer.succeed(CoworkPassesReleaseGate, {
  isOpen: Effect.sync(() => passesReleased),
  decision: Effect.sync(() => passesReleased),
});

// The local layers are built but never queried: the operations are stubbed.
const localConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    VERCEL_ENV: "production",
    WORKSPACE_PASSES_TRANSPORT: "local",
    DATABASE_URL: "postgres://synthetic@127.0.0.1:1/synthetic",
    CHECKOUT_PAY_STATE_KEYS: syntheticSealedStateKeyRing(["test", 1]),
  })
);

const resetMutations = () => {
  passesReleased = true;
  remote.mockClear();
  resendCall.mockClear();
  cancelCall.mockClear();
  localResend.mockClear();
  localCancel.mockClear();
};

test("resends a gift invitation over RPC as the signed-in customer", async () => {
  resetMutations();
  const status = await Effect.runPromise(
    withRequest(
      entryPackInvitationResendWithTransport({ locale: "cs-CZ", orderId }).pipe(
        Effect.provide(releaseGate)
      )
    )
  );

  expect(status).toBe("queued");
  expect(resendCall).toHaveBeenCalledWith({ orderId });
  const [caller] = remote.mock.calls[0] ?? [];
  expect(caller?.locale).toBe("cs-CZ");
  expect(localResend).not.toHaveBeenCalled();
});

test("a closed release never asks the backend to resend", async () => {
  resetMutations();
  passesReleased = false;
  const status = await Effect.runPromise(
    withRequest(
      entryPackInvitationResendWithTransport({ locale: "en-US", orderId }).pipe(
        Effect.provide(releaseGate)
      )
    )
  );

  expect(status).toBe("unavailable");
  expect(remote).not.toHaveBeenCalled();
});

test("a refused remote resend fails as the local resend does", async () => {
  resetMutations();
  remote.mockImplementationOnce(() => Effect.fail(new CallerUnauthenticated()));
  const exit = await Effect.runPromiseExit(
    withRequest(
      entryPackInvitationResendWithTransport({ locale: "en-US", orderId }).pipe(
        Effect.provide(releaseGate)
      )
    )
  );

  expect(exit._tag).toBe("Failure");
});

test("resends a gift invitation locally without RPC", async () => {
  resetMutations();
  localResend.mockImplementationOnce(() =>
    Effect.succeed("unavailable" as const)
  );
  const status = await Effect.runPromise(
    withRequest(
      entryPackInvitationResendWithTransport({ locale: "en-US", orderId }).pipe(
        Effect.provide(Layer.merge(releaseGate, localConfig))
      ),
      "local"
    )
  );

  expect(status).toBe("unavailable");
  expect(localResend).toHaveBeenCalledWith(orderId);
  expect(remote).not.toHaveBeenCalled();
});

test("cancels an auto-renewal over RPC without reading the session locally", async () => {
  resetMutations();
  const status = await Effect.runPromise(
    withRequest(
      unlimitedAutoRenewalCancellationWithTransport({
        locale: "en-US",
        orderId,
      })
    )
  );

  expect(status).toBe("cancelled");
  expect(cancelCall).toHaveBeenCalledWith({ orderId });
  const [, , , policy] = remote.mock.calls[0] ?? [];
  expect(policy).toBe("protected-reservation");
  expect(localCancel).not.toHaveBeenCalled();
});

test.each([
  {
    refusal: new CallerUnauthenticated(),
    expected: { reason: "unauthenticated" },
  },
  {
    refusal: new CallerDeletionPending(),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
  {
    refusal: new CallerForbidden(),
    expected: { reason: "unavailable" },
  },
  {
    refusal: new AccountAccessRefused({
      reason: "link-required",
      linkReason: "deletion-requested",
    }),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
])(
  "a remote $refusal._tag cancellation reads as the local account refusal",
  async ({ refusal, expected }) => {
    resetMutations();
    if (refusal._tag === "AccountAccessRefused") {
      cancelCall.mockImplementationOnce(() => Effect.fail(refusal));
    } else {
      remote.mockImplementationOnce(() => Effect.fail(refusal));
    }
    const error = await Effect.runPromise(
      withRequest(
        unlimitedAutoRenewalCancellationWithTransport({
          locale: "en-US",
          orderId,
        }).pipe(Effect.flip)
      )
    );

    expect(error).toBeInstanceOf(CustomerAccountAccessError);
    expect(error).toEqual(expect.objectContaining(expected));
  }
);

test("cancels an auto-renewal locally without RPC", async () => {
  resetMutations();
  const status = await Effect.runPromise(
    withRequest(
      unlimitedAutoRenewalCancellationWithTransport({
        locale: "en-US",
        orderId,
      }).pipe(Effect.provide(localConfig)),
      "local"
    )
  );

  expect(status).toBe("cancelled");
  expect(localCancel).toHaveBeenCalledWith(orderId);
  expect(remote).not.toHaveBeenCalled();
});
