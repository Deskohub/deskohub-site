import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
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
const recordedAnalytics: string[] = [];
const cleanupPublished: unknown[] = [];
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
    publishCleanupSchedules: (
      cleanup: Parameters<typeof preparation.publishCleanupSchedules>[0]
    ) =>
      Effect.sync(() => {
        cleanupPublished.push(cleanup);
      }),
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
  withWorkspaceRpcClient: () => Effect.sync(() => reply),
}));
const workspaceBackendPreview = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...workspaceBackendPreview,
  checkoutBackend: Effect.succeed({ transport: "remote", preview: undefined }),
}));

const { submitReservationRemotely, continueReservationPaymentRemotely } =
  await import("./reservation-payment-transport.server");
const { checkoutSubmissionError } = await import(
  "@/features/reservation/actions/submit-workspace-reservation"
);
const { CurrentWorkspaceRequestHeaders } = await import(
  "@/shared/backend/workspace-request-context"
);
const { ReferralReleaseGate } = await import(
  "@/features/referrals/referral-release-gate"
);

const withRequest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(ReferralReleaseGate.fromDecision(true))
  );

const submit = () =>
  Effect.runPromiseExit(
    withRequest(
      submitReservationRemotely(
        { locale: "cs-CZ", payStateToken: "synthetic.iv.payload.tag" },
        undefined
      )
    )
  );

beforeEach(() => {
  queue = makeMemoryQueue();
  updateTag.mockClear();
  setCookie.mockClear();
  recordedAnalytics.length = 0;
  cleanupPublished.length = 0;
});

test("publishes the backend's queue messages and applies every invalidated tag", async () => {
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
      publications: [paidFulfillment],
    },
    invalidated: [
      workspaceCacheTags.reservations,
      workspaceCacheTags.reservationRecords,
    ],
  };
  const exit = await submit();
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(queue.published()).toEqual([paidFulfillment]);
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
      publications: [],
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
] as const)(
  "maps a refused checkout to the local submission error",
  async (checkout, error) => {
    reply = {
      result: {
        checkout,
        analytics: [],
        forgetReferral: false,
        publications: [],
      },
      invalidated: [],
    };
    expect(await submit()).toEqual(
      Exit.fail(checkoutSubmissionError("cs-CZ", error))
    );
  }
);

test("fails the submission when a queue message cannot be published", async () => {
  reply = {
    result: {
      checkout: { status: "in_progress" },
      analytics: [],
      forgetReferral: false,
      publications: [paidFulfillment],
    },
    invalidated: [],
  };
  const { unavailableQueue } = await import(
    "@/shared/backend/queue/memory-queue.test-utils"
  );
  queue = { ...makeMemoryQueue(), layer: unavailableQueue() };
  expect(Exit.isFailure(await submit())).toBe(true);
});

test("publishes a resumed payment's Fio poll wake", async () => {
  const wake = {
    topic: "workspace-fio-account-poll" as const,
    message: { accountKey: "synthetic-account", deliveryId: "delivery-1" },
    options: { idempotencyKey: "delivery-1" },
  };
  reply = {
    result: {
      checkout: { status: "qr_pending" },
      analytics: [{ kind: "started", attempt, timestamp }],
      publications: [wake],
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
  expect(queue.published()).toEqual([wake]);
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservationRecords,
  ]);
  expect(recordedAnalytics).toEqual(["started"]);
});

test("a remote payment retry applies its tags and schedules hold cleanup", async () => {
  const cleanup = [{ orderId, reservationHoldExpiresAt: timestamp }];
  reply = {
    result: {
      retry: { state: "ready", payUrl: "/cs-CZ/checkout/pay" },
      cleanup,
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
  expect(cleanupPublished).toEqual([cleanup]);
});
