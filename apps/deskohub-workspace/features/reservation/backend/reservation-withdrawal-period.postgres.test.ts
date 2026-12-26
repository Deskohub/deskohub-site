import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import type { EmailDeliveryId } from "@deskohub/email";
import { FulfillmentLedger } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { LegalEvidenceEventRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { ReservationBookingDetails } from "@deskohub/workspace-backend/features/reservation/backend/reservation-booking-details";
import { ReservationWithdrawalContracts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawalAvailability } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { getConsumerWithdrawalPeriodCutoff } from "@deskohub/workspace-domain/features/legal/early-performance";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import {
  legalEvidenceEvents,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { paymentSubmitLegalEvidenceSource } from "@/features/checkout/legal-evidence";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { WithdrawalReleaseGate } from "@/features/withdrawal/backend/withdrawal-release-gate";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const now = Temporal.Now.instant();
/** An office booked for three days, from tomorrow or over since yesterday. */
const upcoming = {
  reservedFrom: now.add({ hours: 24 }),
  reservedUntil: now.add({ hours: 96 }),
};
const used = {
  reservedFrom: now.subtract({ hours: 96 }),
  reservedUntil: now.subtract({ hours: 24 }),
};
const details = { kind: "office", seats: 1, dayCount: 3 } as const;

const ago = (days: number) =>
  now.subtract({ hours: 24 * days }).round("millisecond");

describe.skipIf(!testDatabase)(
  "A reservation's withdrawal period on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db, pool } = testDatabase;
    const reservationIds: WorkspaceReservationId[] = [];
    const accountIds: CustomerAccountId[] = [];
    const intervals = new Map<WorkspaceReservationId, typeof upcoming>();

    afterAll(async () => {
      await pool.query(
        "delete from legal_evidence_events where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await pool.query(
        "delete from workspace_reservations where id = any($1)",
        [reservationIds]
      );
      await pool.query("delete from customer_accounts where id = any($1)", [
        accountIds,
      ]);
    });

    const contracts = ReservationWithdrawalContracts.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          LegalEvidenceEventRepository.Default,
          PaymentAttemptRepository.Default,
          Layer.mock(ReservationBookingDetails, {
            read: ({ id, dotyposReservationId, reservationDetails }) => {
              const interval = intervals.get(id);
              if (!dotyposReservationId || !interval) {
                throw new Error("No Dotypos booking.");
              }
              return Effect.succeed({
                dotyposReservationId,
                reservationDetails,
                ...interval,
                seats: 1,
              });
            },
          })
        )
      )
    );
    const availability = ReservationWithdrawalAvailability.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          LegalEvidenceEventRepository.Default,
          WithdrawalRepository.Default,
          WithdrawalReleaseGate.fromDecision(true)
        )
      )
    );
    const services = Layer.mergeAll(
      contracts,
      availability,
      FulfillmentLedger.Default
    ).pipe(Layer.provide(testDatabase.layer));

    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<typeof services>>
    ) => Effect.runPromise(effect.pipe(Effect.provide(services)));

    /** A paid booking whose confirmation was sent and not yet reported. */
    const bookAwaitingDelivery = async (
      paidAt: Temporal.Instant,
      {
        interval = upcoming,
        earlyStart = false,
      }: {
        readonly interval?: typeof upcoming;
        /** The customer asked for the service within the withdrawal period. */
        readonly earlyStart?: boolean;
      } = {}
    ) => {
      const accountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      accountIds.push(accountId);
      const id = workspaceReservationIdSchema.make(crypto.randomUUID());
      const reservation = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          author: accountId,
          stage: {
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "awaiting_delivery",
          },
          at: paidAt,
          details,
          overrides: { id },
        })
      );
      reservationIds.push(id);
      intervals.set(id, interval);
      const [attempt] = await Effect.runPromise(
        db
          .insert(paymentAttempts)
          .values({
            workspaceReservationId: id,
            provider: "internal",
            state: "paid",
            amountValue: 0,
            amountExponent: 2,
            currency: "CZK",
          })
          .returning({ id: paymentAttempts.id })
      );
      if (!attempt || !reservation.activeCustomerEmailDeliveryId) {
        throw new Error("The booking fixture is incomplete.");
      }
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ activePaymentAttemptId: attempt.id })
          .where(eq(workspaceReservations.id, id))
      );
      await Effect.runPromise(
        db.insert(legalEvidenceEvents).values({
          workspaceReservationId: id,
          documentKey: "termsAndConditions",
          documentPath: "/legal/terms",
          documentHash: "synthetic",
          hashAlgorithm: "sha256",
          accepted: true,
          acceptedAt: paidAt,
          locale: "en-US",
          source: paymentSubmitLegalEvidenceSource,
          acknowledgements: earlyStart ? { earlyPerformanceConsent: true } : {},
        })
      );
      return {
        accountId,
        id,
        interval,
        deliveryId: reservation.activeCustomerEmailDeliveryId,
      };
    };

    const reportDelivered = (
      customerEmailDeliveryId: EmailDeliveryId,
      fulfilledAt: Temporal.Instant
    ) =>
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId,
          fulfilledAt,
        })
      );

    /** What the account list and the withdrawal itself answer now. */
    const readStanding = ({
      accountId,
      id,
      interval,
    }: {
      readonly accountId: CustomerAccountId;
      readonly id: WorkspaceReservationId;
      readonly interval: typeof upcoming;
    }) =>
      run(
        Effect.gen(function* () {
          const [row] = yield* db
            .select()
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, id));
          if (!row) throw new Error("The booking is missing.");
          const listed =
            yield* (yield* ReservationWithdrawalAvailability).forReservations({
              accountId,
              reservations: [
                {
                  ...row,
                  id,
                  reservationDetails: details,
                  ...interval,
                },
              ],
            });
          const contract = yield* (yield* ReservationWithdrawalContracts).find({
            accountId,
            contractId: id,
            locale: "en-US",
          });
          const quoted = Option.getOrThrow(contract).assess(
            Temporal.Now.instant()
          );
          return {
            listed: listed.get(id),
            quoted: quoted.withdrawable
              ? quoted.periodEndsAt.toString()
              : quoted.reason,
          };
        })
      );

    const cutoff = (deliveredAt: Temporal.Instant) =>
      getConsumerWithdrawalPeriodCutoff(deliveredAt).toString();

    test("runs from the reported delivery on the list and in the withdrawal", async () => {
      const booking = await bookAwaitingDelivery(ago(40));
      const deliveredAt = ago(3);
      await run(reportDelivered(booking.deliveryId, deliveredAt));
      expect(await readStanding(booking)).toEqual({
        listed: { eligible: true, periodEndsAt: cutoff(deliveredAt) },
        quoted: cutoff(deliveredAt),
      });
    });

    test.each([
      { earlyStart: true, eligible: false },
      { earlyStart: false, eligible: true },
    ])(
      "offers a used booking within the period only without an early-start request (requested: $earlyStart)",
      async ({ earlyStart, eligible }) => {
        const booking = await bookAwaitingDelivery(ago(6), {
          interval: used,
          earlyStart,
        });
        const deliveredAt = ago(5);
        await run(reportDelivered(booking.deliveryId, deliveredAt));
        expect(await readStanding(booking)).toEqual({
          listed: { eligible, periodEndsAt: cutoff(deliveredAt) },
          quoted: eligible ? cutoff(deliveredAt) : "performance_started",
        });
      }
    );

    test("ends when the period since an early delivery is over", async () => {
      const booking = await bookAwaitingDelivery(ago(40));
      const deliveredAt = ago(39);
      await run(reportDelivered(booking.deliveryId, deliveredAt));
      expect(await readStanding(booking)).toEqual({
        listed: { eligible: false, periodEndsAt: cutoff(deliveredAt) },
        quoted: "period_ended",
      });
    });

    test("hasn't begun while the delivery is unreported or after it bounced", async () => {
      const unreported = await bookAwaitingDelivery(ago(40));
      const bounced = await bookAwaitingDelivery(ago(40));
      await run(
        Effect.gen(function* () {
          yield* reportDelivered(bounced.deliveryId, ago(39));
          const ledger = yield* FulfillmentLedger;
          yield* ledger.markCustomerEmailDeliveryFailed({
            customerEmailDeliveryId: bounced.deliveryId,
            failureCode: "fulfillment_email_failed",
            failedAt: ago(38),
          });
        })
      );
      for (const booking of [unreported, bounced]) {
        const earliest = cutoff(Temporal.Now.instant());
        const { listed, quoted } = await readStanding(booking);
        expect(listed?.eligible).toBe(true);
        // Prague midnight may pass during the read.
        const possible = [earliest, cutoff(Temporal.Now.instant())];
        expect(possible).toContain(listed?.periodEndsAt ?? "");
        expect(possible).toContain(quoted);
      }
    });
  }
);
