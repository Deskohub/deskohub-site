import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CheckoutPricingService } from "../checkout/backend/checkout/checkout-pricing.service";
import { CheckoutReferralService } from "../checkout/backend/checkout/checkout-referral.service";
import { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { ReferralService } from "../referrals/referral.service";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { ReservationBooking } from "../reservation/backend/reservation-booking.service";
import { reservationErrorMessage } from "../reservation/backend/reservation-messages";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import {
  type CustomerCheckoutHostLayers,
  CustomerCheckoutOperations,
  customerCheckoutOperationsLayer,
} from "./customer-checkout-operations.service";
import { CustomerReferralUpdates } from "./customer-referral-updates";

const syntheticPayStateKeys = `k1:${Buffer.alloc(32, 9).toString("base64url")}`;
const accountId = customerAccountIdSchema.make("acct-ops-test");
const accountEmail = testEmailAddress("ops-test");
const customerId = DotyposCustomerIdSchema.make("cust-ops-test");
const orderId = workspaceReservationIdSchema.make(
  "01960000-0000-7000-8000-000000001880"
);

const configLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    CHECKOUT_PAY_STATE_KEYS: syntheticPayStateKeys,
  })
);

const makeRequestLayers = (
  auth: CustomerAuthentication["Service"],
  referralCode?: string
) =>
  Layer.mergeAll(
    Layer.succeed(CustomerAuthentication, auth),
    Layer.mock(QueuePublisher, {}),
    CustomerReferralUpdates.fromClient(referralCode),
    ReferralReleaseGate.fromDecision(true),
    OfficeReleaseGate.fromDecision(false),
    OvernightStayReleaseGate.fromDecision(false),
    TeamTableReleaseGate.fromDecision(false)
  );

describe("customerCheckoutOperationsLayer", () => {
  test("provides the host's account services wired to the request's authentication for preparation and referral settlement", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    let sectionAccountId: string | null | undefined;
    let standingKind: string | undefined;
    let contactEmail: string | null | undefined;
    let settlementPeeks = 0;

    const host: CustomerCheckoutHostLayers = {
      reservationBooking: Layer.succeed(ReservationBooking, {
        book: (submission) =>
          Effect.gen(function* () {
            const sections = yield* CustomerAccountSections;
            const current = yield* CurrentCustomerAccount;
            const contacts = yield* CustomerAccountContactService;
            sectionAccountId = yield* sections.currentAccountId;
            const standing = yield* current.peek;
            standingKind = standing.kind;
            const contact = yield* contacts.current;
            contactEmail = contact?.email ?? null;
            return {
              status: "error" as const,
              message: reservationErrorMessage(submission.locale),
            };
          }),
      }),
      referrals: Layer.mock(ReferralService, {
        hasSettledReferral: () => Effect.succeed(true),
      }),
      pricing: Layer.mock(CheckoutPricingService, {}),
      checkoutReferral: Layer.mock(CheckoutReferralService, {}),
      payableCheckout: Layer.mock(PayableCheckout, {}),
      reservations: WorkspaceReservationRepository.Default.pipe(
        Layer.provide(database.layer)
      ),
      database: database.layer,
      account: {
        sections: Layer.effect(
          CustomerAccountSections,
          Effect.map(CustomerAuthentication, (auth) => ({
            currentAccountId: auth.currentUser.pipe(
              Effect.map((session) => session?.accountId ?? null)
            ),
            withActiveAccount: () => Effect.die("unused"),
            withOptionalAccount: () => Effect.die("unused"),
            withCustomerEmail: () => Effect.die("unused"),
          }))
        ),
        currentAccount: Layer.effect(
          CurrentCustomerAccount,
          Effect.map(CustomerAuthentication, (auth) => ({
            peek: auth.currentUser.pipe(
              Effect.map((session) => {
                settlementPeeks += 1;
                return session
                  ? {
                      kind: "linked" as const,
                      account: {
                        accountId: session.accountId,
                        dotyposCustomerId: customerId,
                      },
                      autoLinked: false,
                      session,
                      reviewMarker: "absent" as const,
                    }
                  : { kind: "signed-out" as const };
              })
            ),
            resolve: Effect.die("unused"),
            requireActive: Effect.die("unused"),
          }))
        ),
        contact: Layer.effect(
          CustomerAccountContactService,
          Effect.map(CustomerAuthentication, (auth) => ({
            linkedContact: () => Effect.die("unused"),
            completeProfile: () => Effect.die("unused"),
            current: auth.currentUser.pipe(
              Effect.map((session) =>
                session
                  ? {
                      accountId: session.accountId,
                      name: "Ada Lovelace",
                      email: session.email,
                      phone: null,
                    }
                  : null
              )
            ),
          }))
        ),
      },
    };

    const requestLayers = makeRequestLayers(
      {
        currentUser: Effect.succeed({
          accountId,
          email: accountEmail,
          displayName: "Ada Lovelace",
          emailVerified: true,
          deletionRequested: false,
          accountCreatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
          accountUpdatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
        }),
      },
      "REF1878"
    );

    const { prepared, reservationPeople } = await Effect.runPromise(
      Effect.gen(function* () {
        const operations = yield* CustomerCheckoutOperations;
        const prepared = yield* operations.preparePayState({
          locale: "en-US",
          checkoutSessionId: checkoutSessionIdSchema.make("sess-ops-test"),
          checkoutAttemptId: checkoutAttemptIdSchema.make("att-ops-test"),
          advertisedPriceToken: "unused",
          customer: "account",
          reservation: {
            kind: "cowork",
            entryTier: "open-space",
            coffee: false,
            date: plainDateStringSchema.make("2027-02-01"),
            name: "Ada Lovelace",
            email: accountEmail,
            phone: "+420777123456",
            billing: { purpose: "personal", invoice: "none" },
          },
        });
        yield* operations.forgetReferralIfSettled({
          kind: "order",
          paid: true,
          bookedCustomerId: customerId,
        });
        const reservationPeople =
          yield* operations.findReservationPeople(orderId);
        return { prepared, reservationPeople };
      }).pipe(
        Effect.provide(
          Layer.merge(
            customerCheckoutOperationsLayer(host).pipe(
              Layer.provide(requestLayers),
              Layer.provide(configLayer)
            ),
            configLayer
          )
        )
      )
    );

    expect(prepared.status).toBe("error");
    expect(sectionAccountId).toBe(accountId);
    expect(standingKind).toBe("linked");
    expect(contactEmail).toBe(accountEmail);
    expect(settlementPeeks).toBe(2);
    expect(Option.isNone(reservationPeople)).toBe(true);
    expect(database.statements.length).toBeGreaterThan(0);
  });

  test("preserves ordinary host configurations that omit account layers", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    const ordinaryHost: CustomerCheckoutHostLayers = {
      reservationBooking: Layer.mock(ReservationBooking, {}),
      referrals: Layer.mock(ReferralService, {}),
      pricing: Layer.mock(CheckoutPricingService, {}),
      checkoutReferral: Layer.mock(CheckoutReferralService, {}),
      payableCheckout: Layer.mock(PayableCheckout, {}),
      reservations: WorkspaceReservationRepository.Default.pipe(
        Layer.provide(database.layer)
      ),
      database: database.layer,
    };

    const reservationPeople = await Effect.runPromise(
      Effect.flatMap(CustomerCheckoutOperations, (operations) =>
        operations.findReservationPeople(orderId)
      ).pipe(
        Effect.provide(
          Layer.merge(
            customerCheckoutOperationsLayer(ordinaryHost).pipe(
              Layer.provide(
                makeRequestLayers({ currentUser: Effect.succeed(null) })
              )
            ),
            configLayer
          )
        )
      )
    );

    expect(Option.isNone(reservationPeople)).toBe(true);
    expect(database.statements.length).toBeGreaterThan(0);
  });
});
