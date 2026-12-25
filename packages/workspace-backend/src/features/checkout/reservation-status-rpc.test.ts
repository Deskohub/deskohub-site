import { beforeEach, expect, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { moneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import {
  Caller,
  type RefreshReservationStatusRequest,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { workspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import {
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import type {
  QueueMessageSendError,
  QueuePublication,
} from "../../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../../shared/cache-invalidation";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { WorkspaceReservationDetailsMalformedError } from "../reservation/backend/stored-reservation-details";
import {
  type CheckoutStatusViewModel,
  ReservationCheckoutStatus,
} from "./backend/checkout/reservation-checkout-status.service";
import { publishFioPollJob } from "./backend/fio/fio-poll-queue";
import type { PaidFulfillmentQueueError } from "./backend/fulfillment/paid-fulfillment-queue.service";
import { paidFulfillmentTopic } from "./backend/fulfillment/paid-fulfillment-queue-publication";
import { latePaymentRecoveryTopic } from "./backend/payment/late-payment-recovery-queue.service";
import { recordSentPaymentAnalytics } from "./sent-payment-analytics.test-utils";

const sent = await recordSentPaymentAnalytics();
const { paymentAnalytics } = await import(
  "./backend/analytics/captured-payment-analytics"
);
const { makeRefreshReservationStatusRpc, ReservationStatusAuthorization } =
  await import("./reservation-status-rpc");

beforeEach(() => {
  sent.length = 0;
});

const orderId = workspaceReservationIdSchema.make(
  "72823c14-d2de-4a19-94ec-8b70ad590242"
);
const paymentAttemptId = paymentAttemptIdSchema.make(
  "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"
);
const price = Schema.decodeSync(moneyCodec)({
  value: 45000,
  exponent: 2,
  currency: "CZK",
});
const reservedFrom = Temporal.Instant.from("2099-07-01T08:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-07-01T16:00:00Z");
const details = {
  kind: "cowork",
  entryTier: "reserved-desk",
  coffee: true,
} as const;

const paidStatus: CheckoutStatusViewModel = {
  orderId,
  returnOutcome: "success",
  status: "paid_waiting_fulfillment",
  paymentStatus: "paid",
  fulfillmentStatus: "processing",
  table: { mode: "assigned", name: "Desk 4" },
  bookedSelectionSource: {
    details,
    seats: 1,
    reservedFrom,
    reservedUntil,
  },
  kind: "cowork",
  summary: { ...details, price, reservedFrom, reservedUntil },
};

const request = {
  orderId,
  returnOutcome: "success",
  provider: "nexi",
} satisfies typeof RefreshReservationStatusRequest.Type;

const accessCookie = `${getReservationAccessCookieName(orderId)}=synthetic-access`;

const caller = (cookie?: string) =>
  Layer.succeed(Caller, {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    ...(cookie !== undefined && { cookie }),
  });

class SyntheticFailure extends Data.TaggedError("SyntheticFailure")<{
  readonly reason: string;
}> {}

const unreadable = (cause: unknown) =>
  new WorkspaceReservationDetailsMalformedError({
    reservationId: orderId,
    message: "Synthetic status read failure.",
    cause,
  });

type Authorization = { orderId: string; accessCookie?: string };

type Refresh = (
  publications: QueuePublication[]
) => Effect.Effect<
  CheckoutStatusViewModel,
  SyntheticFailure | PaidFulfillmentQueueError | QueueMessageSendError,
  CacheInvalidation
>;

const run = ({
  authorized = true,
  refresh,
  getStatus = () => Effect.succeed(paidStatus),
  cookie = accessCookie,
  input = request,
  disconnect = (call) => call,
}: {
  readonly authorized?: boolean;
  readonly refresh: Refresh;
  readonly getStatus?: () => Effect.Effect<
    CheckoutStatusViewModel,
    SyntheticFailure
  >;
  readonly cookie?: string;
  readonly input?: typeof RefreshReservationStatusRequest.Type;
  /** Runs the call, for a caller that hangs up during it. */
  readonly disconnect?: <A, E>(
    call: Effect.Effect<A, E>
  ) => Effect.Effect<A, E>;
}) => {
  const authorizations: Authorization[] = [];
  const lookups: unknown[] = [];
  // Stands in for the Cloud Tasks publisher the handler layer binds.
  const published: QueuePublication[] = [];
  const seen = { authorizations, lookups, published, refreshed: 0 };
  const rpc = makeRefreshReservationStatusRpc(
    (_input, analytics, publications) =>
      Layer.mergeAll(
        Layer.succeed(ReservationStatusAuthorization, {
          authorize: (decision) =>
            Effect.sync(() => {
              seen.authorizations.push({
                orderId: decision.orderId,
                ...(decision.accessCookie !== undefined && {
                  accessCookie: decision.accessCookie,
                }),
              });
              return authorized;
            }),
        }),
        Layer.effect(
          ReservationCheckoutStatus,
          Effect.map(Effect.context<CacheInvalidation>(), (context) => ({
            getStatus: (lookup) => {
              seen.lookups.push(lookup);
              return getStatus().pipe(Effect.mapError(unreadable));
            },
            refreshStatus: (lookup) => {
              seen.refreshed += 1;
              seen.lookups.push(lookup);
              return Effect.gen(function* () {
                yield* paymentAnalytics(analytics).paymentCompleted({
                  attempt: {
                    id: paymentAttemptId,
                    workspaceReservationId: orderId,
                    provider: "nexi",
                    amount: price,
                  },
                  timestamp: reservedFrom,
                });
                return yield* refresh(publications);
              }).pipe(
                Effect.provideContext(context),
                Effect.mapError(unreadable)
              );
            },
          }))
        )
      )
  );
  return rpc(input).pipe(
    Effect.provide(
      Layer.merge(caller(cookie), collectQueuePublications(published))
    ),
    disconnect,
    Effect.exit,
    Effect.runPromise,
    (exit) => exit.then((result) => ({ exit: result, seen }))
  );
};

const succeeded = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit))
    throw new SyntheticFailure({ reason: "Expected the RPC to succeed" });
  return exit.value;
};

const completedPayment = {
  kind: "completed" as const,
  paymentAttemptId,
  timestamp: reservedFrom.toString(),
};

test("sends the payment a refresh settled once when the caller hangs up before the reply", async () => {
  const settled = Deferred.makeUnsafe<void>();
  const { exit } = await run({
    refresh: () =>
      Deferred.succeed(settled, undefined).pipe(
        Effect.andThen(Effect.sleep("20 millis")),
        Effect.as(paidStatus)
      ),
    disconnect: (call) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(call);
        yield* Deferred.await(settled);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.join(fiber);
      }),
  });

  expect(Exit.isFailure(exit)).toBe(true);
  expect(sent).toEqual([completedPayment]);
});

test("publishes the paid fulfillment, Fio poll wake and late-payment recovery the refresh collected instead of returning them", async () => {
  const { exit, seen } = await run({
    refresh: (publications) =>
      Effect.gen(function* () {
        const invalidation = yield* CacheInvalidation;
        yield* invalidation.invalidate([
          workspaceCacheTag(workspaceCacheTags.reservationRecords),
        ]);
        yield* paidFulfillmentTopic.publish({ orderId });
        yield* publishFioPollJob({
          accountKey: "synthetic-account",
          deliveryId: "delivery-1",
        });
        yield* latePaymentRecoveryTopic.publish({ paymentAttemptId });
        return paidStatus;
      }).pipe(Effect.provide(collectQueuePublications(publications))),
  });
  const { result, invalidated } = succeeded(exit);

  expect(result.authorized).toBe(true);
  expect(invalidated).toEqual([
    workspaceCacheTag(workspaceCacheTags.reservationRecords),
  ]);
  expect(result).not.toHaveProperty("publications");
  expect(seen.published.map(({ topic }) => topic)).toEqual([
    "workspace-paid-fulfillment",
    "workspace-fio-account-poll",
    "workspace-late-payment-recovery",
  ]);
  expect(seen.published[0]?.options.idempotencyKey).toBe(
    `paid-fulfillment:${orderId}`
  );
  // The website records what a reply lists, so the backend, which already
  // sent the payment, lists nothing.
  expect(result.analytics).toEqual([]);
  expect(sent).toEqual([completedPayment]);
  expect(seen.authorizations).toEqual([
    { orderId, accessCookie: "synthetic-access" },
  ]);
  expect(seen.refreshed).toBe(1);
});

test("answers the status in the domain schema's JSON form, which decodes back to the refreshed status", async () => {
  const { exit } = await run({ refresh: () => Effect.succeed(paidStatus) });
  const { result } = succeeded(exit);

  const decoded = Schema.decodeUnknownSync(checkoutStatusSnapshotSchema)(
    result.status
  );
  expect(decoded).toEqual(paidStatus);
  expect(result.status).toMatchObject({
    bookedSelectionSource: { reservedFrom: "2099-07-01T08:00:00.000Z" },
  });
});

test("round-trips a fulfilled cowork status with undefined optional fields", async () => {
  const status = {
    ...paidStatus,
    status: "fulfilled",
    fulfillmentStatus: "fulfilled",
    supportContactPrefill: undefined,
    retrySelectionSource: undefined,
  } satisfies CheckoutStatusViewModel;
  const { exit } = await run({ refresh: () => Effect.succeed(status) });
  const { result } = succeeded(exit);

  expect(result.status).not.toHaveProperty("supportContactPrefill");
  expect(result.status).not.toHaveProperty("retrySelectionSource");
  expect(
    Schema.decodeUnknownSync(checkoutStatusSnapshotSchema)(result.status)
  ).toEqual({
    ...paidStatus,
    status: "fulfilled",
    fulfillmentStatus: "fulfilled",
  });
});

test("round-trips a partial contact prefill", async () => {
  const { exit } = await run({
    refresh: () =>
      Effect.succeed({
        ...paidStatus,
        supportContactPrefill: { name: "Synthetic Customer", phone: undefined },
      }),
  });
  const { result } = succeeded(exit);

  expect(result.status.supportContactPrefill).toStrictEqual({
    name: "Synthetic Customer",
  });
  expect(
    Schema.decodeUnknownSync(checkoutStatusSnapshotSchema)(result.status)
  ).toEqual({
    ...paidStatus,
    supportContactPrefill: { name: "Synthetic Customer" },
  });
});

test("answers not found without reading or refreshing a status the caller may not see", async () => {
  const { exit, seen } = await run({
    authorized: false,
    cookie: "",
    refresh: () => Effect.die("unreachable"),
  });
  const { result, invalidated } = succeeded(exit);

  expect(result).toEqual({
    authorized: false,
    status: { orderId, returnOutcome: "success", status: "not_found" },
    analytics: [],
  });
  expect(invalidated).toEqual([]);
  expect(seen.authorizations).toEqual([{ orderId }]);
  expect(seen.lookups).toEqual([]);
  expect(sent).toEqual([]);
});

test("reads the local status when the refresh fails", async () => {
  const { exit, seen } = await run({
    input: { ...request, includeSupportContact: false },
    refresh: () =>
      Effect.fail(new SyntheticFailure({ reason: "provider unavailable" })),
  });
  const { result } = succeeded(exit);

  expect(result.authorized).toBe(true);
  expect(
    Schema.decodeUnknownSync(checkoutStatusSnapshotSchema)(result.status)
  ).toEqual(paidStatus);
  expect(seen.lookups).toEqual([
    { orderId, returnOutcome: "success", includeSupportContact: false },
    { orderId, returnOutcome: "success", includeSupportContact: false },
  ]);
});

test("fails with CheckoutStatusUnavailable when not even the local status reads", async () => {
  const { exit } = await run({
    refresh: () =>
      Effect.fail(new SyntheticFailure({ reason: "provider unavailable" })),
    getStatus: () =>
      Effect.fail(new SyntheticFailure({ reason: "database unavailable" })),
  });

  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail"]);
    expect(
      Exit.findErrorOption(exit).pipe(Option.map(({ _tag }) => _tag))
    ).toEqual(Option.some("CheckoutStatusUnavailable"));
    expect(sent).toEqual([completedPayment]);
  }
});
