import { beforeEach, expect, mock, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  type ContinueReservationPaymentRequest,
  type SubmitReservationRequest,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { workspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../../shared/cache-invalidation";
import {
  capturedCloudLog,
  databaseFailure,
  databaseFailureCauses,
  expectNothingPersonal,
  personal,
} from "../../shared/testing/cloud-log-fixtures";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { WorkspaceTableUnavailableError } from "../reservation/backend/workspace-availability.service";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "./backend/analytics/checkout-analytics.service";
import {
  CheckoutError,
  CheckoutRefused,
} from "./backend/checkout/checkout-error";
import type { PublicReservationPaymentAccount } from "./backend/checkout/public-reservation-payment-window";
import { FioAccounts } from "./backend/fio/fio-accounts.service";
import { publishFioPollJob } from "./backend/fio/fio-poll-queue";
import type { PaidFulfillmentQueueError } from "./backend/fulfillment/paid-fulfillment-queue.service";
import { paidFulfillmentTopic } from "./backend/fulfillment/paid-fulfillment-queue-publication";
import { latePaymentRecoveryTopic } from "./backend/payment/late-payment-recovery-queue.service";
import {
  type HandlersByKind,
  OrderPaymentHandlers,
} from "./backend/payment/order-payment-handlers.service";
import {
  type PaymentProviderAdapter,
  PaymentProviderError,
  PaymentProviders,
} from "./backend/payment/payment-provider";
import { makeStartPaymentSession } from "./backend/payment/payment-session";
import type { PaymentAttempt } from "./backend/repositories/payment-attempt.repository";
import type { PaymentLifecycleRepositoryError } from "./backend/repositories/payment-lifecycle.repository";
import { recordSentPaymentAnalytics } from "./sent-payment-analytics.test-utils";

const orderId = workspaceReservationIdSchema.make(
  "72823c14-d2de-4a19-94ec-8b70ad590242"
);
const attempt = {
  id: paymentAttemptIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  workspaceReservationId: orderId,
  provider: "nexi" as const,
  amount: { value: 0, exponent: 2, currency: "CZK" },
};
const wireSummary = {
  sections: [],
  total: { value: 0, exponent: 2, currency: "CZK" },
};
const timestamp = Temporal.Instant.from("2099-07-01T09:30:00Z");

type Outcome = Effect.Effect<
  unknown,
  | CheckoutError
  | PaidFulfillmentQueueError
  | PaymentLifecycleRepositoryError
  | PaymentProviderError
  | QueueMessageSendError,
  CheckoutAnalytics | CacheInvalidation | QueuePublisher
>;
let submitOutcome: () => Outcome = () =>
  Effect.succeed({ status: "in_progress" });
/** What resuming a payment does; a Fio poll wake when unset. */
let resumeOutcome: (() => Outcome) | undefined;
let referralCookie: { value?: string } = {};
let forgetsReferral = false;

const runtime = await import("./checkout-payment-runtime");
mock.module("./checkout-payment-runtime", () => ({
  ...runtime,
  checkoutPaymentMode: () => Effect.succeed("nexi"),
  getCheckoutUrls: Effect.succeed({
    reservationStatusPath: () => "/cs-CZ/reservation/status/sample",
  }),
  checkoutPaymentRuntime: (input: {
    readonly analytics: ICheckoutAnalytics;
    readonly publications: QueuePublication[];
  }) =>
    Layer.mergeAll(
      collectQueuePublications(input.publications),
      Layer.succeed(CheckoutAnalytics, input.analytics),
      Layer.succeed(FioAccounts, {
        getReceivingAccount: () => undefined,
        getDefaultReceivingAccount: () => ({
          accountKey: "synthetic-account",
          accountNumber: "123",
          bankCode: "0600",
        }),
        getReceivingAccountDisplay: (accountKey) =>
          accountKey === "synthetic-account"
            ? { accountKey, accountNumber: "123", bankCode: "0600" }
            : undefined,
      }),
      Layer.succeed(Resume, {
        resume: publishFioPollJob({
          accountKey: "synthetic-account",
          deliveryId: "delivery-1",
        }).pipe(Effect.as({ status: "qr_pending" as const })),
      })
    ),
}));
const discountRuntime = await import("./checkout-discount-runtime");
mock.module("./checkout-discount-runtime", () => ({
  ...discountRuntime,
  checkoutDiscountRuntime: () => Layer.empty,
}));
const rememberedReferral = await import(
  "../referrals/remembered-referral.service"
);
mock.module("../referrals/remembered-referral.service", () => ({
  ...rememberedReferral,
  RememberedReferral: {
    ...rememberedReferral.RememberedReferral,
    inMemory: (cookie: { value?: string }) => {
      referralCookie = cookie;
      return Layer.empty;
    },
  },
}));
mock.module("./backend/checkout/submit-reservation", () => ({
  submitReservation: () =>
    submitOutcome().pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (forgetsReferral) delete referralCookie.value;
        })
      )
    ),
}));
const paymentWindow = await import(
  "./backend/checkout/public-reservation-payment-window"
);
mock.module("./backend/checkout/public-reservation-payment-window", () => ({
  ...paymentWindow,
  readAuthorPaymentWindow: (
    _orderId: string,
    getAccount: PublicReservationPaymentAccount
  ) =>
    Effect.map(getAccount(), (account) =>
      account ? { window: { accountKey: account.accountKey } } : undefined
    ),
}));

class Resume extends (await import("effect")).Context.Service<
  Resume,
  {
    readonly resume: Effect.Effect<
      { readonly status: "qr_pending" },
      QueueMessageSendError,
      QueuePublisher
    >;
  }
>()("test/Resume") {}
mock.module("./backend/checkout/checkout.service", () => ({
  CheckoutService: Effect.map(Resume, ({ resume }) => ({
    resumeReservationPayment: () => resumeOutcome?.() ?? resume,
  })),
}));

const sent = await recordSentPaymentAnalytics();
const { submitReservationRpc, continueReservationPaymentRpc } = await import(
  "./reservation-payment-rpc"
);

const caller = Layer.succeed(Caller, {
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
});

// The mocked runtime never queries it; nothing listens on port 1.
const database = Layer.mergeAll(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://workspace:workspace@127.0.0.1:1/workspace",
      maxConnections: 1,
    })
  )
);

const document = { path: "/cs-CZ/terms", hash: "a".repeat(64) };
const submitInput: typeof SubmitReservationRequest.Type = {
  payStateToken: "synthetic.iv.payload.tag",
  provider: "nexi",
  referralCode: "SYNTHETIC-REF",
  documents: { termsAndConditions: document, operatingRules: document },
};

// Stands in for the Cloud Tasks publisher the handler layer binds.
let published: QueuePublication[] = [];
const handlerPublisher = Layer.suspend(() =>
  collectQueuePublications(published)
);

const submit = (log = capturedCloudLog()) =>
  Effect.runPromise(
    submitReservationRpc(submitInput).pipe(
      Effect.provide(
        Layer.mergeAll(caller, database, handlerPublisher, onlyReleased()).pipe(
          Layer.provideMerge(log.layer)
        )
      )
    )
  );

beforeEach(() => {
  submitOutcome = () => Effect.succeed({ status: "in_progress" });
  resumeOutcome = undefined;
  forgetsReferral = false;
  published = [];
  sent.length = 0;
});

test("publishes zero-total fulfillment and late-payment recovery itself instead of returning them", async () => {
  submitOutcome = () =>
    Effect.gen(function* () {
      yield* paidFulfillmentTopic.publish({ orderId });
      yield* latePaymentRecoveryTopic.publish({
        paymentAttemptId: attempt.id,
      });
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentFailed({
        attempt,
        timestamp,
        failureReason: "nexi_hpp_create_unconfirmed",
      });
      yield* analytics.paymentCompleted({ attempt, timestamp });
      const cache = yield* CacheInvalidation;
      yield* cache.invalidate([
        workspaceCacheTag(workspaceCacheTags.reservationRecords),
      ]);
      return {
        status: "redirect" as const,
        redirectUrl: "/cs-CZ/reservation/status/sample",
        paid: true as const,
      };
    });
  const response = await submit();
  const { result, invalidated } = response;
  expect(result).not.toHaveProperty("publications");
  expect(published).toEqual([
    {
      topic: "workspace-paid-fulfillment",
      message: { orderId },
      options: expect.objectContaining({
        idempotencyKey: `paid-fulfillment:${orderId}`,
      }),
    },
    {
      topic: "workspace-late-payment-recovery",
      message: { paymentAttemptId: attempt.id },
      options: expect.objectContaining({
        idempotencyKey: `late-payment-recovery:${attempt.id}`,
      }),
    },
  ]);
  // The website records what a reply lists, so the backend, which already
  // sent these, lists nothing.
  expect(result.analytics).toEqual([]);
  expect(sent).toEqual(
    (["failed", "completed"] as const).map((kind) => ({
      kind,
      paymentAttemptId: attempt.id,
      timestamp: timestamp.toString(),
    }))
  );
  expect<readonly string[]>([...invalidated]).toEqual([
    workspaceCacheTags.reservationRecords,
  ]);
});

test("maps an unavailable spot and other checkout errors to typed outcomes", async () => {
  submitOutcome = () =>
    Effect.fail(
      new CheckoutError({
        code: "checkout_failed",
        message: "Spot taken.",
        cause: new WorkspaceTableUnavailableError({
          date: "2099-07-01",
          reservation: { kind: "office" },
        }),
      })
    );
  expect((await submit()).result.checkout).toEqual({
    status: "spot_unavailable",
    date: "2099-07-01",
    reservation: { kind: "office" },
  });
  submitOutcome = () =>
    Effect.fail(
      new CheckoutRefused({
        code: "legal_consent_required",
        message: "Consent missing.",
      })
    );
  expect((await submit()).result.checkout).toEqual({
    status: "rejected",
    reason: "legal_consent_required",
  });
});

test("says that a payment page can be asked for again unless the provider refused it", async () => {
  for (const [error, expected] of [
    [
      new PaymentProviderError({ message: "down" }),
      { paymentPageUnavailable: true },
    ],
    [
      new PaymentProviderError({
        message: "refused",
        creationRejection: { failureCode: "nexi_hpp_create_failed" },
      }),
      {},
    ],
  ] as const) {
    submitOutcome = () =>
      Effect.fail(
        new CheckoutError({
          code: "checkout_failed",
          message: "failed",
          cause: error,
        })
      );
    expect((await submit()).result.checkout).toEqual({
      status: "rejected",
      reason: "checkout_failed",
      ...expected,
    });
  }
});

test("logs why a checkout failed, and no refusal the answer already explains", async () => {
  const failed = capturedCloudLog();
  submitOutcome = () =>
    Effect.fail(
      new CheckoutError({
        code: "checkout_failed",
        message: "Reservation wasn't saved.",
        cause: databaseFailure(),
      })
    );
  expect((await submit(failed)).result.checkout).toMatchObject({
    status: "rejected",
  });
  expect(failed.lines).toHaveLength(1);
  expect(JSON.parse(failed.lines[0] ?? "").severity).toBe("ERROR");
  for (const cause of ["CheckoutError", ...databaseFailureCauses]) {
    expect(failed.lines[0]).toContain(`"${cause}"`);
  }
  expectNothingPersonal(failed.lines);

  const refused = capturedCloudLog();
  submitOutcome = () =>
    Effect.fail(
      new CheckoutRefused({
        code: "legal_consent_required",
        message: "Consent missing.",
      })
    );
  await submit(refused);
  expect(refused.lines).toEqual([]);
});

const storedAttempt: PaymentAttempt = {
  id: attempt.id,
  workspaceReservationId: orderId,
  orderId: orderIdSchema.make(orderId),
  provider: "nexi",
  providerOrderId: null,
  securityToken: null,
  state: "created",
  refundState: "not_required",
  refundTargetValue: null,
  refundedAmountValue: null,
  refundedAt: null,
  refundCheckedAt: null,
  endedCheckedAt: null,
  amount: attempt.amount,
  providerRedirectUrl: null,
  lastWebhookEventId: null,
  lastProviderOperationId: null,
  lastProviderStatus: null,
  unpaidOutcome: null,
  failureCode: null,
  providerOrderCreatedAt: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const unused = () => Effect.die(new Error("The payment used its order"));
const unusedPaymentHandler: NonNullable<HandlersByKind["reservation"]> = {
  load: unused,
  markPaid: unused,
  markTerminal: unused,
  fulfill: unused,
  scheduleFulfillment: unused,
  resumeRecovery: unused,
  startRecovery: unused,
  admitProvider: unused,
  admitInternal: unused,
  attachProviderSession: unused,
  recordSessionFailure: unused,
};

test.each([
  ["the provider answers for another order", "synthetic-other-order", "nexi"],
  ["the stored attempt is another provider's", "synthetic-order", "mock"],
] as const)(
  "logs an error when %s, and gives the same answer",
  async (_, answeredOrder, attemptProvider) => {
    const providerOrderId = "synthetic-order";
    const url = () => Effect.succeed("https://workspace.invalid/return");
    const provider = {
      unconfirmedSessionFailureCode: "nexi_hpp_create_unconfirmed",
      prepareSession: () =>
        Effect.succeed({
          providerOrderId,
          create: Effect.succeed({
            providerOrderId: answeredOrder,
            securityToken: personal.token,
            hostedPage: `https://nexi.invalid/${personal.token}`,
          }),
        }),
      lookup: unused,
      verify: unused,
    } satisfies PaymentProviderAdapter;
    submitOutcome = () =>
      makeStartPaymentSession(
        url,
        url
      )({
        kind: "reservation",
        orderId: orderIdSchema.make(orderId),
        amount: attempt.amount,
        locale: "cs-CZ",
        customer: { name: personal.name },
        correlationId: "synthetic",
        admitProvider: () =>
          Effect.succeed({
            ...storedAttempt,
            provider: attemptProvider,
            providerOrderId,
          }),
        beforeAttempt: Effect.void,
      }).pipe(
        Effect.scoped,
        // Only an attempt without a page can meet this one.
        Effect.catchTag("HostedPaymentOrderExistsError", Effect.die),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(PaymentProviders, {
              activeProviders: ["nexi"],
              selectForCustomer: () => Effect.succeed("nexi"),
              forAttempt: () => provider,
            }),
            Layer.succeed(OrderPaymentHandlers, {
              byKind: { reservation: unusedPaymentHandler },
              forOrder: unused,
            })
          )
        )
      );
    const log = capturedCloudLog();
    expect((await submit(log)).result.checkout).toEqual({
      status: "rejected",
      reason: "checkout_failed",
    });
    const problems = log.lines.filter((line) =>
      ["ERROR", "WARNING"].includes(JSON.parse(line).severity)
    );
    expect(problems).toHaveLength(1);
    expect(JSON.parse(problems[0] ?? "").severity).toBe("ERROR");
    expect(problems[0]).toContain('"CheckoutError"');
    expectNothingPersonal(log.lines);
  }
);

test("tells the caller to forget a referral the checkout consumed", async () => {
  expect((await submit()).result.forgetReferral).toBe(false);
  forgetsReferral = true;
  expect((await submit()).result.forgetReferral).toBe(true);
});

test("encodes a changed price for the wire", async () => {
  submitOutcome = () =>
    Effect.succeed({
      status: "pricing_changed" as const,
      freshPayUrl: "/cs-CZ/checkout/pay?payState=fresh",
      freshSummary: Schema.decodeUnknownSync(checkoutSummarySchema)(
        wireSummary
      ),
      changedKeys: Schema.decodeUnknownSync(checkoutSummaryChangedKeysSchema)({
        sectionKeys: [],
        itemKeys: [],
      }),
    });
  const response = await submit();
  const { result } = response;
  expect(result.checkout).toMatchObject({
    status: "pricing_changed",
    changedKeys: { sectionKeys: [], itemKeys: [] },
    freshSummary: wireSummary,
  });
});

const submitWithQueueDown = async () => {
  const attempts: string[] = [];
  const exit = await Effect.runPromiseExit(
    submitReservationRpc(submitInput).pipe(
      Effect.provide(
        Layer.mergeAll(
          caller,
          database,
          onlyReleased(),
          Layer.succeed(QueuePublisher, {
            publish: (publication) =>
              Effect.suspend(() => {
                attempts.push(publication.topic);
                return Effect.fail(
                  new QueueMessageSendError({ topic: publication.topic })
                );
              }),
          })
        )
      )
    )
  );
  return { exit, attempts };
};

test("keeps a saved free booking when its follow-up messages cannot be published", async () => {
  submitOutcome = () =>
    Effect.gen(function* () {
      yield* paidFulfillmentTopic.publish({ orderId });
      yield* latePaymentRecoveryTopic.publish({
        paymentAttemptId: attempt.id,
      });
      return {
        status: "redirect" as const,
        redirectUrl: "/cs-CZ/reservation/status/sample",
        paid: true as const,
      };
    });
  const { exit, attempts } = await submitWithQueueDown();
  expect(exit).toMatchObject({
    _tag: "Success",
    value: { result: { checkout: { status: "redirect", paid: true } } },
  });
  // Each is retried before its scheduled job is left to pick the order up.
  expect(attempts.toSorted()).toEqual([
    ...Array.from({ length: 4 }, () => "workspace-late-payment-recovery"),
    ...Array.from({ length: 4 }, () => "workspace-paid-fulfillment"),
  ]);
});

test("rejects the submission when a message no job sends again cannot be published, and still sends its payment analytics", async () => {
  submitOutcome = () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentStarted({ attempt, timestamp });
      yield* publishFioPollJob({
        accountKey: "synthetic-account",
        deliveryId: "delivery-1",
      });
      return { status: "in_progress" as const };
    });
  const { exit, attempts } = await submitWithQueueDown();
  expect(exit._tag).toBe("Failure");
  expect(sent.map(({ kind }) => kind)).toEqual(["started"]);
  expect(attempts).toEqual(
    Array.from({ length: 4 }, () => "workspace-fio-account-poll")
  );
});

const continueByQr = (
  released: boolean,
  release?: (typeof ContinueReservationPaymentRequest.Type)["release"]
) =>
  Effect.runPromise(
    continueReservationPaymentRpc({
      orderId,
      method: "qr",
      provider: "nexi",
      ...(release && { release }),
      documents: submitInput.documents,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          caller,
          database,
          handlerPublisher,
          released ? onlyReleased("qr_payments") : onlyReleased()
        )
      )
    )
  );

test("sends the event of a payment continued by card and lists none in its answer", async () => {
  resumeOutcome = () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentStarted({ attempt, timestamp });
      return {
        status: "redirect" as const,
        redirectUrl: "https://payment.example.invalid/",
      };
    });

  const { result } = await Effect.runPromise(
    continueReservationPaymentRpc({
      orderId,
      method: "card",
      provider: "nexi",
      documents: submitInput.documents,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          caller,
          database,
          handlerPublisher,
          onlyReleased("qr_payments")
        )
      )
    )
  );

  expect(result).toEqual({
    checkout: {
      status: "redirect",
      redirectUrl: "https://payment.example.invalid/",
    },
    analytics: [],
  });
  expect(sent).toEqual([
    {
      kind: "started",
      paymentAttemptId: attempt.id,
      timestamp: timestamp.toString(),
    },
  ]);
});

const olderWebsiteAnswer = {
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: false,
  referrals: false,
  coworkPasses: false,
  office: false,
  teamTable: false,
  overnight: false,
};

test.each([
  ["without a website's answer", undefined],
  ["against a website's answer", { ...olderWebsiteAnswer, qrPayments: false }],
])(
  "resumes a released QR payment %s, publishing its Fio poll wake",
  async (_name, release) => {
    const { result } = await continueByQr(true, release);
    expect(result).toEqual({
      checkout: { status: "qr_pending" },
      analytics: [],
    });
    expect(published).toEqual([
      {
        topic: "workspace-fio-account-poll",
        message: { accountKey: "synthetic-account", deliveryId: "delivery-1" },
        options: expect.objectContaining({ idempotencyKey: "delivery-1" }),
      },
    ]);
  }
);

test.each([
  ["without a website's answer", undefined],
  ["against a website's answer", { ...olderWebsiteAnswer, qrPayments: true }],
])("denies a withheld QR payment %s", async (_name, release) => {
  const { result } = await continueByQr(false, release);
  expect(result).toEqual({
    checkout: { status: "unavailable" },
    analytics: [],
  });
  expect(published).toEqual([]);
});
