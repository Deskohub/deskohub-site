import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { NexiCorrelationIdSchema } from "@deskohub/nexi";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  checkoutAttemptKeySchema,
  checkoutSessionKeySchema,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Option } from "effect";
import type { PaymentAttemptRow } from "../../../db/schema";
import { LegalEvidenceEventRepository } from "../../checkout/backend/repositories/legal-evidence-event.repository";
import {
  PaymentAttemptRepository,
  toPaymentAttempt,
} from "../../checkout/backend/repositories/payment-attempt.repository";
import {
  type ReservationBookingDetail,
  ReservationBookingDetails,
} from "./reservation-booking-details";
import {
  getReservationContractLabel,
  ReservationWithdrawalContracts,
} from "./reservation-withdrawal-contracts";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "./workspace-reservation.repository";

const reservationId = workspaceReservationIdSchema.make("reservation-1");
const accountId = customerAccountIdSchema.make("account-1");
const orderId = orderIdSchema.make("0198c1a2-61c4-7e64-83f3-b3b69dc0dac5");
const attemptId = paymentAttemptIdSchema.make("attempt-1");
const paidAt = Temporal.Instant.from("2099-05-01T08:00:00Z");
const acceptedAt = Temporal.Instant.from("2099-05-01T07:59:00Z");
const reservedFrom = Temporal.Instant.from("2099-06-01T07:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-06-01T15:00:00Z");

const reservation: WorkspaceReservation = {
  id: reservationId,
  authorAccountId: accountId,
  dotyposCustomerId: DotyposCustomerIdSchema.make("dotypos-customer-1"),
  passId: null,
  serviceDate: null,
  passDayTableId: null,
  passDayHoldRequestedAt: null,
  passDayHoldGeneration: null,
  checkoutSessionKey: checkoutSessionKeySchema.make("session-key"),
  checkoutAttemptKey: checkoutAttemptKeySchema.make("attempt-key"),
  correlationId: NexiCorrelationIdSchema.make("correlation-id"),
  agentClientId: null,
  agentSelectionKey: null,
  reservationPurpose: null,
  dotyposReservationId: DotyposReservationIdSchema.make(
    "dotypos-reservation-1"
  ),
  reservationState: "confirmed",
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  activePaymentAttemptId: attemptId,
  accessDeliveryRefreshAt: null,
  accessDeliveryRefreshAfterAccepted: false,
  activeCustomerEmailDeliveryId: null,
  activeCustomerEmailDeliveryLocale: null,
  activeCustomerEmailDeliveryOpenSpaceTables: null,
  reservationDetails: {
    kind: "cowork",
    entryTier: "open-space",
    coffee: false,
  },
  officeContactAttends: null,
  locale: "cs-CZ",
  paymentReturnTarget: null,
  reservationHoldExpiresAt: null,
  reservationHoldExpiredAt: null,
  reservationCreatedAt: paidAt,
  reservationConfirmedAt: paidAt,
  reservationCancelledAt: null,
  cancellationCause: null,
  cancellationEmailSentAt: null,
  dotyposCancellationSeenAt: null,
  paidAt,
  fulfilledAt: paidAt,
  fulfillmentFailedAt: null,
  failureCode: null,
  fulfillmentFailureCode: null,
  createdAt: paidAt,
  updatedAt: paidAt,
  productTier: "open-space",
  productCoffee: false,
  productMonitorOption: null,
};

const paidAttemptRow: PaymentAttemptRow = {
  id: attemptId,
  workspaceReservationId: reservationId,
  orderId: orderId,
  provider: "nexi",
  providerOrderId: null,
  securityToken: null,
  state: "paid",
  refundState: "not_required",
  refundTargetValue: null,
  refundedAmountValue: null,
  refundedAt: null,
  refundCheckedAt: null,
  amountValue: 30_000,
  amountExponent: 2,
  currency: "CZK",
  providerRedirectUrl: null,
  lastWebhookEventId: null,
  lastProviderOperationId: null,
  lastProviderStatus: null,
  failureCode: null,
  providerOrderCreatedAt: null,
  createdAt: paidAt,
  updatedAt: paidAt,
};

const booking: ReservationBookingDetail = {
  dotyposReservationId: DotyposReservationIdSchema.make(
    "dotypos-reservation-1"
  ),
  reservationDetails: reservation.reservationDetails,
  reservedFrom,
  reservedUntil,
  seats: 1,
};

const find = (
  input: {
    readonly row?: WorkspaceReservation | null;
    readonly attempt?: PaymentAttemptRow;
    readonly contractId?: string;
  } = {}
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const contracts = yield* ReservationWithdrawalContracts;
      return yield* contracts.find({
        accountId,
        contractId: input.contractId ?? reservationId,
        locale: "en-US",
      });
    }).pipe(
      Effect.provide(
        ReservationWithdrawalContracts.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceReservationRepository, {
                findById: () =>
                  Effect.succeed(
                    input.row === undefined ? reservation : input.row
                  ),
              }),
              Layer.mock(ReservationBookingDetails, {
                read: () => Effect.succeed(booking),
              }),
              Layer.mock(LegalEvidenceEventRepository, {
                listForReservations: () =>
                  Effect.succeed([
                    {
                      workspaceReservationId: reservationId,
                      documentKey: "terms-and-conditions",
                      documentPath: "/terms",
                      documentHash: "hash",
                      hashAlgorithm: "sha256",
                      accepted: true,
                      acceptedAt,
                      locale: "en-US",
                      source: "checkout",
                      earlyPerformanceConsent: null,
                    },
                  ]),
              }),
              Layer.mock(PaymentAttemptRepository, {
                findById: () =>
                  Effect.succeed(
                    toPaymentAttempt(input.attempt ?? paidAttemptRow)
                  ),
              })
            )
          )
        )
      )
    )
  );

describe("ReservationWithdrawalContracts.find", () => {
  test("reads a paid reservation the account authored as a withdrawable contract", async () => {
    const contract = Option.getOrThrow(await find());
    expect(contract.ref).toEqual({ kind: "reservation", id: reservationId });
    expect(contract.paidAmount).toEqual({
      value: 30_000,
      exponent: 2,
      currency: "CZK",
    });
    expect(contract.label).toBe(getReservationContractLabel(booking, "en-US"));
  });

  test("finds nothing for another account's reservation", async () => {
    expect(
      Option.isNone(
        await find({
          row: {
            ...reservation,
            authorAccountId: customerAccountIdSchema.make("account-2"),
          },
        })
      )
    ).toBe(true);
  });

  test("finds nothing for a missing reservation or a malformed id", async () => {
    expect(Option.isNone(await find({ row: null }))).toBe(true);
    expect(Option.isNone(await find({ contractId: "" }))).toBe(true);
  });

  test("finds nothing for a pass day", async () => {
    expect(
      Option.isNone(
        await find({
          row: {
            ...reservation,
            passId: orderIdSchema.make("0198c1a2-61c4-7e64-83f3-b3b69dc0dac6"),
          },
        })
      )
    ).toBe(true);
  });

  test("finds nothing until the active payment attempt is paid", async () => {
    expect(
      Option.isNone(
        await find({ attempt: { ...paidAttemptRow, state: "pending" } })
      )
    ).toBe(true);
  });
});
