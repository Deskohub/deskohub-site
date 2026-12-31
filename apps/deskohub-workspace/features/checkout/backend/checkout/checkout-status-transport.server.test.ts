import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { getBookedSelection } from "@deskohub/workspace-backend/features/reservation/booked-selection";
import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type CheckoutStatusPageRequest,
  CheckoutStatusUnavailable,
  type RefreshReservationStatusRequest,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import { referralCodeCookieName } from "@/features/referrals/referral-code-cookie";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { getStoredRebookingSelection } from "@/features/reservation/backend/booking-selection";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const orderId = workspaceReservationIdSchema.make(
  "72823c14-d2de-4a19-94ec-8b70ad590242"
);
const attempt = {
  id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
  workspaceReservationId: orderId,
  provider: "nexi" as const,
  amount: { value: 45000, exponent: 2, currency: "CZK" } as const,
};
const paidFulfillment = {
  topic: "workspace-paid-fulfillment" as const,
  message: { orderId },
  options: { idempotencyKey: `paid-fulfillment:${orderId}` },
};
const lateRecovery = {
  topic: "workspace-late-payment-recovery" as const,
  message: { paymentAttemptId: attempt.id },
  options: { idempotencyKey: `late-payment-recovery:${attempt.id}` },
};
const timing = {
  reservedFrom: "2099-07-01T08:00:00.000Z",
  reservedUntil: "2099-07-01T09:00:00.000Z",
};
const tableSource = {
  details: { kind: "table", seats: 2, durationMinutes: 60 },
  seats: 2,
  ...timing,
} as const;
const failedTableStatus = {
  orderId,
  returnOutcome: "unknown",
  status: "payment_failed",
  paymentStatus: "failed",
  fulfillmentStatus: "not_started",
  retrySelectionSource: tableSource,
  bookedSelectionSource: tableSource,
  kind: "table",
  summary: {
    ...timing,
    price: attempt.amount,
    kind: "table",
    seats: 2,
    durationMinutes: 60,
  },
} as const;
const notFound = {
  orderId,
  returnOutcome: "success",
  status: "not_found",
} as const;

type StatusReply = {
  readonly result: {
    readonly authorized: boolean;
    readonly status: typeof Schema.JsonObject.Type;
    readonly analytics: ReadonlyArray<{
      readonly kind: "completed";
      readonly attempt: typeof attempt;
      readonly timestamp: string;
    }>;
    /** Queue messages a backend may still return; the backend publishes them. */
    readonly publications?: ReadonlyArray<
      typeof paidFulfillment | typeof lateRecovery
    >;
  };
  readonly invalidated: readonly string[];
};
type StatusClient = {
  readonly checkoutStatusPage: (
    payload: typeof CheckoutStatusPageRequest.Type
  ) => Effect.Effect<StatusReply, CheckoutStatusUnavailable>;
  readonly refreshReservationStatus: (
    payload: typeof RefreshReservationStatusRequest.Type
  ) => Effect.Effect<StatusReply, CheckoutStatusUnavailable>;
};

const revalidateTag = mock((_tag: string, _profile: string) => {});
const recordedAnalytics: string[] = [];
const sandboxLookups: Array<{
  readonly orderId: string;
  readonly returnOutcome: string;
}> = [];
const payloads: Array<typeof RefreshReservationStatusRequest.Type> = [];
let sandboxStatus: Option.Option<typeof checkoutStatusSnapshotSchema.Encoded> =
  Option.none();
let queue = makeMemoryQueue();
let reply: Effect.Effect<StatusReply, CheckoutStatusUnavailable> = Effect.fail(
  new CheckoutStatusUnavailable()
);

mock.module("server-only", () => ({}));
const browser = await mockWorkspaceActionRequest();
let released = true;
mock.module("@/features/referrals/referral-release-gate.server", () => ({
  ReferralReleaseGateRequest: Layer.unwrap(
    Effect.sync(() => ReferralReleaseGate.fromDecision(released))
  ),
}));
const cache = await import("next/cache");
mock.module("next/cache", () => ({ ...cache, revalidateTag }));
const afterResponse: Array<() => Promise<void>> = [];
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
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
const reviewAccounts = await import("@/features/review-accounts");
mock.module("@/features/review-accounts", () => ({
  ...reviewAccounts,
  ReviewSandbox: new Proxy(reviewAccounts.ReviewSandbox, {
    get: (target, key, receiver) =>
      key === "Live"
        ? Layer.mock(reviewAccounts.ReviewSandbox)({
            status: (input) =>
              Effect.sync(() => {
                sandboxLookups.push(input);
                return sandboxStatus;
              }).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.succeedNone,
                    onSome: (status) =>
                      Schema.decodeUnknownEffect(checkoutStatusSnapshotSchema)(
                        status
                      ).pipe(Effect.map(Option.some), Effect.orDie),
                  })
                )
              ),
          })
        : Reflect.get(target, key, receiver),
  }),
}));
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
    _preview: undefined,
    call: (
      client: StatusClient
    ) => Effect.Effect<StatusReply, CheckoutStatusUnavailable>
  ) =>
    call({
      checkoutStatusPage: (payload) =>
        Effect.suspend(() => {
          payloads.push(payload);
          return Effect.map(reply, ({ result, invalidated }) => ({
            result: { ...result, kind: "reservation", signInRequired: false },
            invalidated,
          }));
        }),
      refreshReservationStatus: (payload) =>
        Effect.suspend(() => {
          payloads.push(payload);
          return reply;
        }),
    }),
}));

const { loadCheckoutStatusRemotely, loadInstalledCheckoutStatus } =
  await import("./checkout-status-transport.server");

const load = () =>
  Effect.runPromiseExit(
    loadCheckoutStatusRemotely(
      {
        locale: "cs-CZ",
        orderId,
        returnOutcome: "success",
        includeSupportContact: false,
        requestHeaders: new Headers(),
      },
      undefined
    )
  );

const respond = (
  result: Pick<StatusReply["result"], "authorized" | "status"> &
    Partial<StatusReply["result"]>,
  invalidated: readonly string[] = []
) => {
  reply = Effect.succeed({
    result: { analytics: [], ...result },
    invalidated,
  });
};

beforeEach(() => {
  browser.reset();
  released = true;
  queue = makeMemoryQueue();
  revalidateTag.mockClear();
  afterResponse.length = 0;
  recordedAnalytics.length = 0;
  sandboxLookups.length = 0;
  payloads.length = 0;
  sandboxStatus = Option.none();
});

test("refreshes the tags after the response and records its payment analytics without publishing its queue messages", async () => {
  respond(
    {
      authorized: true,
      status: failedTableStatus,
      analytics: [
        {
          kind: "completed",
          attempt,
          timestamp: "2099-07-01T09:30:00Z",
        },
      ],
      publications: [paidFulfillment, lateRecovery],
    },
    [workspaceCacheTags.reservationRecords, workspaceCacheTags.reservations]
  );
  const exit = await load();

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(queue.published()).toEqual([]);
  expect(revalidateTag).not.toHaveBeenCalled();
  for (const callback of afterResponse) await callback();
  expect(revalidateTag.mock.calls).toEqual([
    [workspaceCacheTags.reservationRecords, "max"],
    [workspaceCacheTags.reservations, "max"],
  ]);
  expect(recordedAnalytics).toEqual(["completed"]);
  expect(payloads).toEqual([
    {
      orderId,
      returnOutcome: "success",
      includeSupportContact: false,
      provider: "nexi",
    },
  ]);
});

test("turns the backend's booked selection sources into reservation links", async () => {
  respond({ authorized: true, status: failedTableStatus });
  const exit = await load();
  if (Exit.isFailure(exit)) throw new Error("Expected the status to load");

  const source = {
    details: tableSource.details,
    booked: { seats: Option.some(2) },
    timing: {
      reservedFrom: Temporal.Instant.from(timing.reservedFrom),
      reservedUntil: Temporal.Instant.from(timing.reservedUntil),
    },
  };
  expect(getBookedSelection(source)).toBeDefined();
  expect(getStoredRebookingSelection(source)).toBeDefined();
  expect(exit.value).toMatchObject({
    status: "payment_failed",
    kind: "table",
    retrySelection: getBookedSelection(source),
    bookedSelection: getStoredRebookingSelection(source),
  });
  expect(exit.value).not.toHaveProperty("retrySelectionSource");
  expect(exit.value).not.toHaveProperty("bookedSelectionSource");
  expect(sandboxLookups).toEqual([]);
});

test("answers not found for a caller the backend denied, without reading a review sandbox", async () => {
  respond({ authorized: false, status: notFound });
  const exit = await load();

  expect(exit).toEqual(Exit.succeed(notFound));
  expect(sandboxLookups).toEqual([]);
});

test("reads a review account's sandbox order the backend has no row for", async () => {
  sandboxStatus = Option.some({
    ...failedTableStatus,
    retrySelectionSource: undefined,
    bookedSelectionSource: undefined,
  });
  respond({ authorized: true, status: notFound });
  const exit = await load();
  if (Exit.isFailure(exit)) throw new Error("Expected the status to load");

  expect(sandboxLookups).toEqual([{ orderId, returnOutcome: "success" }]);
  expect(exit.value).toMatchObject({ status: "payment_failed" });
});

test("answers not found when neither the backend nor a review sandbox holds the order", async () => {
  respond({ authorized: true, status: notFound });

  expect(await load()).toEqual(Exit.succeed(notFound));
});

test("fails the load when the backend cannot read the status", async () => {
  reply = Effect.fail(new CheckoutStatusUnavailable());
  const exit = await load();

  expect(Exit.isFailure(exit)).toBe(true);
  expect(queue.published()).toEqual([]);
  for (const callback of afterResponse) await callback();
  expect(revalidateTag).not.toHaveBeenCalled();
});

test("fails the load on a status the domain schema rejects, and still refreshes its tags", async () => {
  respond(
    {
      authorized: true,
      status: { ...failedTableStatus, status: "unknown_status" },
    },
    [workspaceCacheTags.reservations]
  );

  expect(Exit.isFailure(await load())).toBe(true);
  for (const callback of afterResponse) await callback();
  expect(revalidateTag.mock.calls).toEqual([
    [workspaceCacheTags.reservations, "max"],
  ]);
});

test.each([
  { name: "normalized", code: " rfl12345 ", open: true, expected: "RFL12345" },
  { name: "invalid", code: "not a code", open: true },
  { name: "missing", code: undefined, open: true },
  { name: "unreleased", code: "RFL12345", open: false },
])(
  "installed status preserves referral rules, analytics and cache invalidation for a remembered code ($name)",
  async ({ code, open, expected }) => {
    browser.setCookie(referralCodeCookieName, code);
    released = open;
    respond(
      {
        authorized: true,
        status: failedTableStatus,
        analytics: [
          { kind: "completed", attempt, timestamp: "2099-07-01T09:30:00Z" },
        ],
      },
      [workspaceCacheTags.reservations]
    );
    const page = await Effect.runPromise(
      loadInstalledCheckoutStatus(
        {
          requestHeaders: new Headers(),
          orderId,
          locale: "cs-CZ",
          returnOutcome: "success",
        },
        {
          installed: true,
          commitSha: "a".repeat(40),
          branchTag: "pr-1878",
          generation: "test-generation",
        }
      )
    );
    expect(page).toMatchObject({
      kind: "reservation",
      status: { status: "payment_failed" },
      forgetReferral: false,
    });
    expect(payloads).toEqual([
      {
        orderId,
        returnOutcome: "success",
        provider: "nexi",
        ...(expected !== undefined && { referralCode: expected }),
      },
    ]);
    expect(browser.cookieWrites()).toEqual([]);
    expect(sandboxLookups).toEqual([]);
    expect(queue.published()).toEqual([]);
    expect(recordedAnalytics).toEqual(["completed"]);
    expect(revalidateTag).not.toHaveBeenCalled();
    for (const callback of afterResponse) await callback();
    expect(revalidateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservations, "max"],
    ]);
  }
);
