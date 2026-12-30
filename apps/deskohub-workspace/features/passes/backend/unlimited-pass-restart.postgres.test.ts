import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  DotyposCustomerSchema,
  type DotyposService,
  DotyposUncertain,
} from "@deskohub/dotypos";
import { NexiContractIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  makeUnlimitedDraftProvider,
  unlimitedPurchaseTestLayer,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase.test-utils";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { eq } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedRenewalAgreements,
} from "@/db/schema";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { OrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { type OrderId, orderIdSchema } from "@/features/order";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "../pass-offer";
import { beginPurchase, purchaseStartDates } from "./customer-pass-purchase";
import {
  payForEntryPack,
  repriceEntryPackPurchase,
} from "./entry-pack-purchase";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";
import { readUnlimitedPassStartDates } from "./unlimited-pass-start-dates";

let database: WorkspacePostgresSuiteDatabase | null;
beforeEach(async () => {
  database = await createWorkspacePostgresSuiteDatabase("unlimited_restart");
});
afterEach(async () => {
  await database?.close();
});

const it = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);
const newOrderId = () => orderIdSchema.make(crypto.randomUUID());
const startIn = (days: number) =>
  plainDateStringSchema.make(
    getCurrentWorkspaceDate().add({ days }).toString()
  );

/** One signed-in buyer; each purchase is a new tab or device. */
const buyerOn = (dotypos: typeof DotyposService.Service) => {
  const accountId = customerAccountIdSchema.make(crypto.randomUUID());
  return {
    accountId,
    services: Layer.mergeAll(
      unlimitedPurchaseTestLayer({
        testDatabase: requireTestDatabase(database),
        accountId,
        email: testEmailAddress(`unlimited-restart-${accountId}`),
        dotypos,
      }),
      passCheckoutTestServices(Effect.succeed(true))
    ),
    signUp: Effect.flatMap(WorkspaceDatabase, ({ db }) =>
      db.insert(customerAccounts).values({ id: accountId })
    ),
  };
};

const begin = (
  startDate: ReturnType<typeof startIn>,
  input: Partial<Parameters<typeof beginPurchase>[0]> = {}
) =>
  beginPurchase({
    orderId: newOrderId(),
    locale: "en-US",
    product: {
      kind: "unlimited",
      selection: { tier: "reserved-desk", startDate },
    },
    ...input,
  });

const statusOf = (orderId: OrderId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    db
      .select({ status: passPurchases.status })
      .from(passPurchases)
      .where(eq(passPurchases.id, orderId))
  ).pipe(Effect.map(([purchase]) => purchase?.status));

const openBookings = (
  provider: ReturnType<typeof makeUnlimitedDraftProvider>
) =>
  [...provider.reservations.values()].filter(({ status }) => status === "NEW");

const deskStarts = (startsOn: ReturnType<typeof startIn>) =>
  purchaseStartDates({ startsOn }).pipe(
    Effect.map((dates) =>
      dates.status === "ready" ? dates.starts["reserved-desk"] : []
    )
  );

const startPayment = Effect.fnUntraced(function* (orderId: OrderId) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const id = paymentAttemptIdSchema.make(crypto.randomUUID());
  yield* transaction(
    db
      .insert(paymentAttempts)
      .values({
        id,
        orderId,
        provider: "mock",
        providerOrderId: `restart-${id}`,
        state: "pending",
        amountValue: 599_000,
        amountExponent: 2,
        currency: "CZK",
      })
      .pipe(
        Effect.andThen(
          db
            .update(orders)
            .set({ paymentState: "pending", activePaymentAttemptId: id })
            .where(eq(orders.id, orderId))
        )
      )
  );
  return id;
});

it.each([
  { desks: ["42", "43"], left: "another desk is free" },
  { desks: ["42"], left: "the abandoned purchase holds the last desk" },
])(
  "restarts an abandoned purchase for the same dates in a new tab at once when $left",
  async ({ desks }) => {
    const provider = makeUnlimitedDraftProvider(desks);
    const buyer = buyerOn(provider.service);
    const startDate = startIn(2);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* buyer.signUp;
        const abandoned = yield* begin(startDate);
        expect(yield* deskStarts(startDate)).toContain(startDate);
        const restarted = yield* begin(startDate);
        expect(restarted.orderId).not.toBe(abandoned.orderId);
        expect(yield* statusOf(abandoned.orderId)).toBe("void");
        expect(yield* statusOf(restarted.orderId)).toBe("pending_payment");
        expect(openBookings(provider)).toHaveLength(unlimitedPassDays);
        // The abandoned tab can't take its places back by repeating its request.
        expect(
          yield* Effect.flip(begin(startDate, { orderId: abandoned.orderId }))
        ).toMatchObject({ _tag: "UnlimitedPassDraftVoided" });
        expect(yield* statusOf(restarted.orderId)).toBe("pending_payment");
      }).pipe(Effect.provide(buyer.services))
    );
  }
);

const paymentTouched = () => Effect.die("The refusal must come first");

/** Fails a test that gets as far as taking a payment. */
const untouchedPaymentHandler = {
  load: paymentTouched,
  markPaid: paymentTouched,
  markTerminal: paymentTouched,
  fulfill: paymentTouched,
  scheduleFulfillment: paymentTouched,
  resumeRecovery: paymentTouched,
  startRecovery: paymentTouched,
  admitProvider: paymentTouched,
  admitInternal: paymentTouched,
  attachProviderSession: paymentTouched,
  recordSessionFailure: paymentTouched,
};

it("says a newer purchase replaced the one the buyer tries to pay or reprice", async () => {
  const provider = makeUnlimitedDraftProvider(["42", "43"]);
  const buyer = buyerOn(provider.service);
  const startDate = startIn(2);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      const abandoned = yield* begin(startDate);
      yield* begin(startDate);
      const input = {
        orderId: abandoned.orderId,
        productKind: "unlimited",
        displayedPriceFingerprint: abandoned.price.fingerprint,
      } as const;
      const paying = payForEntryPack({
        ...input,
        accepted: true,
        acceptedDocuments: [],
      }).pipe(Effect.asVoid);
      const repricing = repriceEntryPackPurchase(input).pipe(Effect.asVoid);
      for (const checkout of [paying, repricing]) {
        expect(yield* Effect.flip(checkout)).toMatchObject({
          _tag: "EntryPackPurchaseError",
          reason: "holds-unavailable",
          replacedByNewerPurchase: true,
        });
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            OrderPaymentHandlers,
            OrderPaymentHandlers.make(
              { "pass-purchase": untouchedPaymentHandler },
              () => Effect.succeed("pass-purchase")
            )
          ),
          Layer.mock(CheckoutAnalytics, {}),
          Layer.mock(LatePaymentVerificationService, {}),
          Layer.mock(LegalEvidenceEventRepository, {})
        ).pipe(Layer.provideMerge(buyer.services))
      )
    )
  );
});

it("frees the abandoned dates for other customers when the buyer picks different ones", async () => {
  const provider = makeUnlimitedDraftProvider();
  const buyer = buyerOn(provider.service);
  const other = buyerOn(provider.service);
  const startDate = startIn(2);
  const laterDate = startIn(40);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      yield* Effect.provide(other.signUp, other.services);
      const abandoned = yield* begin(startDate);
      // Only the buyer sees the held dates as free, signed in or not.
      expect(
        yield* Effect.provide(deskStarts(startDate), other.services)
      ).not.toContain(startDate);
      const anonymous = yield* readUnlimitedPassStartDates({
        startsOn: startDate,
      });
      expect(
        anonymous.status === "ready" && anonymous.starts["reserved-desk"]
      ).not.toContain(startDate);
      // Another customer can neither take the held desk nor end the purchase.
      expect(
        yield* Effect.flip(
          Effect.provide(
            begin(startDate, { supersedeOrderId: abandoned.orderId }),
            other.services
          )
        )
      ).toMatchObject({ _tag: "UnlimitedPassCapacityUnavailable" });
      expect(yield* statusOf(abandoned.orderId)).toBe("pending_payment");

      const restarted = yield* begin(laterDate);
      expect(yield* statusOf(abandoned.orderId)).toBe("void");
      const taken = yield* Effect.provide(begin(startDate), other.services);
      expect(yield* statusOf(taken.orderId)).toBe("pending_payment");
      expect(yield* statusOf(restarted.orderId)).toBe("pending_payment");
      expect(openBookings(provider)).toHaveLength(2 * unlimitedPassDays);
    }).pipe(Effect.provide(buyer.services))
  );
});

it("keeps one unfinished purchase when two devices start at the same time", async () => {
  const provider = makeUnlimitedDraftProvider(["42", "43"]);
  const buyer = buyerOn(provider.service);
  const startDate = startIn(2);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      yield* begin(startDate);
      const orderIds = [newOrderId(), newOrderId()];
      const results = yield* Effect.all(
        orderIds.map((orderId) => Effect.result(begin(startDate, { orderId }))),
        { concurrency: "unbounded" }
      );
      const { db } = yield* WorkspaceDatabase;
      const open = yield* db
        .select({ id: passPurchases.id })
        .from(passPurchases)
        .where(eq(passPurchases.status, "pending_payment"));
      expect(open).toHaveLength(1);
      const [survivor] = open;
      const survived = survivor && results[orderIds.indexOf(survivor.id)];
      expect(survived && Result.isSuccess(survived)).toBe(true);
      expect(openBookings(provider)).toHaveLength(unlimitedPassDays);
    }).pipe(Effect.provide(buyer.services))
  );
});

it("refuses the first request when it arrives after its replacement", async () => {
  const provider = makeUnlimitedDraftProvider();
  const buyer = buyerOn(provider.service);
  const startDate = startIn(2);
  const delayed = newOrderId();
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      const replacement = yield* begin(startDate, {
        supersedeOrderId: delayed,
      });
      expect(
        yield* Effect.flip(begin(startDate, { orderId: delayed }))
      ).toMatchObject({ _tag: "UnlimitedPassDraftVoided" });
      expect(yield* statusOf(delayed)).toBeUndefined();
      expect(yield* statusOf(replacement.orderId)).toBe("pending_payment");
      expect(openBookings(provider)).toHaveLength(unlimitedPassDays);
    }).pipe(Effect.provide(buyer.services))
  );
});

it("sends the buyer to the purchase already being paid instead of starting a second one", async () => {
  const provider = makeUnlimitedDraftProvider(["42", "43"]);
  const buyer = buyerOn(provider.service);
  const startDate = startIn(2);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      const paying = yield* begin(startDate);
      yield* startPayment(paying.orderId);
      const second = newOrderId();
      expect(
        yield* Effect.flip(begin(startDate, { orderId: second }))
      ).toMatchObject({
        _tag: "EntryPackPurchaseError",
        reason: "payment-in-progress",
        orderId: paying.orderId,
      });
      expect(yield* statusOf(second)).toBeUndefined();

      // A purchase for later dates starts, and the payment keeps its places.
      const later = yield* begin(startIn(40));
      expect(yield* statusOf(paying.orderId)).toBe("pending_payment");
      expect(yield* statusOf(later.orderId)).toBe("pending_payment");
      expect(openBookings(provider)).toHaveLength(2 * unlimitedPassDays);
    }).pipe(Effect.provide(buyer.services))
  );
});

it("leaves a purchase made by a running renewal alone", async () => {
  const provider = makeUnlimitedDraftProvider(["42", "43"]);
  const buyer = buyerOn(provider.service);
  const startDate = startIn(2);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      const { db } = yield* WorkspaceDatabase;
      const source = yield* begin(startIn(35));
      const paymentAttemptId = yield* startPayment(source.orderId);
      const renewal = yield* begin(startDate);
      yield* db.insert(unlimitedRenewalAgreements).values({
        id: "running-renewal",
        accountId: buyer.accountId,
        acceptedAttemptId: paymentAttemptId,
        providerContractId: NexiContractIdSchema.make("ursynthetic"),
        renewalOrderId: renewal.orderId,
        nextRenewalOn: startDate,
        amountValue: 599_000,
        amountExponent: 2,
        currency: "CZK",
        termsPath: "/terms",
        termsHash: "a".repeat(64),
        quoteFingerprint: "b".repeat(64),
        acceptedAt: Temporal.Now.instant(),
      });
      yield* db
        .update(passPurchases)
        .set({ renewalAgreementId: "running-renewal" })
        .where(eq(passPurchases.id, renewal.orderId));
      expect(yield* Effect.flip(begin(startDate))).toMatchObject({
        reason: "purchase-conflict",
      });
      const later = yield* begin(startIn(70), {
        supersedeOrderId: renewal.orderId,
      });
      expect(yield* statusOf(renewal.orderId)).toBe("pending_payment");
      expect(yield* statusOf(later.orderId)).toBe("pending_payment");
    }).pipe(Effect.provide(buyer.services))
  );
});

it("keeps a desk counted while Dotypos can't say whether it was booked", async () => {
  const provider = makeUnlimitedDraftProvider();
  const startDate = startIn(2);
  let lost = false;
  const buyer = buyerOn({
    ...provider.service,
    // The booking request leaves, and nothing shows whether it was accepted.
    createReservation: (input) => {
      if (lost) return provider.service.createReservation(input);
      lost = true;
      return Effect.fail(
        new DotyposUncertain({
          operation: "createReservation",
          reason: "timeout",
        })
      );
    },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      expect(yield* Effect.flip(begin(startDate))).toMatchObject({
        _tag: "DotyposUncertain",
      });
      const restart = yield* Effect.flip(begin(startDate));
      expect(restart).toMatchObject({
        _tag: "UnlimitedPassCapacityUnavailable",
      });
      expect(openBookings(provider)).toHaveLength(0);
    }).pipe(Effect.provide(buyer.services))
  );
});

it("restarts a gift for the same recipient at once", async () => {
  const provider = makeUnlimitedDraftProvider();
  const recipient = Schema.decodeUnknownSync(DotyposCustomerSchema)({
    id: "456",
    _cloudId: "1",
    email: testEmailAddress("unlimited-restart-gift"),
    firstName: "Synthetic",
    points: "0",
    flags: "0",
    display: true,
    deleted: false,
  });
  const buyer = buyerOn({
    ...provider.service,
    findCustomer: () =>
      Effect.succeed({
        _tag: "Matched",
        customer: recipient,
        matches: [recipient],
      }),
  });
  const startDate = startIn(2);
  const gift = {
    holderEmail: testEmailAddress("unlimited-restart-gift"),
    recipientName: "Synthetic Recipient",
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* buyer.signUp;
      const abandoned = yield* begin(startDate, gift);
      const restarted = yield* begin(startDate, gift);
      expect(yield* statusOf(abandoned.orderId)).toBe("void");
      expect(yield* statusOf(restarted.orderId)).toBe("pending_payment");
      expect(openBookings(provider)).toHaveLength(unlimitedPassDays);
    }).pipe(Effect.provide(buyer.services))
  );
});
