import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { EmailRecipientDomainServiceMock } from "@deskohub/email/backend/recipient-domain.service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import { buildAdvertisedPrice } from "@deskohub/workspace-backend/features/checkout/backend/checkout/advertised-price";
import { WorkspaceTableAssignmentService } from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-assignment.service";
import { prepareWorkspacePayState } from "@deskohub/workspace-backend/features/reservation/backend/reservation-booking.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { CreateCustomerCheckout } from "@deskohub/workspace-customer-api";
import { getCoworkAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-pricing";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceReservations } from "@/db/schema";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { makeCustomerAccountSections } from "@/features/account/backend/customer-account-sections.test-utils";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { openPayStateWithHoldExpiry } from "@/features/checkout/backend/checkout";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { ReservationHoldCleanupScheduleService } from "@/features/checkout/backend/holds";
import {
  affirmedDiscountAdvertisementQuoteCodec,
  discountAdvertisementQuoteCodec,
} from "@/features/discounts";
import { DiscountServiceMock } from "@/features/discounts/discount.service.mock";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { WithheldReferralService } from "@/features/referrals/referral.service.mock";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { ReservationBooking } from "@/features/reservation/backend/reservation-booking.service";
import { ReservationHolds } from "@/features/reservation/backend/reservation-holds.service";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { ReviewAccounts, ReviewSandbox } from "@/features/review-accounts";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { unusedTeamTableHolds } from "@/features/team-table/backend/team-table-services.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  customerApiRequest,
  makeCustomerApiTestServer,
} from "./customer-api.test-utils";
import { CustomerCheckoutOperations } from "./customer-checkout-operations.service";

const database = await createWorkspacePostgresSuiteDatabase("second_place");
afterAll(() => database?.close());

const date = getCurrentWorkspaceDate().add({ days: 1 }).toString();
const contact = {
  name: "Ada Lovelace",
  email: testEmailAddress("second-place"),
  phone: "+420777000111",
};

/** No discounts, so the advertised price is the price. */
const discounts = DiscountServiceMock({
  discoverAdvertisedDiscounts: ({ discountableSubtotal, product }) =>
    Effect.succeed({
      quote: discountAdvertisementQuoteCodec.make({
        product,
        discountableSubtotal,
        discounts: [],
        totalDiscount: { ...discountableSubtotal, value: 0 },
        discountedSubtotal: discountableSubtotal,
      }),
      complete: true,
    }),
  affirmAdvertisement: ({ product, discountableSubtotal }) =>
    Effect.succeed(
      affirmedDiscountAdvertisementQuoteCodec.make({
        product,
        discountableSubtotal,
        discounts: [],
        totalDiscount: { ...discountableSubtotal, value: 0 },
        discountedSubtotal: discountableSubtotal,
      })
    ),
  applyCustomerDiscount: ({ affirmedAdvertisement }) =>
    Effect.succeed({ ...affirmedAdvertisement, advertisedPriceChanged: false }),
});

describe.skipIf(!database)(
  "a second place booked through the customer API",
  () => {
    if (!database) return;
    afterEach(() =>
      database.db.delete(workspaceReservations).pipe(Effect.runPromise)
    );

    /** One signed-in customer, and a shared Open Space table with two seats. */
    const openApp = async () => {
      const dotyposCustomerId = syntheticDotyposCustomerId();
      const accountId = await workspaceFixtures(database.db)
        .customerAccount({ linkedCustomer: dotyposCustomerId })
        .pipe(Effect.runPromise);
      const session = {
        ...testSessionProfile,
        accountId,
        email: reservationCustomerEmailSchema.make(contact.email),
        deletionRequested: false,
      };
      const dotypos = makeInMemoryDotypos({
        tables: [
          {
            _cloudId: "cloud",
            display: true,
            enabled: true,
            id: "open-space",
            name: "Open Space",
            seats: "2",
            tags: ["cowork:open-space"],
          },
        ],
      });
      const currentAccount = Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.succeed(session),
        peek: Effect.succeed({
          kind: "linked" as const,
          session,
          reviewMarker: "absent" as const,
          account: { accountId, dotyposCustomerId },
          autoLinked: false,
        }),
      });
      const reservations = WorkspaceReservationRepository.Default.pipe(
        Layer.provide(database.layer)
      );
      const provider = Layer.succeed(DotyposService, dotypos.service);
      const services = Layer.mergeAll(
        database.layer,
        reservations,
        provider,
        TeamTableReleaseGate.fromDecision(false),
        unusedTeamTableHolds,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        makeCustomerAccountSections({
          session: { accountId },
          activityState: "active",
        }).layer,
        Layer.mergeAll(ReviewAccounts.Default, ReviewSandbox.Default).pipe(
          Layer.provide(database.layer)
        ),
        CheckoutPricingService.Default.pipe(Layer.provide(discounts)),
        // Dates and opening hours are open; seats run out at the table.
        Layer.mock(WorkspaceAvailabilityService, {
          ensureAvailable: () => Effect.void,
        }),
        WorkspaceTableAssignmentService.WithoutPassDayMoves.pipe(
          Layer.provide(Layer.merge(reservations, provider))
        ),
        Layer.mock(ReservationHoldCleanupScheduleService, {
          enqueueCleanup: () => Effect.void,
        }),
        Layer.mock(MarketingConsentLedger, {}),
        Layer.mock(AnalyticsConsentLedger, {
          mirror: () => Effect.succeed(true),
        }),
        currentAccount,
        Layer.mock(CustomerAccountContactService, {
          current: Effect.succeed(contact),
          linkedContact: () =>
            Effect.succeed({ accountId, dotyposCustomerId, ...contact }),
        }),
        EmailRecipientDomainServiceMock({
          check: () => Effect.succeed("accepts_mail" as const),
        }),
        Layer.mock(OfficeReleaseGate, {}),
        WithheldReferralService,
        RememberedReferral.inMemory({}).pipe(
          Layer.provide(
            Layer.mergeAll(
              ReferralReleaseGate.fromDecision(false),
              WithheldReferralService,
              currentAccount
            )
          )
        ),
        recordCheckoutAnalytics().layer,
        TestSealedStateKeys
      );
      const booking = ReservationBooking.Default.pipe(
        Layer.provide(ReservationHolds.Default),
        Layer.provideMerge(services)
      );
      const api = makeCustomerApiTestServer({
        bookingCheckout: {
          operations: Layer.mock(CustomerCheckoutOperations, {
            preparePayState: (input) =>
              prepareWorkspacePayState(input).pipe(Effect.provide(booking)),
            readPayState: (token) =>
              openPayStateWithHoldExpiry(token).pipe(Effect.provide(services)),
            findReservationPeople: () => Effect.succeed(Option.none()),
          }),
          inventory: Layer.succeed(AdvisoryAvailabilityInventory, {
            tables: Effect.succeed([]),
            listActiveReservationsOverlapping: () => Effect.succeed([]),
            listLimitations: () => Effect.succeed([]),
          }),
        },
      });
      const { advertisedPriceToken } = await buildAdvertisedPrice({
        locale: "en-US",
        reservation: getCoworkAdvertisedPriceReservation({
          entryTier: "open-space",
          coffee: false,
          date,
        }),
      }).pipe(Effect.provide(services), Effect.runPromise);

      /** One Continue in the app, which makes a new attempt each time. */
      const newCheckout = (
        sessionId = crypto.randomUUID()
      ): typeof CreateCustomerCheckout.Encoded => ({
        locale: "en-US",
        checkoutSessionId: `session-${sessionId}`,
        checkoutAttemptId: `attempt-${crypto.randomUUID()}`,
        advertisedPriceToken,
        selection: {
          family: "cowork",
          tier: "open-space",
          coffee: false,
          date,
        },
        bookingFor: "self",
        contact,
        billing: { purpose: "personal", invoice: "none" },
      });
      return {
        newCheckout,
        send: async (body: typeof CreateCustomerCheckout.Encoded) => {
          const response = await api.handle(
            customerApiRequest({
              method: "POST",
              path: "/booking/checkouts",
              body,
            })
          );
          return { status: response.status, body: await response.json() };
        },
        setPayment: (id: string, paymentState: "pending" | "paid") =>
          database.pool.query(
            "update workspace_reservations set payment_state = $2, paid_at = $3 where id = $1",
            [id, paymentState, paymentState === "paid" ? new Date() : null]
          ),
        /** What each of the customer's orders came to, oldest first. */
        orders: async () =>
          (
            await database.db
              .select()
              .from(workspaceReservations)
              .where(eq(workspaceReservations.authorAccountId, accountId))
              .orderBy(asc(workspaceReservations.id))
              .pipe(Effect.runPromise)
          ).map((row) => [row.reservationState, row.paymentState]),
      };
    };

    test.each([
      ["pending", "the same checkout session"],
      ["pending", "a new checkout session"],
      ["paid", "the same checkout session"],
      ["paid", "a new checkout session"],
    ] as const)(
      "is booked beside a %s one from %s, until the places run out",
      async (payment, session) => {
        const { newCheckout, orders, send, setPayment } = await openApp();
        const again = () =>
          newCheckout(
            session === "the same checkout session" ? "one-app" : undefined
          );
        const first = await send(again());
        expect(first).toMatchObject({ status: 200, body: { status: "ready" } });
        await setPayment(first.body.orderId, payment);

        const second = await send(again());

        expect(second).toMatchObject({
          status: 200,
          body: { status: "ready" },
        });
        expect(second.body.orderId).not.toBe(first.body.orderId);
        expect(await orders()).toEqual([
          ["held", payment],
          ["held", "not_started"],
        ]);

        // Both seats are taken now, one of them paid for or being paid.
        await setPayment(second.body.orderId, payment);
        expect(await send(again())).toMatchObject({
          status: 409,
          body: {
            _tag: "CustomerSelectionUnavailable",
            reason: "availability_changed",
          },
        });
      }
    );

    test.each(["pending", "paid"] as const)(
      "isn't made by the same attempt coming again, its payment %s",
      async (payment) => {
        const { newCheckout, orders, send, setPayment } = await openApp();
        const checkout = newCheckout();
        const first = await send(checkout);
        await setPayment(first.body.orderId, payment);

        expect(await send(checkout)).toMatchObject({
          status: 409,
          body: {
            _tag: "CustomerSelectionUnavailable",
            reason: "checkout_conflict",
          },
        });
        expect(await orders()).toEqual([["held", payment]]);
      }
    );
  }
);
