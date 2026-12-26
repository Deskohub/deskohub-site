import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { PaymentProviderError } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { workspaceCacheTags } from "@deskohub/workspace-rpc";
import { Effect, Exit, Layer } from "effect";
import { CheckoutError } from "@/features/checkout/backend/checkout/checkout-error";
import { WorkspaceTableUnavailableError } from "@/features/reservation/backend/workspace-availability.service";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";

const orderId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const attempt = {
  id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
  workspaceReservationId: orderId,
  provider: "nexi" as const,
  amount: { value: 0, exponent: 2, currency: "CZK" },
};
const timestamp = "2099-07-01T09:30:00Z";
const release = {
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: false,
  referrals: true,
  coworkPasses: false,
  office: false,
  teamTable: false,
  overnight: false,
};
const paidFulfillment = {
  topic: "workspace-paid-fulfillment" as const,
  message: { orderId },
  options: { idempotencyKey: `paid-fulfillment:${orderId}` },
};

const updateTag = mock((_tag: string) => {});
const setCookie = mock(() => {});
interface RecordedRpcInput {
  readonly documents?: {
    readonly termsAndConditions: { readonly hash: string };
    readonly operatingRules: { readonly hash: string };
  };
  readonly release?: { readonly qrPayments?: boolean };
}
const recordedAnalytics: string[] = [];
const rpcRequests: Array<{
  readonly method: string;
  readonly input: RecordedRpcInput;
}> = [];
let queue = makeMemoryQueue();
let reply: object = {};

mock.module("server-only", () => ({}));
const cache = await import("next/cache");
mock.module("next/cache", () => ({ ...cache, updateTag }));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({
    get: () => ({ value: "SYNTHETIC-REF" }),
    set: setCookie,
    delete: setCookie,
  }),
  headers: async () => new Headers(),
}));
mock.module("@/shared/backend/queue/vercel-queue-publisher", () => ({
  VercelQueuePublisher: Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.suspend(() =>
        Effect.flatMap(QueuePublisher, (current) =>
          current.publish(publication)
        ).pipe(Effect.provide(queue.layer))
      ),
  }),
}));
const preparation = await import(
  "@/features/reservation/actions/prepare-pay-state-transport.server"
);
mock.module(
  "@/features/reservation/actions/prepare-pay-state-transport.server",
  () => ({
    ...preparation,
    checkoutRelease: () => Effect.succeed(release),
  })
);
const analytics = await import("@/features/checkout/backend/analytics");
const recorder = (kind: string) => () =>
  Effect.sync(() => {
    recordedAnalytics.push(kind);
  });
mock.module("@/features/checkout/backend/analytics", () => ({
  CheckoutAnalytics: new Proxy(analytics.CheckoutAnalytics, {
    get: (target, key, receiver) =>
      key === "Live"
        ? Layer.mock(analytics.CheckoutAnalytics)({
            paymentStarted: recorder("started"),
            paymentCompleted: recorder("completed"),
            paymentFailed: recorder("failed"),
          })
        : Reflect.get(target, key, receiver),
  }),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  RequestCaller: { protectedReservation: () => ({}) },
  withWorkspaceRpcClient: (
    _caller: Record<string, never>,
    _preview: string | undefined,
    invoke: (client: {
      submitReservation: (input: RecordedRpcInput) => Effect.Effect<object>;
      continueReservationPayment: (
        input: RecordedRpcInput
      ) => Effect.Effect<object>;
      preparePaymentRetry: (input: RecordedRpcInput) => Effect.Effect<object>;
      reopenPaymentPage: () => Effect.Effect<object>;
    }) => Effect.Effect<object>
  ) =>
    invoke({
      submitReservation: (input) =>
        Effect.sync(() => {
          rpcRequests.push({ method: "submitReservation", input });
          return reply;
        }),
      continueReservationPayment: (input) =>
        Effect.sync(() => {
          rpcRequests.push({ method: "continueReservationPayment", input });
          return reply;
        }),
      preparePaymentRetry: (input) =>
        Effect.sync(() => {
          rpcRequests.push({ method: "preparePaymentRetry", input });
          return reply;
        }),
      reopenPaymentPage: () => Effect.sync(() => reply),
    }),
}));
const workspaceBackendPreview = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...workspaceBackendPreview,
  checkoutBackend: Effect.succeed({ transport: "remote", preview: undefined }),
}));

const renewalGate = await import(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate"
);
mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate",
  () => ({
    ...renewalGate,
    CoworkUnlimitedAutoRenewalReleaseGateForRun:
      renewalGate.CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(false),
  })
);

const { submitReservationRemotely, continueReservationPaymentRemotely } =
  await import("./reservation-payment-transport.server");
const { checkoutSubmissionError } = await import(
  "@/features/reservation/actions/submit-workspace-reservation"
);
const { CurrentWorkspaceRequestHeaders } = await import(
  "@/shared/backend/workspace-request-context"
);
const { QrPaymentsReleaseGate } = await import(
  "@/features/checkout/backend/checkout/public-reservation-payment-account"
);
const { ReferralReleaseGate } = await import(
  "@/features/referrals/referral-release-gate"
);

const withRequest = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options?: { readonly qrPayments?: boolean }
) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(ReferralReleaseGate.fromDecision(true)),
    Effect.provide(
      QrPaymentsReleaseGate.fromDecision(options?.qrPayments ?? true)
    )
  );

const submit = (renewalOffered = false) =>
  Effect.runPromiseExit(
    withRequest(
      submitReservationRemotely(
        {
          locale: "cs-CZ",
          payStateToken: "synthetic.iv.payload.tag",
          acceptedDocuments: [],
        },
        getPublishedPaymentDocuments("cs-CZ", renewalOffered),
        undefined
      )
    )
  );

beforeEach(() => {
  queue = makeMemoryQueue();
  updateTag.mockClear();
  setCookie.mockClear();
  recordedAnalytics.length = 0;
  rpcRequests.length = 0;
});

test("applies every invalidated tag and captures the backend's analytics", async () => {
  reply = {
    result: {
      checkout: {
        status: "redirect",
        redirectUrl: "/cs-CZ/reservation/status/sample",
        paid: true,
      },
      analytics: [
        { kind: "started", attempt, timestamp },
        {
          kind: "failed",
          attempt,
          timestamp,
          failureReason: "nexi_hpp_create_unconfirmed",
        },
        { kind: "completed", attempt, timestamp },
      ],
      forgetReferral: true,
    },
    invalidated: [
      workspaceCacheTags.reservations,
      workspaceCacheTags.reservationRecords,
    ],
  };
  const exit = await submit();
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservations,
    workspaceCacheTags.reservationRecords,
  ]);
  expect(recordedAnalytics).toEqual(["started", "failed", "completed"]);
  expect(setCookie).toHaveBeenCalled();
});

test("keeps the referral cookie when the backend did not consume it", async () => {
  reply = {
    result: {
      checkout: { status: "in_progress" },
      analytics: [],
      forgetReferral: false,
    },
    invalidated: [],
  };
  expect(Exit.isSuccess(await submit())).toBe(true);
  expect(setCookie).not.toHaveBeenCalled();
});

test.each([
  [
    {
      status: "spot_unavailable",
      date: "2099-07-01",
      reservation: { kind: "office" },
    },
    new CheckoutError({
      code: "checkout_failed",
      message: "Requested reservation spot is unavailable.",
      cause: new WorkspaceTableUnavailableError({
        date: "2099-07-01",
        reservation: { kind: "office" },
      }),
    }),
  ],
  [
    { status: "rejected", reason: "office_reservation_ended" },
    new CheckoutError({
      code: "office_reservation_ended",
      message: "Checkout submission rejected.",
    }),
  ],
  [
    {
      status: "rejected",
      reason: "checkout_failed",
      paymentPageUnavailable: true,
    },
    new CheckoutError({
      code: "checkout_failed",
      message: "Checkout submission rejected.",
    }),
    true,
  ],
] as const)(
  "maps a refused checkout to the local submission error",
  async (checkout, error, paymentPageUnavailable = false) => {
    reply = {
      result: {
        checkout,
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    };
    expect(await submit()).toEqual(
      Exit.fail(checkoutSubmissionError("cs-CZ", error, paymentPageUnavailable))
    );
  }
);

test("tells a payment page that can be asked for again apart from other failures", () => {
  const message = (cause?: PaymentProviderError) =>
    checkoutSubmissionError(
      "cs-CZ",
      new CheckoutError({ code: "checkout_failed", message: "failed", cause })
    ).message;
  const refused = new PaymentProviderError({
    message: "refused",
    creationRejection: { failureCode: "nexi_hpp_create_failed" },
  });

  expect(message(new PaymentProviderError({ message: "down" }))).not.toBe(
    message()
  );
  expect(message(refused)).toBe(message());
});

// The backend publishes its own queue messages; one it still returns is not
// published again here.
test("leaves queue messages a backend still returns unpublished", async () => {
  reply = {
    result: {
      checkout: { status: "in_progress" },
      analytics: [],
      forgetReferral: false,
      publications: [paidFulfillment],
    },
    invalidated: [],
  };
  expect(Exit.isSuccess(await submit())).toBe(true);
  expect(queue.published()).toEqual([]);
});

test("applies a resumed payment's tags and analytics", async () => {
  reply = {
    result: {
      checkout: { status: "qr_pending" },
      analytics: [{ kind: "started", attempt, timestamp }],
    },
    invalidated: [workspaceCacheTags.reservationRecords],
  };
  const result = await Effect.runPromise(
    withRequest(
      continueReservationPaymentRemotely(
        { locale: "cs-CZ", orderId, method: "qr" },
        undefined
      )
    )
  );
  expect(result).toEqual({ status: "qr_pending" });
  expect(rpcRequests).toContainEqual({
    method: "continueReservationPayment",
    input: expect.objectContaining({
      release: expect.objectContaining({ qrPayments: true }),
    }),
  });
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservationRecords,
  ]);
  expect(recordedAnalytics).toEqual(["started"]);
});

test("forwards a closed qr_payments release decision to remote checkout calls", async () => {
  reply = {
    result: {
      checkout: { status: "in_progress" },
      analytics: [],
      forgetReferral: false,
    },
    invalidated: [],
  };
  const exit = await Effect.runPromiseExit(
    withRequest(
      submitReservationRemotely(
        { locale: "cs-CZ", payStateToken: "synthetic.iv.payload.tag" },
        getPublishedPaymentDocuments("cs-CZ", false),
        undefined
      ),
      { qrPayments: false }
    )
  );
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(rpcRequests).toContainEqual({
    method: "submitReservation",
    input: expect.objectContaining({
      release: expect.objectContaining({ qrPayments: false }),
    }),
  });
});

test.each([false, true])(
  "sends the accepted terms with automatic renewal offered=%s",
  async (offered) => {
    reply = {
      result: {
        checkout: { status: "in_progress" },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    };
    expect(Exit.isSuccess(await submit(offered))).toBe(true);
    // The backend accepts only the fields it knows.
    expect(rpcRequests[0]?.input).not.toHaveProperty("acceptedDocuments");
    const [terms, rules] = listPaymentSubmitDocuments(
      getPublishedPaymentDocuments("cs-CZ", offered)
    );
    expect(rpcRequests[0]?.input.documents).toMatchObject({
      termsAndConditions: { hash: terms?.hash },
      operatingRules: { hash: rules?.hash },
    });
  }
);

// The backend schedules the retried hold's cleanup itself; a schedule it
// still returns is not published again here.
test("a remote payment retry applies its tags without scheduling hold cleanup", async () => {
  reply = {
    result: {
      retry: { state: "ready", payUrl: "/cs-CZ/checkout/pay" },
      cleanup: [{ orderId, reservationHoldExpiresAt: timestamp }],
    },
    invalidated: [workspaceCacheTags.reservations],
  };
  const { preparePaymentRetry } = await import(
    "@/features/checkout/actions/prepare-payment-retry"
  );
  const result = await preparePaymentRetry({ orderId, locale: "cs-CZ" });
  expect(result).toMatchObject({
    data: { state: "ready", payUrl: "/cs-CZ/checkout/pay" },
  });
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservations,
  ]);
  expect(queue.published()).toEqual([]);
});

test("reopening a payment page applies its tags", async () => {
  reply = {
    result: { status: "unavailable" },
    invalidated: [workspaceCacheTags.reservationRecords],
  };
  const { reopenPaymentPage } = await import(
    "@/features/checkout/actions/reopen-payment-page"
  );
  const result = await reopenPaymentPage({ orderId, locale: "cs-CZ" });
  expect(result).toMatchObject({ data: { status: "unavailable" } });
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservationRecords,
  ]);
});
