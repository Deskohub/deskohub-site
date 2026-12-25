import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { makeMockPaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import {
  mockPaymentSessions,
  type PaymentAttemptState,
  type PaymentState,
  paymentAttempts,
  type ReferralInvitationClaimState,
  type ReservationState,
} from "@/db/schema";
import { getPaymentTerminalScenarios } from "@/e2e/cases/payment-terminal";
import { markPaymentTerminalForE2E } from "@/e2e/integrations/database";
import { E2EDatabase } from "@/e2e/integrations/database.service";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  attachPaymentProviderSession,
  recordPaymentSessionFailure,
} from "./payment-attempt-writes";
import { admitReferralNexiPayment } from "./payment-lifecycle.test-utils";
import { PaymentTerminalTransitions } from "./payment-terminal-transitions";

const testDatabase = await connectWorkspacePostgresTestDatabase();

/** The module under test, built from nothing but the Workspace database. */
const runTransitions = <A, E>(
  operation: (
    transitions: typeof PaymentTerminalTransitions.Service
  ) => Effect.Effect<A, E>
) =>
  Effect.flatMap(PaymentTerminalTransitions, operation).pipe(
    Effect.provide(
      PaymentTerminalTransitions.Default.pipe(
        Layer.provide(requireTestDatabase(testDatabase).layer)
      )
    ),
    Effect.result,
    Effect.runPromise
  );

const readStates = async (paymentAttemptId: string) => {
  const { rows } = await requireTestDatabase(testDatabase).pool.query<{
    attempt_state: PaymentAttemptState;
    attempt_failure_code: string | null;
    payment_state: PaymentState;
    reservation_state: ReservationState;
    claim_state: ReferralInvitationClaimState;
    release_reason: string | null;
  }>(
    `select attempt.state as attempt_state,
            attempt.failure_code as attempt_failure_code,
            reservation.payment_state,
            reservation.reservation_state,
            claim.state as claim_state,
            claim.release_reason
       from payment_attempts attempt
       join workspace_reservations reservation
         on reservation.id = attempt.workspace_reservation_id
       join referral_invitation_claims claim
         on claim.payment_attempt_id = attempt.id
      where attempt.id = $1`,
    [paymentAttemptId]
  );
  return rows[0];
};

describe.skipIf(!testDatabase)(
  "Payment terminal transitions on disposable Postgres",
  () => {
    if (!testDatabase) return;
    test("ends an unpaid attempt and releases its claim with only the database provided", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );

      const result = await runTransitions((transitions) =>
        transitions.markTerminal({
          id: attempt.id,
          orderId: standaloneReservationOrderId(reservation.id),
          state: "failed",
          failureCode: "synthetic_terminal_failure",
          requireTransition: true,
        })
      );

      expect(result).toMatchObject({
        _tag: "Success",
        success: { changed: true, attempt: { id: attempt.id } },
      });
      expect(await readStates(attempt.id)).toEqual({
        attempt_state: "failed",
        attempt_failure_code: "synthetic_terminal_failure",
        payment_state: "failed",
        reservation_state: "held",
        claim_state: "released",
        release_reason: "synthetic_terminal_failure",
      });
    });

    test("the cancellation fixture makes a mock successor safe to retry", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );
      const paymentId = `mock-${attempt.id}`;
      const [, scenario] = getPaymentTerminalScenarios("mock");

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* testDatabase.db.insert(mockPaymentSessions).values({
            paymentId,
            capabilityHash: "synthetic-hash",
            amountMinor: attempt.amount.value,
            currency: attempt.amount.currency,
            returnUrl: "https://example.test/return",
          });
          yield* testDatabase.db
            .update(paymentAttempts)
            .set({ provider: "mock", providerOrderId: paymentId })
            .where(eq(paymentAttempts.id, attempt.id));

          const mock = yield* makeMockPaymentProvider(Effect.succeed(true));
          const payment = {
            providerOrderId: paymentId,
            correlationId: reservation.correlationId,
          };
          const before = yield* mock.lookup(payment);
          const row = yield* markPaymentTerminalForE2E(
            reservation.id,
            {
              payment_attempt_id: attempt.id,
              provider: "mock",
              provider_order_id: paymentId,
            },
            scenario
          );
          const after = yield* mock.lookup(payment);
          return { row, before, after };
        }).pipe(
          Effect.provideService(E2EDatabase, { db: testDatabase.db }),
          Effect.provide(testDatabase.layer)
        )
      );

      expect(result.before.canRetry).toBe(false);
      expect(result.after.canRetry).toBe(true);
      expect(result.row).toMatchObject({
        payment_attempt_state: "cancelled",
        payment_failure_code: "workspace_e2e_mock_cancelled",
        last_provider_status: "cancelled",
      });
    });

    test("a late Nexi connection refusal preserves the original terminal reason and provider status", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );
      const payment = {
        id: attempt.id,
        orderId: standaloneReservationOrderId(reservation.id),
        state: "failed",
      } as const;
      await runTransitions((transitions) =>
        transitions.markTerminal({
          ...payment,
          failureCode: "nexi_provider_failure",
          providerStatus: "DECLINED",
        })
      );
      const marked = await runTransitions((transitions) =>
        transitions.markTerminal({
          ...payment,
          ...unpaidOutcomeColumns("fallback_eligible"),
          fromAttemptStates: ["created"],
          providerStatus: "hpp_request_not_sent",
          requireTransition: true,
        })
      );

      expect(marked).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "PaymentLifecycleStateError" },
      });
      const [storedAttempt] = await Effect.runPromise(
        testDatabase.db
          .select({ status: paymentAttempts.lastProviderStatus })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, attempt.id))
      );
      expect(storedAttempt?.status).toBe("DECLINED");
      expect(await readStates(attempt.id)).toMatchObject({
        attempt_failure_code: "nexi_provider_failure",
        release_reason: "nexi_provider_failure",
      });
    });

    test("stores why a session request failed only while the attempt has no session", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );
      const recordFailure = (providerStatus: string) =>
        Effect.runPromise(
          recordPaymentSessionFailure({ id: attempt.id, providerStatus }).pipe(
            Effect.provide(testDatabase.layer)
          )
        );
      const readAttempt = async () => {
        const [stored] = await Effect.runPromise(
          testDatabase.db
            .select({
              state: paymentAttempts.state,
              status: paymentAttempts.lastProviderStatus,
            })
            .from(paymentAttempts)
            .where(eq(paymentAttempts.id, attempt.id))
        );
        return stored;
      };

      await recordFailure("hpp_create_http_503");
      expect(await readAttempt()).toEqual({
        state: "created",
        status: "hpp_create_http_503",
      });

      await runTransitions((transitions) =>
        transitions.markTerminal({
          id: attempt.id,
          orderId: standaloneReservationOrderId(reservation.id),
          state: "failed",
          failureCode: "nexi_provider_failure",
          providerStatus: "DECLINED",
        })
      );
      await recordFailure("hpp_create_timeout");
      expect(await readAttempt()).toEqual({
        state: "failed",
        status: "DECLINED",
      });
    });

    test("a refused page creation leaves an attempt with its page open", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );
      await Effect.runPromise(
        attachPaymentProviderSession({
          id: attempt.id,
          securityToken: "synthetic-token",
          providerRedirectUrl: "https://payments.example/hosted",
        }).pipe(Effect.provide(testDatabase.layer))
      );

      const refused = await runTransitions((transitions) =>
        transitions.markTerminal({
          id: attempt.id,
          orderId: standaloneReservationOrderId(reservation.id),
          state: "failed",
          failureCode: "nexi_hpp_create_failed",
          providerStatus: "hpp_create_http_400",
          fromAttemptStates: ["created"],
        })
      );

      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "PaymentLifecycleStateError" },
      });
      const [stored] = await Effect.runPromise(
        testDatabase.db
          .select({
            state: paymentAttempts.state,
            page: paymentAttempts.providerRedirectUrl,
            failureCode: paymentAttempts.failureCode,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, attempt.id))
      );
      expect(stored).toEqual({
        state: "pending",
        page: "https://payments.example/hosted",
        failureCode: null,
      });
    });

    test("repeats the same terminal state unchanged and refuses another one", async () => {
      const { attempt, reservation } = await Effect.runPromise(
        admitReferralNexiPayment(testDatabase)
      );
      const markTerminal = (state: "cancelled" | "expired") =>
        runTransitions((transitions) =>
          transitions.markTerminal({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            state,
            failureCode: "synthetic_terminal_cancellation",
          })
        );

      await markTerminal("cancelled");
      const repeated = await markTerminal("cancelled");
      const other = await markTerminal("expired");

      expect(repeated).toMatchObject({
        _tag: "Success",
        success: { changed: false },
      });
      expect(other).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "PaymentLifecycleStateError",
          operation: "PaymentLifecycleRepository.markTerminal",
        },
      });
      expect((await readStates(attempt.id))?.attempt_state).toBe("cancelled");
    });
  }
);
