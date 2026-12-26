import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { ReservationWithdrawalContracts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Effect, Layer } from "effect";
import {
  ReservationCancellation,
  type ReservationCancellationInput,
} from "./reservation-cancellation.service";
import { ReservationWithdrawals } from "./reservation-withdrawals";

const paid = { value: 300_000, exponent: 2, currency: "CZK" };

const cancelWith = async (
  refundAmount: typeof paid,
  refundBasis:
    | { readonly kind: "full" }
    | {
        readonly kind: "partial";
        readonly unit: "day";
        readonly unstarted: number;
        readonly total: number;
      }
) => {
  const requested: ReservationCancellationInput[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const family = yield* ReservationWithdrawals;
      yield* family.cancel({
        contractId: "reservation-1",
        withdrawalId: withdrawalIdSchema.make(
          "01960000-0000-7000-8000-000000000001"
        ),
        accountId: customerAccountIdSchema.make("customer-1"),
        submittedAt: Temporal.Instant.from("2099-01-01T10:00:00Z"),
        refundAmount,
        refundBasis,
      });
    }).pipe(
      Effect.provide(
        ReservationWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceDatabase, {}),
              Layer.mock(InvoiceCancellationService, {
                recordForWithdrawal: () => Effect.succeed(null),
                deliverWithdrawalNotices: () => Effect.void,
                reconcileForWithdrawal: () => Effect.void,
              }),
              Layer.mock(ReservationCancellation, {
                cancelWith: (input) =>
                  Effect.sync(() => {
                    requested.push(input);
                    return { outcome: "already_cancelled" } as const;
                  }),
              }),
              Layer.mock(ReservationWithdrawalContracts, {})
            )
          )
        )
      )
    )
  );
  return requested;
};

describe("ReservationWithdrawals.cancel", () => {
  test("owes the whole payment back and gives promotions back before the service starts", async () => {
    expect(await cancelWith(paid, { kind: "full" })).toEqual([
      {
        reservationId: "reservation-1",
        cause: "customer_withdrawal",
        refund: { targetValue: 300_000, releasesPromotions: true },
      },
    ]);
  });

  test("owes only the unstarted share once the service started and keeps promotions", async () => {
    expect(
      await cancelWith(
        { ...paid, value: 200_000 },
        { kind: "partial", unit: "day", unstarted: 2, total: 3 }
      )
    ).toEqual([
      {
        reservationId: "reservation-1",
        cause: "customer_withdrawal",
        refund: { targetValue: 200_000, releasesPromotions: false },
      },
    ]);
  });

  test("marks no refund for a zero-total reservation", async () => {
    expect(await cancelWith({ ...paid, value: 0 }, { kind: "full" })).toEqual([
      {
        reservationId: "reservation-1",
        cause: "customer_withdrawal",
        refund: { releasesPromotions: true },
      },
    ]);
  });
});
