import "@/shared/polyfills/temporal";

import { testEmailAddress } from "@deskohub/test-email";
import type { FioStaffSettlement } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import type { AdministratorSessionOptions } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import type { Effect } from "effect";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@/features/order/order";
import type { FioStaffQueue } from "./fio-settlement-transport.server";

export const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-admin-session";
export const syntheticOtherSessionCookie =
  "__Secure-better-auth.session_token=synthetic-other-session";
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticAdministratorUser = {
  id: "synthetic-installed-admin-account",
  email: testEmailAddress("installed-settlement-queue-admin"),
  emailVerified: true,
  name: "Synthetic Installed Administrator",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const installedPendingRefund: FioStaffSettlement = {
  id: "01980000-0000-7000-8000-000000000101",
  orderId: orderIdSchema.make("01980000-0000-7000-8000-000000000201"),
  paymentAttemptId: paymentAttemptIdSchema.make(
    "01980000-0000-7000-8000-000000000301"
  ),
  accountKey: "synthetic-installed-account",
  movementId: "9900001001",
  variableSymbol: "1900001001",
  amountValue: 45_600,
  currency: "CZK",
  decimalAmount: null,
  bookingDate: "2026-11-21",
  observedAt: Temporal.Instant.from("2026-11-21T10:15:00Z"),
  disposition: "refund_required",
  discrepancyReason: null,
  refundedAt: Temporal.Instant.from("2026-11-21T12:30:00Z"),
  refundTargetValue: 45_600,
  canRecordRefund: true,
  orderKind: "pass-purchase",
  recoveryNeededReview: true,
};

export const installedUnmatchedTransfer: FioStaffSettlement = {
  id: "01980000-0000-7000-8000-000000000102",
  orderId: null,
  paymentAttemptId: null,
  accountKey: "synthetic-installed-account",
  movementId: "9900001002",
  variableSymbol: null,
  amountValue: null,
  currency: "EUR",
  decimalAmount: "88.5000",
  bookingDate: "2026-11-22",
  observedAt: Temporal.Instant.from("2026-11-22T08:00:00Z"),
  disposition: "discrepancy",
  discrepancyReason: "reference_absent",
  refundedAt: null,
  refundTargetValue: null,
  canRecordRefund: false,
  orderKind: null,
  recoveryNeededReview: false,
};

export const siblingPendingRefund: FioStaffSettlement = {
  ...installedPendingRefund,
  id: "01980000-0000-7000-8000-000000000199",
  accountKey: "synthetic-sibling-account",
  movementId: "9900001999",
  refundedAt: null,
};

export const makeSyntheticSettlementPage = (
  count: number,
  kind: FioStaffQueue = "refund_required"
): FioStaffSettlement[] =>
  Array.from({ length: count }, (_, index) => {
    const suffix = String(index + 1).padStart(12, "0");
    return {
      ...(kind === "refund_required"
        ? installedPendingRefund
        : installedUnmatchedTransfer),
      id: `01980000-0000-7000-8000-${suffix}`,
      movementId: `991000${suffix}`,
      refundedAt: null,
    };
  });

export interface InstalledPaymentsApiOptions
  extends AdministratorSessionOptions {
  readonly listForStaff: (input: {
    readonly kind: FioStaffQueue;
    readonly beforeId?: string;
  }) => Effect.Effect<FioStaffSettlement[], EffectDrizzleQueryError>;
}

export interface RecordedQueueCall {
  readonly kind: FioStaffQueue;
  readonly beforeId?: string;
  readonly locale: string | undefined;
}
