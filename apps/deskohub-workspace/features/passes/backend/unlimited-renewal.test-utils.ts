import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email";
import {
  ExternalAPIError,
  NetworkError,
  NexiContractIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerDotyposAdapter } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { publishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { makeEntryPackOrderPaymentHandler } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-order-payment-handler";
import { makePassPurchaseFulfillment } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-fulfillment";
import {
  reconcilePassPurchases,
  reconcileUnlimitedPassReleases,
} from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { readUnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal";
import { cancelSessionUnlimitedAutoRenewal } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management";
import { runUnlimitedAutoRenewalReminders } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-reminders";
import { listUnlimitedAutoRenewals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import { runUnlimitedRenewalFailureNotices } from "@deskohub/workspace-backend/features/passes/backend/unlimited-renewal-failure-notices";
import { runScheduledUnlimitedRenewals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-scheduled-renewals";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { asc, eq } from "drizzle-orm";
import { Clock, Duration, Effect, Layer, References, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
} from "@/db/schema";
import { authUser } from "@/db/schema/auth";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { signedInAuthentication } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  accountingSnapshotKeyIdSchema,
  workspaceAccountingSupplier,
} from "@/features/accounting/accounting-document-snapshot";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { OrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import {
  PaymentProviderError,
  PaymentProviders,
} from "@/features/checkout/backend/payment/payment-provider";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order";
import { currencyCZK } from "@/shared/money/currencies";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "../pass-offer";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";
import { settlePassPurchase } from "./entry-pack-settlement";
import { recordUnlimitedRenewalAgreement } from "./unlimited-auto-renewal-ledger";
import {
  confirmUnlimitedPassDays,
  createUnlimitedPassHolds,
} from "./unlimited-pass-holds";
import {
  recordUnlimitedPassOrder,
  requireUnlimitedPassWindow,
} from "./unlimited-pass-orders";

const customerId = DotyposCustomerIdSchema.make("901234");
const tableId = DotyposTableIdSchema.make("42");
const contractId = NexiContractIdSchema.make("ursynthetic");
const price = currencyCZK(599_000);
const table = Schema.decodeUnknownSync(DotyposTableSchema)({
  id: tableId,
  _cloudId: "1",
  display: true,
  enabled: true,
  name: "Synthetic desk 7",
  seats: "1",
  tags: ["cowork:reserved-desk"],
});

/** What the synthetic Dotypos, Nexi and mail server do next. A test changes it between runs. */
type RenewalWorld = {
  /** Dotypos reads and booking confirmations fail, as in an outage. */
  dotyposDown: boolean;
  /** Creating bookings fails after this many more succeed. */
  bookingsBeforeFailure: number | undefined;
  /** Runs before each booking is created. */
  onBooking: Effect.Effect<void> | undefined;
  /** Runs once Dotypos has confirmed a day, before Workspace hears back. */
  onDayConfirmed: Effect.Effect<void> | undefined;
  /** What Nexi says about a submitted order. */
  nexi: "paid" | "declined" | "unreachable" | "unknown-order" | "empty";
  /** The charge request itself never reaches Nexi. */
  chargeLost: boolean;
  /** Runs once Nexi has the charge, before Workspace hears back. */
  onCharge: Effect.Effect<void> | undefined;
  mailDown: boolean;
  /** Runs once the mail server has an email, before Workspace hears back. */
  onMail: Effect.Effect<void> | undefined;
  salesOpen: boolean;
};

const plainDate = (day: Temporal.PlainDate) =>
  plainDateStringSchema.make(day.toString());

/** Midnight in Prague on `day`, plus `offset`. */
const pragueMidnight = (
  day: PlainDate,
  offset: Temporal.DurationLike = { hours: 0 }
) =>
  Temporal.PlainDate.from(day)
    .toZonedDateTime("Europe/Prague")
    .add(offset)
    .toInstant();

/**
 * One customer with a paid Unlimited pass that renews automatically, on a
 * database of its own, with the clock and every provider under the test's
 * control. `firstDay` is the pass's first day.
 */
export const openRenewalScenario = async (firstDay = "2034-01-02") => {
  const suite = requireTestDatabase(
    await createWorkspacePostgresSuiteDatabase("unlimited_renewal")
  );
  const world: RenewalWorld = {
    dotyposDown: false,
    bookingsBeforeFailure: undefined,
    onBooking: undefined,
    onDayConfirmed: undefined,
    nexi: "paid",
    chargeLost: false,
    onCharge: undefined,
    mailDown: false,
    onMail: undefined,
    salesOpen: true,
  };
  let now = Temporal.Instant.from(`${firstDay}T10:00:00Z`).subtract({
    hours: 24,
  });
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now.epochMilliseconds,
    currentTimeMillis: Effect.sync(() => now.epochMilliseconds),
    currentTimeNanosUnsafe: () => now.epochNanoseconds,
    currentTimeNanos: Effect.sync(() => now.epochNanoseconds),
    monotonicTimeNanosUnsafe: () => now.epochNanoseconds,
    monotonicTimeNanos: Effect.sync(() => now.epochNanoseconds),
    // Retry pauses pass at once. Time limits never run out by themselves.
    sleep: (duration) =>
      Duration.toMillis(duration) >= 30_000 ? Effect.never : Effect.void,
  };

  const inMemory = makeInMemoryDotypos({ tables: [table] });
  const outage = (operation: DotyposUnavailable["operation"]) =>
    new DotyposUnavailable({ operation, reason: "server" });
  const whenUp = <A, E, R>(
    operation: DotyposUnavailable["operation"],
    effect: Effect.Effect<A, E, R>
  ) =>
    Effect.suspend(
      (): Effect.Effect<A, E | DotyposUnavailable, R> =>
        world.dotyposDown ? Effect.fail(outage(operation)) : effect
    );
  /** The booking each confirmation named, in the order Dotypos got them. */
  const confirmedDays: string[] = [];
  const dotypos = {
    ...inMemory.service,
    getTables: () => whenUp("getTables", inMemory.service.getTables()),
    listReservations: (...args) =>
      whenUp("listReservations", inMemory.service.listReservations(...args)),
    getReservationsByIds: (...args) =>
      whenUp(
        "getReservationsByIds",
        inMemory.service.getReservationsByIds(...args)
      ),
    setReservationStatusIf: (...args) =>
      whenUp(
        "setReservationStatusIf",
        inMemory.service.setReservationStatusIf(...args).pipe(
          Effect.tap(() => {
            const [{ reservationId, status }] = args;
            if (status !== "CONFIRMED") return Effect.void;
            confirmedDays.push(reservationId);
            return world.onDayConfirmed ?? Effect.void;
          })
        )
      ),
    createReservation: (...args) =>
      Effect.suspend(() => {
        if (world.bookingsBeforeFailure === 0)
          return Effect.fail(outage("createReservation"));
        if (world.bookingsBeforeFailure !== undefined)
          world.bookingsBeforeFailure--;
        return (world.onBooking ?? Effect.void).pipe(
          Effect.andThen(inMemory.service.createReservation(...args))
        );
      }),
  } satisfies typeof DotyposService.Service;

  /** When a charge already written off was checked again. */
  const checks: Temporal.Instant[] = [];
  const charges: { orderId: string; amount: string; currency: string }[] = [];
  const gateway = Layer.mock(NexiService, {
    listCustomerContracts: () =>
      Effect.succeed([{ contractId, contractType: "MIT_SCHEDULED" }]),
    createMerchantInitiatedPayment: ({ orderId, amount }) =>
      Effect.gen(function* () {
        charges.push({ orderId, ...amount });
        // Postgres stamps new rows with the real time, not the scenario's.
        yield* Effect.flatMap(WorkspaceDatabase, ({ db }) =>
          db
            .update(paymentAttempts)
            .set({ createdAt: now })
            .where(eq(paymentAttempts.providerOrderId, orderId))
        ).pipe(Effect.provide(suite.layer), Effect.orDie);
        yield* world.onCharge ?? Effect.void;
        if (world.chargeLost)
          return yield* new NetworkError({ message: "synthetic lost request" });
        return { status: "submitted" as const, orderId };
      }),
    getOrder: ({ orderId }) =>
      Effect.gen(function* () {
        const charge = charges.find((sent) => sent.orderId === orderId);
        if (world.nexi === "unreachable" || !charge)
          return yield* new NetworkError({ message: "synthetic outage" });
        if (world.nexi === "unknown-order")
          return yield* new ExternalAPIError({
            service: "Nexi",
            operation: "Get order",
            statusCode: 404,
          });
        const { amount, currency } = charge;
        const paid = world.nexi === "paid";
        return {
          orderId,
          reportedStatus: { orderId, capturedAmount: paid ? amount : "0" },
          amount,
          currency,
          capturedAmount: paid ? amount : "0",
          operations:
            world.nexi === "empty"
              ? []
              : [
                  {
                    orderId,
                    operationType: "AUTHORIZATION",
                    operationResult: paid ? "EXECUTED" : "DECLINED",
                    amount,
                    currency,
                  },
                ],
        };
      }),
  });

  const sent: EmailMessage[] = [];
  const mail = Layer.mergeAll(
    Layer.mock(EmailConfigTag, {
      defaultFrom: { email: testEmailAddress("pass-sender") },
    }),
    Layer.mock(EmailServiceTag, {
      send: (message) =>
        Effect.suspend(() => {
          if (world.mailDown)
            return Effect.fail(new EmailServiceError("synthetic mail outage"));
          sent.push(message);
          return Effect.as(world.onMail ?? Effect.void, {
            id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
            status: "sent" as const,
            provider: "fixture",
            timestamp: new Date(now.epochMilliseconds),
          });
        }),
    })
  );

  const key = {
    id: accountingSnapshotKeyIdSchema.make("RENEWAL_TEST"),
    secret: crypto.randomUUID(),
  };
  const accounting = testAccountingStorage(
    suite.layer,
    Layer.succeed(AccountingSnapshotKeyService, {
      getActive: Effect.succeed(key),
      getById: () => Effect.succeed(key),
    })
  );
  const lock = WorkspaceDatabaseAdvisoryLock.makeLayer(suite.databasePool);
  const accountId = customerAccountIdSchema.make(crypto.randomUUID());
  const email = testEmailAddress("delivered+renewal-agreement");
  const sections = CustomerAccountSections.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Default.pipe(Layer.provide(suite.layer)),
        lock,
        signedInAuthentication(accountId)
      )
    )
  );
  const analytics = recordCheckoutAnalytics();
  const services = Layer.mergeAll(
    suite.layer,
    lock,
    accounting,
    mail,
    gateway,
    sections,
    analytics.layer,
    signedInAuthentication(accountId),
    publishedPaymentDocuments(
      CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(true)
    ),
    Layer.succeed(DotyposService, dotypos),
    WorkspaceReservationRepository.Default.pipe(Layer.provide(suite.layer)),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
      listLimitations: () => Effect.succeed([]),
    }),
    Layer.mock(InvoiceRepository, {
      issueEntryPack: () => Effect.succeed(null),
    }),
    Layer.mock(InvoiceEmailDeliveryService, {}),
    Layer.mock(InvoiceEmailDeliveryRepository, {}),
    Layer.mock(CustomerDotyposAdapter, {
      readCustomerProfile: () =>
        Effect.succeed({
          firstName: "Synthetic",
          lastName: "Buyer",
          phone: null,
          billing: null,
        }),
    }),
    Layer.mock(PaymentProviders, {
      activeProviders: ["nexi"],
      forAttempt: () => ({
        unconfirmedSessionFailureCode: "nexi_unused",
        prepareSession: () => Effect.die("A renewal has no payment page"),
        lookup: () => Effect.die("A renewal is checked by its outcome"),
        verify: () =>
          Effect.suspend(() => {
            checks.push(now);
            if (world.nexi === "unreachable" || world.nexi === "unknown-order")
              return Effect.fail(
                new PaymentProviderError({ message: "synthetic outage" })
              );
            const paid = world.nexi === "paid";
            return Effect.succeed({
              status: paid ? ("success" as const) : ("pending" as const),
              mismatches: [],
              hasActivity: paid,
              mayHoldMoney: paid,
            });
          }),
      }),
    }),
    Layer.mock(PaymentRefundService, {}),
    Layer.mock(ProviderPaymentFinalizationService, {})
  );
  const orderPayments = Layer.effect(
    OrderPaymentHandlers,
    makePassPurchaseFulfillment.pipe(
      Effect.flatMap(makeEntryPackOrderPaymentHandler),
      Effect.map((handler) =>
        OrderPaymentHandlers.make({ "pass-purchase": handler }, () =>
          Effect.succeed("pass-purchase")
        )
      )
    )
  ).pipe(Layer.provide(services));
  const runtime = Layer.merge(services, orderPayments);
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof runtime>>
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(runtime),
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(References.MinimumLogLevel, "Warn")
      )
    );

  const at = (instant: Temporal.Instant) => {
    now = instant;
  };

  /** An Unlimited order whose payment Nexi has confirmed. */
  const orderPaidPass = Effect.fn("orderPaidPass")(function* (
    startDate: PlainDate,
    autoRenew: boolean
  ) {
    const { db, transaction } = yield* WorkspaceDatabase;
    const start = Temporal.PlainDate.from(startDate);
    const party = { accountId, customerId };
    const product = { kind: "unlimited", tier: "reserved-desk" } as const;
    const quote = {
      product,
      discountableSubtotal: price,
      discountedSubtotal: price,
      totalDiscount: currencyCZK(0),
      discounts: [],
    };
    const orderId = orderIdSchema.make(crypto.randomUUID());
    const purchase = yield* transaction(
      requireUnlimitedPassWindow({
        orderId,
        holderAccountId: accountId,
        validFrom: startDate,
        validUntil: plainDate(start.add({ days: unlimitedPassDays })),
      }).pipe(
        Effect.andThen(
          recordUnlimitedPassOrder({
            orderId,
            locale: "en-US",
            ...(autoRenew && { autoRenew: true as const }),
            buyer: party,
            holder: party,
            createdAt: now,
            selection: { startDate: plainDate(start), tier: "reserved-desk" },
            quote,
            days: Array.from({ length: unlimitedPassDays }, (_, offset) => ({
              serviceDate: plainDate(start.add({ days: offset })),
              tableId,
            })),
          })
        )
      )
    );
    const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
    yield* db.insert(paymentAttempts).values({
      id: attemptId,
      orderId: purchase.id,
      provider: "nexi",
      providerOrderId: attemptId,
      state: "paid",
      amountValue: price.value,
      amountExponent: 2,
      currency: "CZK",
      updatedAt: now,
    });
    yield* transaction(
      Effect.flatMap(AccountingDocumentSnapshots, (snapshots) =>
        snapshots.recordPassPurchase({
          paymentAttemptId: attemptId,
          orderId: purchase.id,
          dotyposCustomerId: customerId,
          locale: purchase.locale,
          amount: price,
          snapshot: {
            orderId: purchase.id,
            dotyposCustomerId: customerId,
            locale: purchase.locale,
            supplier: workspaceAccountingSupplier,
            buyer: { kind: "person", legalName: "Synthetic Buyer" },
            billing: defaultReservationBillingSelection,
            delivery: { email },
            product,
            serviceDate: purchase.validFrom,
            quote,
          },
        })
      )
    );
    return { purchase, attemptId };
  });
  type PaidPass = Effect.Success<ReturnType<typeof orderPaidPass>>;

  /** Saves the payment and holds the days, and delivers nothing yet. */
  const payForHeldDays = Effect.fn("payForHeldDays")(function* ({
    purchase,
    attemptId,
  }: PaidPass) {
    const { db } = yield* WorkspaceDatabase;
    yield* createUnlimitedPassHolds(purchase);
    yield* db
      .update(orders)
      .set({
        paymentState: "paid",
        activePaymentAttemptId: attemptId,
        paidAt: now,
      })
      .where(eq(orders.id, purchase.id));
    yield* settlePassPurchase(purchase.id);
  });

  const activatePass = Effect.fn("activatePass")(function* (paid: PaidPass) {
    const { purchase, attemptId } = paid;
    yield* payForHeldDays(paid);
    yield* confirmUnlimitedPassDays(purchase);
    const active = yield* settlePassPurchase(purchase.id, attemptId);
    if (!active) throw new Error("The pass did not activate");
    return active;
  });

  const source = await run(
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      yield* db
        .insert(customerAccounts)
        .values({ id: accountId, dotyposCustomerId: customerId });
      yield* db.insert(authUser).values({
        id: accountId,
        email,
        name: "Synthetic Buyer",
        emailVerified: true,
      });
      const paid = yield* orderPaidPass(
        plainDate(Temporal.PlainDate.from(firstDay)),
        true
      );
      const { purchase, attemptId } = paid;
      const disclosure = yield* readUnlimitedAutoRenewalDisclosure(purchase);
      if (!disclosure) throw new Error("Missing renewal disclosure");
      yield* transaction(
        recordUnlimitedRenewalAgreement({
          accountId,
          paymentAttemptId: attemptId,
          disclosure,
          quoteFingerprint: "a".repeat(64),
          acceptedAt: now,
          providerContractId: contractId,
        })
      );
      return yield* activatePass(paid);
    })
  );

  /** One ten-minute scheduler run at `instant`, with the notices it sends. */
  const tick = (instant: Temporal.Instant) => {
    at(instant);
    const input = { now: instant, limit: 15 };
    return run(
      runScheduledUnlimitedRenewals({
        ...input,
        salesOpen: world.salesOpen,
      }).pipe(
        Effect.andThen(runUnlimitedRenewalFailureNotices(input)),
        Effect.andThen(
          runUnlimitedAutoRenewalReminders(input).pipe(
            Effect.provide(
              CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(
                world.salesOpen
              )
            )
          )
        )
      )
    );
  };

  return {
    accountId,
    analytics,
    charges,
    checks,
    confirmedDays,
    email,
    run,
    sent,
    source,
    suite,
    tableId,
    world,
    at,
    tick,
    midnight: pragueMidnight,
    /** Sends the reminder a charge on `renewalOn` needs. */
    remind: (renewalOn: PlainDate) =>
      tick(
        pragueMidnight(
          plainDate(Temporal.PlainDate.from(renewalOn).subtract({ days: 7 })),
          { hours: 9 }
        )
      ),
    /** The pass reconciliation of a scheduler run. */
    reconcile: (instant: Temporal.Instant) => {
      at(instant);
      const input = { now: instant, limit: 15 };
      return run(
        reconcilePassPurchases(input).pipe(
          Effect.andThen(reconcileUnlimitedPassReleases(input))
        )
      );
    },
    /** The customer buys and pays for a pass from `startDate`, without renewal. */
    buy: (startDate: PlainDate) =>
      run(Effect.flatMap(orderPaidPass(startDate, false), activatePass)),
    /** The same, stopped once the payment is saved and nothing is delivered. */
    buyUndelivered: (startDate: PlainDate) =>
      run(
        Effect.flatMap(orderPaidPass(startDate, false), (paid) =>
          Effect.as(payForHeldDays(paid), paid.purchase.id)
        )
      ),
    /** One process delivering a paid pass over connections of its own. */
    deliver: (orderId: OrderId) =>
      run(
        Effect.exit(
          Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
            fulfill(orderId)
          )
        )
      ),
    stop: (orderId: OrderId) => run(cancelSessionUnlimitedAutoRenewal(orderId)),
    renewals: () => run(listUnlimitedAutoRenewals(accountId)),
    /** The customer's passes, oldest period first. */
    passes: () =>
      run(
        Effect.flatMap(WorkspaceDatabase, ({ db }) =>
          db
            .select({
              id: passPurchases.id,
              status: passPurchases.status,
              validFrom: passPurchases.validFrom,
              validUntil: passPurchases.validUntil,
              paymentState: orders.paymentState,
            })
            .from(passPurchases)
            .innerJoin(orders, eq(orders.id, passPurchases.id))
            .orderBy(asc(passPurchases.validFrom), asc(passPurchases.createdAt))
        )
      ),
    close: () => suite.close(),
  };
};

export type RenewalScenario = Awaited<ReturnType<typeof openRenewalScenario>>;
