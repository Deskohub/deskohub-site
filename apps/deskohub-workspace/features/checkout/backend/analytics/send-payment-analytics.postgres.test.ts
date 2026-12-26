import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { sendPaymentAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import type { WebhookPaymentAnalytics } from "@deskohub/workspace-rpc";
import { Deferred, Effect, Fiber } from "effect";
import { accountAnalyticsConsentDecisions } from "@/db/schema";
import type { AnalyticsConsentDecision } from "@/features/legal/analytics-consent-decision";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { recordCapturedAnalytics } from "@/shared/testing/captured-analytics.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const { captured, flushed, clear, restore } = recordCapturedAnalytics();

beforeEach(clear);
afterAll(restore);

const settledPayment = async (
  decisions: readonly AnalyticsConsentDecision[]
) => {
  const { db } = requireTestDatabase(testDatabase);
  const fixtures = workspaceFixtures(db);
  const { accountId } = await Effect.runPromise(
    fixtures.account("sent-payment")
  );
  const reservation = await Effect.runPromise(
    fixtures.reservation({ stage: { reservation: "held" }, author: accountId })
  );
  for (const [index, decision] of decisions.entries()) {
    await Effect.runPromise(
      db.insert(accountAnalyticsConsentDecisions).values({
        accountId,
        decision,
        documentHash: getLegalDocumentVersion("cs-CZ", "privacy-policy"),
        locale: "cs-CZ",
        decidedAt: Temporal.Instant.from("2026-11-01T10:00:00Z").add({
          hours: index,
        }),
        source: "banner",
      })
    );
  }
  const attemptId = crypto.randomUUID();
  const completed: typeof WebhookPaymentAnalytics.Type = {
    kind: "completed",
    attempt: {
      id: attemptId,
      workspaceReservationId: reservation.id,
      provider: "nexi",
      amount: { value: 35_000, exponent: 2, currency: "CZK" },
    },
    timestamp: "2099-07-01T09:30:00Z",
  };
  return { accountId, reservation, attemptId, completed };
};

/** A step that settles the payment, as one the website asked for does. */
const settle = (completed: typeof WebhookPaymentAnalytics.Type) => {
  const events: (typeof WebhookPaymentAnalytics.Type)[] = [];
  return Effect.sync(() => {
    events.push(completed);
    return "settled";
  }).pipe(sendPaymentAnalytics(events));
};

describe.skipIf(!testDatabase)("Payment analytics the backend sends", () => {
  test("sends and flushes a consenting author's payment before the step answers", async () => {
    const { accountId, reservation, attemptId, completed } =
      await settledPayment(["grant"]);

    expect(await Effect.runPromise(settle(completed))).toBe("settled");

    expect(captured).toHaveLength(1);
    const [event] = captured;
    expect(event).toMatchObject({
      distinctId: `workspace-account:${accountId}`,
      event: "payment completed",
      timestamp: new Date("2099-07-01T09:30:00Z"),
      properties: {
        currency: "CZK",
        revenue: 350,
        reservation_id: reservation.id,
        payment_attempt_id: attemptId,
        provider: "nexi",
        agent_category: "unclassified",
      },
    });
    expect(event?.options).toBeUndefined();
    expect(flushed).toEqual([1]);
  });

  test.each([
    ["never decided", []],
    ["withdrew", ["grant", "withdraw"]],
  ] as const)(
    "sends the payment of an author who %s without a person",
    async (_, decisions) => {
      const { reservation, completed } = await settledPayment(decisions);

      await Effect.runPromise(settle(completed));

      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({
        distinctId: reservation.id,
        options: { process_person_profile: false },
      });
    }
  );

  test("finishes the step and sends its payment once when the caller hangs up", async () => {
    const { attemptId, completed } = await settledPayment([]);

    await Effect.runPromise(
      Effect.gen(function* () {
        const events: (typeof WebhookPaymentAnalytics.Type)[] = [];
        const started = yield* Deferred.make<void>();
        const step = Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Effect.sleep("20 millis");
          events.push(completed);
        }).pipe(sendPaymentAnalytics(events));
        const caller = yield* Effect.forkChild(step);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(caller);
      })
    );

    expect(
      captured.map(({ properties }) => properties.payment_attempt_id)
    ).toEqual([attemptId]);
    expect(flushed).toEqual([1]);
  });

  test("sends a pass payment without linking a consenting buyer, at noon in Prague", async () => {
    const { accountId, attemptId } = await settledPayment(["grant"]);
    const passCompleted: typeof WebhookPaymentAnalytics.Type = {
      kind: "completed",
      attempt: {
        id: attemptId,
        workspaceReservationId: null,
        provider: "nexi",
        amount: { value: 115_000, exponent: 2, currency: "CZK" },
      },
      timestamp: "2026-12-22T23:30:11.393118Z",
    };

    expect(await Effect.runPromise(settle(passCompleted))).toBe("settled");

    expect(captured).toHaveLength(1);
    const [event] = captured;
    expect(event).toMatchObject({
      event: "payment completed",
      timestamp: new Date("2026-12-23T11:00:00.000Z"),
      options: { process_person_profile: false },
      properties: {
        currency: "CZK",
        revenue: 1150,
        provider: "nexi",
      },
    });
    expect(event?.distinctId).not.toContain(accountId);
    expect(event?.distinctId).not.toContain(attemptId);
    expect(event?.properties).not.toHaveProperty("reservation_id");
    expect(event?.properties).not.toHaveProperty("payment_attempt_id");
    expect(event?.properties).not.toHaveProperty("agent_category");
    expect(event?.properties).not.toHaveProperty("agent_name");
    expect(flushed).toEqual([1]);
  });

  test("touches PostHog for no step that recorded nothing", async () => {
    await Effect.runPromise(Effect.void.pipe(sendPaymentAnalytics([])));

    expect(captured).toEqual([]);
    expect(flushed).toEqual([]);
  });
});
