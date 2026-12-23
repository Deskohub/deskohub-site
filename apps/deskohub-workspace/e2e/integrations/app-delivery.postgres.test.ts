import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { eq } from "drizzle-orm";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { workspaceReservations } from "@/db/schema";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  type ReservationFixtureInput,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { WorkspaceE2EDiagnosticCode, WorkspaceE2EError } from "../errors";
import { workspaceE2ETimeouts } from "../timeouts";

mock.module("server-only", () => ({}));

// Services load after the module mocks.
const { makeFulfillmentOnPostgres } = await import(
  "@/features/checkout/backend/fulfillment/reservation-fulfillment-postgres.test-utils"
);
const { waitForAppDelivery } = await import("./app-delivery");
const { E2EDatabase } = await import("./database.service");

const testDatabase = await connectWorkspacePostgresTestDatabase();

describe.skipIf(!testDatabase)("waiting for the app to deliver", () => {
  if (!testDatabase) return;
  const reservationIds: WorkspaceReservationId[] = [];

  afterAll(async () => {
    await testDatabase.pool.query(
      "delete from workspace_reservations where id = any($1)",
      [reservationIds]
    );
  });

  const insert = async (input: ReservationFixtureInput) => {
    const { id } = await Effect.runPromise(
      workspaceFixtures(testDatabase.db).reservation(input)
    );
    reservationIds.push(id);
    return id;
  };

  const readRow = async (id: WorkspaceReservationId) => {
    const [row] = await Effect.runPromise(
      testDatabase.db
        .select()
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id))
    );
    return row;
  };

  const waitFor = (id: WorkspaceReservationId, appDelivery: number) =>
    waitForAppDelivery(
      { timeouts: { ...workspaceE2ETimeouts, appDelivery } },
      id
    ).pipe(Effect.provideService(E2EDatabase, { db: testDatabase.db }));

  const failureOf = (exit: Exit.Exit<unknown, WorkspaceE2EError>) =>
    Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;

  const paid = {
    reservation: "confirmed",
    payment: "paid",
    fulfillment: "not_started",
  } as const;

  test("ends once the app delivers the booking itself", async () => {
    const id = await insert({ stage: paid });
    const app = makeFulfillmentOnPostgres(testDatabase)(() =>
      Effect.succeed(EmailDeliveryIdSchema.make(`resend-${id}`))
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(waitFor(id, 20_000));
        yield* Effect.promise(() => app.use((delivery) => delivery.run(id)));
        yield* Fiber.join(waiting);
      })
    );
  });

  // Each order is where the app leaves it when the named step never runs.
  test.each<
    readonly [string, WorkspaceE2EDiagnosticCode, ReservationFixtureInput]
  >([
    [
      "the payment",
      "app_delivery_payment_not_recorded",
      { stage: { reservation: "held", payment: "pending" } },
    ],
    [
      "the delivery run",
      "app_delivery_not_started",
      { stage: { ...paid, reservation: "held" } },
    ],
    [
      "the Dotypos confirmation",
      "app_delivery_reservation_not_confirmed",
      {
        stage: { ...paid, reservation: "held", fulfillment: "processing" },
      },
    ],
    [
      "the access code",
      "app_delivery_access_not_issued",
      { stage: { ...paid, fulfillment: "processing" } },
    ],
    [
      "the confirmation email",
      "app_delivery_email_not_accepted",
      {
        stage: { ...paid, fulfillment: "processing" },
        overrides: { activeCustomerEmailDeliveryLocale: "en-US" },
      },
    ],
    [
      "the email's delivery report",
      "app_delivery_report_not_received",
      { stage: { ...paid, fulfillment: "awaiting_delivery" } },
    ],
  ])(
    "fails naming %s when the app never gets past it, and leaves the booking alone",
    async (_step, diagnosticCode, input) => {
      const id = await insert(input);
      const before = await readRow(id);

      const exit = await Effect.runPromiseExit(waitFor(id, 700));

      expect(failureOf(exit)).toMatchObject({
        diagnosticCode,
        reason: "timeout",
      });
      expect(await readRow(id)).toEqual(before);
    }
  );

  test.each<
    readonly [string, WorkspaceE2EDiagnosticCode, ReservationFixtureInput]
  >([
    ...(["failed", "cancelled", "expired"] as const).map(
      (payment) =>
        [
          `the payment is ${payment}`,
          "checkout_payment_terminal_before_fulfillment",
          { stage: { reservation: "held", payment } },
        ] as const
    ),
    [
      "the delivery failed",
      "checkout_fulfillment_failed",
      { stage: { ...paid, fulfillment: "failed" } },
    ],
  ])("stops at once when %s", async (_state, diagnosticCode, input) => {
    const id = await insert(input);
    const startedAt = performance.now();

    const exit = await Effect.runPromiseExit(waitFor(id, 20_000));

    const error = failureOf(exit);
    expect(error).toMatchObject({ diagnosticCode });
    expect(error?.reason).toBeUndefined();
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  });
});
