import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  CallerDeletionPending,
  CallerEmailUnverified,
  CallerForbidden,
  CallerUnauthenticated,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { orderIdSchema } from "@/features/order";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const analytics = await import("@/features/checkout/backend/analytics");
const captureAnalytics = mock(() => Effect.die("Analytics unavailable"));
mock.module("@/features/checkout/backend/analytics", () => ({
  CheckoutAnalytics: class extends analytics.CheckoutAnalytics {
    static override Live = Layer.mock(analytics.CheckoutAnalytics)({
      paymentCompleted: captureAnalytics,
    });
  },
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type CheckoutClient = Pick<
  RpcClient,
  | "beginEntryPackCheckout"
  | "beginUnlimitedCheckout"
  | "repricePassCheckout"
  | "payPassCheckout"
  | "refreshPassPurchaseStatus"
>;

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const paidOrderId = orderIdSchema.make("1f0c5d0e-3f0b-4c39-9a51-0b8a8a4b7e10");
const noEffects = { analytics: [], fulfillments: [] };

const beginEntryPack = mock<CheckoutClient["beginEntryPackCheckout"]>(() =>
  Effect.die("not stubbed")
);
const beginUnlimited = mock<CheckoutClient["beginUnlimitedCheckout"]>(() =>
  Effect.die("not stubbed")
);
const reprice = mock<CheckoutClient["repricePassCheckout"]>(() =>
  Effect.die("not stubbed")
);
const pay = mock<CheckoutClient["payPassCheckout"]>(() =>
  Effect.die("not stubbed")
);
const refresh = mock<CheckoutClient["refreshPassPurchaseStatus"]>(() =>
  Effect.die("not stubbed")
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: CheckoutClient) => Effect.Effect<unknown, unknown>
  ) =>
    Effect.suspend(() =>
      run({
        beginEntryPackCheckout: beginEntryPack,
        beginUnlimitedCheckout: beginUnlimited,
        repricePassCheckout: reprice,
        payPassCheckout: pay,
        refreshPassPurchaseStatus: refresh,
      })
    ),
}));
const nextCache = await import("next/cache");
const revalidateTag = mock((_tag: string, _profile: string) => undefined);
const updateTag = mock((_tag: string) => undefined);
mock.module("next/cache", () => ({ ...nextCache, revalidateTag, updateTag }));
const afterResponse: Array<() => Promise<void>> = [];
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
}));

const paymentDocumentsModule = await import(
  "@/features/legal/published-payment-documents.server"
);
mock.module("@/features/legal/published-payment-documents.server", () => ({
  ...paymentDocumentsModule,
  listPublishedPaymentDocuments: () => [],
}));
const referralModule = await import(
  "@/features/referrals/remembered-referral.service"
);
mock.module("@/features/referrals/remembered-referral.service", () => ({
  ...referralModule,
  RememberedReferral: class extends referralModule.RememberedReferral {
    static override browserCode = Effect.succeed(undefined);
  },
}));

const handlersModule = await import(
  "@/features/checkout/backend/payment/order-payment-handlers.service"
);
const deliverPaidPasses = handlersModule.fulfillPassPurchases;
const fulfill = mock<typeof deliverPaidPasses>((orderIds) => {
  if (orderIds.length === 0) return deliverPaidPasses(orderIds);
  return Effect.gen(function* () {
    // A settled pass needs delivery, without another queue publisher.
    expect(Option.isNone(yield* Effect.serviceOption(QueuePublisher))).toBe(
      true
    );
  });
});
mock.module(
  "@/features/checkout/backend/payment/order-payment-handlers.service",
  () => ({ ...handlersModule, fulfillPassPurchases: fulfill })
);

const {
  beginEntryPackCheckoutWithTransport,
  beginUnlimitedCheckoutWithTransport,
  loadPassPurchaseStatusRemotely,
  payPassCheckoutWithTransport,
  repricePassCheckoutWithTransport,
} = await import("./pass-checkout-transport.server");

const rpcTransport = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    VERCEL_ENV: "production",
    WORKSPACE_PASSES_TRANSPORT: "rpc",
  })
);
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
      Effect.provide(rpcTransport)
    )
  );

const steps = {
  beginEntryPack: () =>
    beginEntryPackCheckoutWithTransport({
      orderId,
      locale: "en-US",
      product: { kind: "entry-pack", tier: "open-space", size: 5 },
      buyerEmail: testEmailAddress("pass-buyer"),
    }),
  beginUnlimited: () =>
    beginUnlimitedCheckoutWithTransport({
      orderId,
      locale: "en-US",
      selection: {
        tier: "reserved-desk",
        startDate: plainDateStringSchema.make("2026-06-10"),
      },
      buyerEmail: testEmailAddress("pass-buyer"),
    }),
  reprice: () =>
    repricePassCheckoutWithTransport({
      orderId,
      locale: "en-US",
      productKind: "entry-pack",
      displayedPriceFingerprint: "a".repeat(64),
    }),
  pay: () =>
    payPassCheckoutWithTransport({
      orderId,
      locale: "en-US",
      productKind: "entry-pack",
      accepted: true,
      acceptedDocuments: [],
    }),
};
const checkoutSteps: readonly (() => Effect.Effect<unknown, unknown>)[] =
  Object.values(steps);

const refuseEveryStep = (
  error:
    | CallerUnauthenticated
    | CallerDeletionPending
    | CallerEmailUnverified
    | CallerForbidden
) => {
  beginEntryPack.mockImplementationOnce(() => Effect.fail(error));
  beginUnlimited.mockImplementationOnce(() => Effect.fail(error));
  reprice.mockImplementationOnce(() => Effect.fail(error));
  pay.mockImplementationOnce(() => Effect.fail(error));
};

beforeEach(() => {
  afterResponse.length = 0;
  for (const spy of [
    captureAnalytics,
    fulfill,
    refresh,
    revalidateTag,
    updateTag,
  ]) {
    spy.mockClear();
  }
  refresh.mockReset();
});

test.each([
  new CallerUnauthenticated(),
  new CallerDeletionPending(),
  new CallerEmailUnverified(),
])("answers every step refused with $_tag as signed out", async (error) => {
  refuseEveryStep(error);
  for (const step of checkoutSteps) {
    expect(await run(step())).toEqual({ status: "signed_out" });
  }
  expect(updateTag).not.toHaveBeenCalled();
});

// On this deployment a review account has no Dotypos customer, so Continue
// asks for a buyer profile, and it owns no order to reprice or pay.
test("answers a review account as this deployment's purchase does", async () => {
  refuseEveryStep(new CallerForbidden());
  expect(await run(steps.beginEntryPack())).toEqual({
    status: "purchase_error",
    reason: "buyer-profile-required",
  });
  expect(await run(steps.beginUnlimited())).toEqual({
    status: "purchase_error",
    reason: "buyer-profile-required",
  });
  expect(await run(steps.reprice())).toEqual({
    status: "purchase_error",
    reason: "unavailable",
  });
  expect(await run(steps.pay())).toEqual({
    status: "purchase_error",
    reason: "unavailable",
  });
});

test("shows a pass paid by the API without configuring local delivery", async () => {
  const checkout = { status: "paid", statusUrl: "/passes/status" } as const;
  pay.mockImplementationOnce(() =>
    Effect.succeed({ result: { checkout, ...noEffects }, invalidated: [] })
  );
  expect(await run(steps.pay())).toEqual(checkout);
});

test("delivers paid passes when analytics capture fails", async () => {
  pay.mockImplementationOnce(() =>
    Effect.succeed({
      result: {
        checkout: { status: "paid", statusUrl: "/passes/status" },
        analytics: [
          {
            kind: "completed",
            attempt: {
              id: "019edbd2-82f7-7cc0-8536-f2b3874d62d5",
              workspaceReservationId: null,
              provider: "mock",
              amount: { value: 3900, exponent: 2, currency: "CZK" },
            },
            timestamp: "2026-04-04T06:00:00Z",
          },
        ],
        fulfillments: [paidOrderId],
      },
      invalidated: [],
    })
  );
  expect(await run(steps.pay())).toEqual({
    status: "paid",
    statusUrl: "/passes/status",
  });
  expect(captureAnalytics).toHaveBeenCalledTimes(1);
  expect(fulfill).toHaveBeenCalledWith([paidOrderId]);
});

/** Runs what the page left for after its response. */
const respond = async () => {
  for (const callback of afterResponse) await callback();
};
const settledRefresh = {
  result: {
    status: { status: "not_found" as const },
    ...noEffects,
    fulfillments: [orderId],
  },
  invalidated: [workspaceCacheTag(workspaceCacheTags.reservations)],
};

test("re-reads the status after delivering a settled payment", async () => {
  refresh
    .mockImplementationOnce(() => Effect.succeed(settledRefresh))
    .mockImplementationOnce(() =>
      Effect.succeed({
        result: { status: { status: "sign_in" }, ...noEffects },
        invalidated: [workspaceCacheTag(workspaceCacheTags.reservationRecords)],
      })
    );
  const status = await run(
    loadPassPurchaseStatusRemotely(orderId, "site", "en-US", undefined)
  );
  expect(status).toEqual({ status: "sign_in" });
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(fulfill).toHaveBeenNthCalledWith(1, [orderId]);
  expect(revalidateTag).not.toHaveBeenCalled();
  await respond();
  expect(revalidateTag.mock.calls).toEqual([
    [workspaceCacheTags.reservations, "max"],
    [workspaceCacheTags.reservationRecords, "max"],
  ]);
});

test.each([
  {
    failure: "the second read fails",
    fail: () =>
      refresh.mockImplementationOnce(() => Effect.die("Backend unavailable")),
  },
  {
    failure: "the delivery fails",
    fail: () =>
      fulfill.mockImplementationOnce(() => Effect.die("Delivery unavailable")),
  },
])(
  "still refreshes a settled payment's tags when $failure",
  async ({ fail }) => {
    refresh.mockImplementationOnce(() => Effect.succeed(settledRefresh));
    fail();
    await expect(
      run(loadPassPurchaseStatusRemotely(orderId, "site", "en-US", undefined))
    ).rejects.toBeDefined();
    await respond();
    expect(revalidateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservations, "max"],
    ]);
  }
);

test("reads the status once when no payment settled", async () => {
  refresh.mockImplementationOnce(() =>
    Effect.succeed({
      result: { status: { status: "not_found" }, ...noEffects },
      invalidated: [],
    })
  );
  await run(
    loadPassPurchaseStatusRemotely(orderId, "site", "en-US", undefined)
  );
  expect(refresh).toHaveBeenCalledTimes(1);
  await respond();
  expect(revalidateTag).not.toHaveBeenCalled();
});

test("updates the tags every step invalidated", async () => {
  const checkout = { status: "paid", statusUrl: "/passes/status" } as const;
  const invalidated = [
    workspaceCacheTag(workspaceCacheTags.reservations),
    workspaceCacheTag(workspaceCacheTags.reservationRecords),
  ];
  beginEntryPack.mockImplementationOnce(() =>
    Effect.succeed({
      result: { checkout: { status: "signed_out" } },
      invalidated,
    })
  );
  beginUnlimited.mockImplementationOnce(() =>
    Effect.succeed({
      result: { checkout: { status: "signed_out" } },
      invalidated,
    })
  );
  reprice.mockImplementationOnce(() =>
    Effect.succeed({
      result: { checkout: { status: "signed_out" } },
      invalidated,
    })
  );
  pay.mockImplementationOnce(() =>
    Effect.succeed({ result: { checkout, ...noEffects }, invalidated })
  );
  for (const step of checkoutSteps) {
    updateTag.mockClear();
    await run(step());
    expect(updateTag.mock.calls).toEqual(invalidated.map((tag) => [tag]));
  }
});

test("updates a payment's tags even when its delivery fails", async () => {
  pay.mockImplementationOnce(() =>
    Effect.succeed({
      result: {
        checkout: { status: "paid", statusUrl: "/passes/status" },
        analytics: [],
        fulfillments: [paidOrderId],
      },
      invalidated: [workspaceCacheTag(workspaceCacheTags.reservations)],
    })
  );
  fulfill.mockImplementationOnce(() => Effect.die("Delivery unavailable"));
  await expect(run(steps.pay())).rejects.toBeDefined();
  expect(updateTag.mock.calls).toEqual([[workspaceCacheTags.reservations]]);
});

test("the status page refreshes its tags after the response", async () => {
  const previous = process.env.WORKSPACE_PASSES_TRANSPORT;
  process.env.WORKSPACE_PASSES_TRANSPORT = "rpc";
  refresh.mockImplementationOnce(() =>
    Effect.succeed({
      result: { status: { status: "not_found" }, ...noEffects },
      invalidated: [
        workspaceCacheTag(workspaceCacheTags.reservations),
        workspaceCacheTag(workspaceCacheTags.reservationRecords),
      ],
    })
  );
  try {
    const { loadEntryPackStatusPage } = await import("./entry-pack-status");
    expect(
      await loadEntryPackStatusPage(orderId, new Headers(), "en-US")
    ).toEqual({ status: "not_found" });
  } finally {
    if (previous === undefined) delete process.env.WORKSPACE_PASSES_TRANSPORT;
    else process.env.WORKSPACE_PASSES_TRANSPORT = previous;
  }
  expect(updateTag).not.toHaveBeenCalled();
  expect(revalidateTag).not.toHaveBeenCalled();
  await respond();
  expect(revalidateTag.mock.calls).toEqual([
    [workspaceCacheTags.reservations, "max"],
    [workspaceCacheTags.reservationRecords, "max"],
  ]);
});
