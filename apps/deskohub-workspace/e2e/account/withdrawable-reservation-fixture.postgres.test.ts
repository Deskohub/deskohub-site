import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  contractWithdrawals,
  reservationAccessGrants,
  workspaceReservations,
} from "@/db/schema";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { floorToWholeHour } from "@/shared/utils/temporal";
import { getDatasourceConfig } from "../config";
import { makeTestE2EEnvironment } from "../e2e-env.test-fixture";
import { E2EDatabase } from "../integrations/database.service";
import {
  waitForSettledWithdrawal,
  withWorkspaceE2EWithdrawableReservation,
} from "./withdrawable-reservation-fixture";

const testDatabase = await connectWorkspacePostgresTestDatabase();

describe.skipIf(!testDatabase)(
  "Withdrawable reservation fixture on disposable Postgres",
  () => {
    test("names the paid attempt, waits for the settlement and deletes the withdrawal", async () => {
      const { db } = requireValue(testDatabase, "disposable Postgres");
      const customerId = DotyposCustomerIdSchema.make(
        `account-withdrawal-customer-${crypto.randomUUID()}`
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        `account-withdrawal-provider-${crypto.randomUUID()}`
      );
      const startsAt = floorToWholeHour(
        Temporal.Now.zonedDateTimeISO("UTC").add({ days: 120 })
      ).toInstant();
      const customerAccountId = await workspaceFixtures(db)
        .customerAccount({ linkedCustomer: customerId })
        .pipe(Effect.runPromise);
      const now = Temporal.Now.instant();

      const seen = await withWorkspaceE2EWithdrawableReservation(
        {
          customerId,
          datasourceConfig: getDatasourceConfig(makeTestE2EEnvironment()),
          dotyposReservationId,
        },
        Effect.fnUntraced(function* (fixture) {
          const [reservation] = yield* db
            .select()
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, fixture.reservationId));
          const grants = yield* db
            .select()
            .from(reservationAccessGrants)
            .where(
              eq(
                reservationAccessGrants.workspaceReservationId,
                fixture.reservationId
              )
            );
          yield* db.insert(contractWithdrawals).values({
            contractKind: "reservation",
            contractId: fixture.reservationId,
            customerAccountId,
            locale: "en-US",
            contractLabel: "Cowork",
            submittedAt: now,
            periodEndsAt: now.add({ hours: 24 * 14 }),
            paidAmountValue: 0,
            refundAmountValue: 0,
            amountExponent: 2,
            currency: "CZK",
          });
          const unsettled = yield* waitForSettledWithdrawal(
            fixture.reservationId,
            300
          ).pipe(Effect.flip);
          yield* db
            .update(contractWithdrawals)
            .set({
              receiptSentAt: now,
              operatorNotifiedAt: now,
              contractCancelledAt: now,
              settledAt: now,
            })
            .where(eq(contractWithdrawals.contractId, fixture.reservationId));
          yield* waitForSettledWithdrawal(fixture.reservationId, 5000);
          return { fixture, grants, reservation, unsettled };
        }),
        {
          readProviderReservation: () =>
            Effect.succeed({
              customer: { id: customerId },
              reservation: {
                _customerId: customerId,
                endDate: startsAt.add({ hours: 8 }).toString(),
                id: dotyposReservationId,
                startDate: startsAt.toString(),
                status: "CONFIRMED",
              },
            }),
        }
      ).pipe(
        Effect.provideService(E2EDatabase, E2EDatabase.of({ db })),
        Effect.runPromise
      );

      expect(seen.reservation?.activePaymentAttemptId).toBe(
        seen.fixture.paymentAttemptId
      );
      expect(seen.grants).toEqual([]);
      expect(seen.unsettled._tag).toBe("WorkspaceE2EError");
      const left = await db
        .select()
        .from(contractWithdrawals)
        .where(eq(contractWithdrawals.contractId, seen.fixture.reservationId))
        .pipe(Effect.runPromise);
      expect(left).toEqual([]);
    });
  }
);
