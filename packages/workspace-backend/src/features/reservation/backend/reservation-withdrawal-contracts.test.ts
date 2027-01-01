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
import { paymentSubmitLegalEvidenceSource } from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Option } from "effect";
import type { PaymentAttemptRow } from "../../../db/schema";
import {
  type CustomerLegalEvidenceEventRecord,
  LegalEvidenceEventRepository,
} from "../../checkout/backend/repositories/legal-evidence-event.repository";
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
  reservationContactAttends: null,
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
  fulfillmentEmailFailed: false,
  holdOutcome: null,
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
  soleRefundAmountValue: null,
  soleRefundedAt: null,
  refundCheckedAt: null,
  endedCheckedAt: null,
  amountValue: 30_000,
  amountExponent: 2,
  currency: "CZK",
  providerRedirectUrl: null,
  lastWebhookEventId: null,
  lastProviderOperationId: null,
  lastProviderStatus: null,
  unpaidOutcome: null,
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

const prague = (dateTime: string) =>
  Temporal.ZonedDateTime.from(`${dateTime}[Europe/Prague]`).toInstant();

/** The accepted terms as checkout stores them at payment submit. */
const acceptedTerms: CustomerLegalEvidenceEventRecord = {
  workspaceReservationId: reservationId,
  documentKey: "termsAndConditions",
  documentPath: "/terms",
  documentHash: "hash",
  hashAlgorithm: "sha256",
  accepted: true,
  acceptedAt,
  locale: "en-US",
  source: paymentSubmitLegalEvidenceSource,
  earlyPerformanceConsent: true,
};

const find = (
  input: {
    readonly evidence?: readonly CustomerLegalEvidenceEventRecord[];
    readonly booking?: ReservationBookingDetail;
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
                read: () => Effect.succeed(input.booking ?? booking),
              }),
              Layer.mock(LegalEvidenceEventRepository, {
                listForReservations: () =>
                  Effect.succeed(input.evidence ?? [acceptedTerms]),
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

describe("the withdrawal period of a found reservation", () => {
  const paidLate = prague("2027-01-04T23:58");
  const assess = async (
    fulfilledAt: Temporal.Instant | null,
    now: Temporal.Instant
  ) => {
    const assessment = Option.getOrThrow(
      await find({
        row: {
          ...reservation,
          paidAt: paidLate,
          fulfilledAt,
          fulfillmentState: fulfilledAt ? "fulfilled" : "awaiting_delivery",
        },
        evidence: [{ ...acceptedTerms, acceptedAt: paidLate }],
      })
    ).assess(now);
    return assessment.withdrawable
      ? assessment.periodEndsAt.toString()
      : assessment.reason;
  };

  test("counts from the confirmation's delivery, not the payment the day before", async () => {
    expect(
      await assess(prague("2027-01-05T00:03"), prague("2027-01-19T23:59"))
    ).toBe(prague("2027-01-20T00:00").toString());
    expect(
      await assess(prague("2027-01-05T00:03"), prague("2027-01-20T00:00"))
    ).toBe("period_ended");
  });

  test("doesn't run while no delivery is recorded", async () => {
    expect(await assess(null, prague("2027-02-10T12:00"))).toBe(
      prague("2027-02-25T00:00").toString()
    );
  });
});

describe("the refund of a found reservation that has started", () => {
  const office: ReservationBookingDetail = {
    ...booking,
    reservationDetails: { kind: "office", seats: 1, dayCount: 3 },
    reservedFrom: prague("2027-01-10T00:00"),
    reservedUntil: prague("2027-01-13T00:00"),
  };
  const deliveredAt = prague("2027-01-05T10:00");
  const refund = async (
    evidence: readonly CustomerLegalEvidenceEventRecord[],
    now = prague("2027-01-11T12:00")
  ) => {
    const assessment = Option.getOrThrow(
      await find({
        row: {
          ...reservation,
          reservationDetails: office.reservationDetails,
          fulfilledAt: deliveredAt,
        },
        booking: office,
        evidence,
      })
    ).assess(now);
    return assessment.withdrawable
      ? assessment.refundAmount.value
      : assessment.reason;
  };
  const lastDay = prague("2027-01-12T12:00");

  test("is the unstarted share when the customer asked for an early start", async () => {
    expect(await refund([acceptedTerms])).toBe(10_000);
    expect(await refund([acceptedTerms], lastDay)).toBe("performance_started");
  });

  test("is the whole price without that request, however far the service got", async () => {
    const noRequest = { ...acceptedTerms, earlyPerformanceConsent: false };
    expect(await refund([noRequest])).toBe(30_000);
    expect(await refund([noRequest], lastDay)).toBe(30_000);
  });

  test("is the whole price when the request was never recorded", async () => {
    expect(
      await refund([{ ...acceptedTerms, earlyPerformanceConsent: null }])
    ).toBe(30_000);
    expect(await refund([])).toBe(30_000);
  });

  test("follows the terms accepted last at payment", async () => {
    const earlier = { ...acceptedTerms, earlyPerformanceConsent: false };
    const later = {
      ...acceptedTerms,
      acceptedAt: acceptedAt.add({ hours: 1 }),
    };
    expect(await refund([later, earlier])).toBe(10_000);
    expect(
      await refund([
        acceptedTerms,
        { ...later, earlyPerformanceConsent: false },
      ])
    ).toBe(30_000);
  });

  test("ignores a request that didn't come with accepted payment terms", async () => {
    for (const other of [
      { documentKey: "operatingRules" },
      { source: "profile" },
      { accepted: false },
    ]) {
      expect(await refund([{ ...acceptedTerms, ...other }])).toBe(30_000);
    }
  });
});
