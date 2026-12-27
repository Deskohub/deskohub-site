import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NetworkError, NexiOrderIdSchema } from "@deskohub/nexi";
import { NexiServiceMock } from "@deskohub/nexi/backend/service.mock";
import {
  AdministrationOperationList,
  AdministrationOrder,
  AdministrationOrderList,
} from "@deskohub/workspace-admin-api";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { StaffOrder } from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import type { PaymentAttemptUnpaidOutcome } from "@/db/schema";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type IPaymentAdministrationService,
  PaymentAdministrationService,
} from "./payment-administration.service";
import { orderFromWire } from "./payment-administration-transport.server";
import { getAdministrationOrderPaymentStatusLabel } from "./payment-presentation";

type Attempt = {
  readonly providerOrderId: string;
  readonly provider?: "nexi" | "fio" | "internal";
  readonly state?: "pending" | "paid" | "failed" | "expired";
  readonly failureCode?: string;
  readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome;
  readonly refundState?: "required" | "refunded";
  readonly refundedAmountValue?: number;
  readonly value?: number;
};

type Pass = {
  readonly gift?: boolean;
  readonly renews?: string;
  readonly unlimited?: boolean;
  readonly complimentary?: boolean;
  readonly attempts: readonly Attempt[];
};

const nexiOrderId = (value: string) => NexiOrderIdSchema.make(value);
const offline = NexiServiceMock({
  listOrders: () => Effect.fail(new NetworkError({ message: "Nexi is down" })),
  getOrder: () => Effect.fail(new NetworkError({ message: "Nexi is down" })),
});

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "pass orders in the payment lists on disposable Postgres",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const buyer = crypto.randomUUID();
    const holder = crypto.randomUUID();
    const reservationId = workspaceReservationIdSchema.make(
      crypto.randomUUID()
    );
    let minute = 0;

    /** One pass with its payment attempts, each a minute after the last. */
    const insertPass = async ({
      attempts,
      complimentary = false,
      gift = false,
      renews,
      unlimited = false,
    }: Pass) => {
      const passId = orderIdSchema.make(crypto.randomUUID());
      await database.pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state)
         values ($1, 'pass-purchase', 'synthetic-customer', $2, 'not_started')`,
        [passId, complimentary ? "complimentary" : "pending"]
      );
      await database.pool.query(
        `insert into pass_purchases
          (id, buyer_account_id, holder_account_id, renews_pass_id, product, tier,
           entry_count, unlimited_coffee, status, valid_from, valid_until, quote,
           locale, created_at)
         values ($1, $2, $3, $4, $5, 'open-space', $6, $7, 'active',
           '2001-08-01', '2001-08-31', '{}', 'en-US', now())`,
        [
          passId,
          buyer,
          gift ? holder : buyer,
          renews ?? null,
          unlimited ? "unlimited" : "entry-pack",
          unlimited ? null : 5,
          unlimited ? false : null,
        ]
      );
      for (const attempt of attempts) {
        minute += 1;
        const provider = attempt.provider ?? "nexi";
        const refunded = attempt.refundedAmountValue ?? null;
        await database.pool.query(
          `insert into payment_attempts
            (order_id, provider, provider_order_id, state, failure_code,
             unpaid_outcome, refund_state, refunded_amount_value, refunded_at,
             amount_value, amount_exponent, currency, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 2, 'CZK', $11)`,
          [
            passId,
            provider,
            provider === "internal" ? null : attempt.providerOrderId,
            attempt.state ?? "paid",
            attempt.failureCode ?? null,
            attempt.unpaidOutcome ?? null,
            attempt.refundState ?? "not_required",
            refunded,
            refunded === null ? null : "2001-08-20T10:00:00Z",
            provider === "internal" ? 0 : (attempt.value ?? 100_000),
            Temporal.Instant.from("2001-08-02T10:00:00Z")
              .add({ minutes: minute })
              .toString(),
          ]
        );
      }
      return passId;
    };

    const run = <A, E>(
      use: (
        administration: IPaymentAdministrationService
      ) => Effect.Effect<A, E>,
      nexi: typeof offline = offline
    ) =>
      Effect.flatMap(PaymentAdministrationService, use).pipe(
        Effect.provide(
          PaymentAdministrationService.Default.pipe(
            Layer.provide(Layer.merge(database.layer, nexi))
          )
        ),
        Effect.runPromise
      );

    const listed = async (window: {
      readonly fromTime?: string;
      readonly toTime?: string;
      readonly maxRecords?: number;
    }) => run((administration) => administration.listOrders(window));

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("admin_pass_orders")
      );
      await database.pool.query(
        "insert into customer_accounts (id) values ($1), ($2)",
        [buyer, holder]
      );
      await Effect.runPromise(
        workspaceFixtures(database.db).reservation({
          stage: { reservation: "confirmed", payment: "paid" },
          overrides: { id: reservationId },
        })
      );
    });
    afterAll(async () => {
      await database?.close();
    });

    test("shows every kind of pass payment with the same status, amount and pass on every surface", async () => {
      const original = await insertPass({
        unlimited: true,
        attempts: [{ providerOrderId: "PASSFIRST" }],
      });
      const renewal = await insertPass({
        unlimited: true,
        renews: original,
        attempts: [{ providerOrderId: "PASSRENEWAL", value: 450_000 }],
      });
      const gift = await insertPass({
        gift: true,
        attempts: [{ providerOrderId: "PASSGIFT" }],
      });
      const retried = await insertPass({
        attempts: [
          {
            providerOrderId: "PASSREFUSED",
            state: "failed",
            failureCode: "nexi_payment_declined",
          },
          {
            providerOrderId: "PASSABANDONED",
            state: "expired",
            ...unpaidOutcomeColumns("abandoned"),
          },
          { providerOrderId: "PASSOPEN", state: "pending" },
        ],
      });
      const late = await insertPass({
        attempts: [
          { providerOrderId: "PASSLATEOWED", refundState: "required" },
          { providerOrderId: "PASSLATERECOVERED" },
        ],
      });
      const refunded = await insertPass({
        attempts: [
          {
            providerOrderId: "PASSREFUNDED",
            refundState: "refunded",
            refundedAmountValue: 100_000,
          },
          {
            providerOrderId: "PASSPARTREFUND",
            refundState: "refunded",
            refundedAmountValue: 40_000,
          },
        ],
      });
      // None of these ever had a Nexi order.
      await insertPass({ complimentary: true, attempts: [] });
      await insertPass({
        attempts: [{ provider: "internal", providerOrderId: "none" }],
      });
      await insertPass({
        attempts: [{ provider: "fio", providerOrderId: "1234567890" }],
      });

      const { items, truncated } = await listed({
        fromTime: "2001-08-01T00:00:00Z",
        toTime: "2001-08-07T00:00:00Z",
      });

      expect(truncated).toBe(false);
      expect(
        items.map(({ link, orderId, passLink }) => [
          orderId,
          passLink?.passId,
          passLink?.state,
          passLink?.refundState,
          passLink?.amount.value,
          link,
        ])
      ).toEqual(
        (
          [
            ["PASSPARTREFUND", refunded, "paid", "refunded", 100_000],
            ["PASSREFUNDED", refunded, "paid", "refunded", 100_000],
            ["PASSLATERECOVERED", late, "paid", "not_required", 100_000],
            ["PASSLATEOWED", late, "paid", "required", 100_000],
            ["PASSOPEN", retried, "pending", "not_required", 100_000],
            ["PASSABANDONED", retried, "expired", "not_required", 100_000],
            ["PASSREFUSED", retried, "failed", "not_required", 100_000],
            ["PASSGIFT", gift, "paid", "not_required", 100_000],
            ["PASSRENEWAL", renewal, "paid", "not_required", 450_000],
            ["PASSFIRST", original, "paid", "not_required", 100_000],
          ] as const
        ).map(([orderId, ...rest]) => [nexiOrderId(orderId), ...rest, null])
      );

      const list = { items, providerAvailable: false, truncated };
      const cli = Schema.encodeSync(AdministrationOrderList)(list).items;
      for (const [index, order] of items.entries()) {
        const website = orderFromWire(
          Schema.decodeUnknownSync(StaffOrder)(
            Schema.encodeSync(StaffOrder)(order)
          )
        );
        const single = await run((administration) =>
          administration.loadOrder(order.orderId)
        );
        // The list, the single order, and the API that dhw and assistants read.
        expect(website.passLink).toEqual(order.passLink);
        expect(single.passLink).toEqual(order.passLink);
        expect(cli[index]?.passLink).toMatchObject({
          passId: order.passLink?.passId,
          amount: order.passLink?.amount,
          statusLabel:
            website.passLink &&
            getAdministrationOrderPaymentStatusLabel(website.passLink, "en-US"),
        });
        expect(Schema.encodeSync(AdministrationOrder)(single).passLink).toEqual(
          cli[index]?.passLink
        );
      }
    });

    test("windows and caps pass and reservation orders together, each order once", async () => {
      const passId = await insertPass({ attempts: [] });
      await database.pool.query(
        `insert into payment_attempts
          (order_id, workspace_reservation_id, provider, provider_order_id, state,
           amount_value, amount_exponent, currency, created_at)
         select case when n % 2 = 0 then $1 else $2 end,
           case when n % 2 = 0 then null else $2 end,
           'nexi', 'MIXED' || lpad(n::text, 2, '0'), 'paid', 1000, 2, 'CZK',
           timestamptz '2002-03-01T00:00:00Z' + n * interval '1 hour'
         from generate_series(0, 11) n`,
        [passId, reservationId]
      );

      // Adjacent windows cover every order exactly once.
      const windows = await Promise.all(
        ["2002-03-01T00:00:00Z", "2002-03-01T06:00:00Z"].map((fromTime) =>
          listed({
            fromTime,
            toTime: Temporal.Instant.from(fromTime)
              .add({ hours: 6 })
              .toString(),
          })
        )
      );
      const ids = windows.flatMap(({ items }) =>
        items.map(({ orderId }) => String(orderId))
      );
      expect(ids).toHaveLength(12);
      expect(new Set(ids).size).toBe(12);

      const newest = await listed({
        fromTime: "2002-03-01T00:00:00Z",
        toTime: "2002-03-02T00:00:00Z",
        maxRecords: 4,
      });
      expect(newest.truncated).toBe(true);
      expect(
        newest.items.map(({ link, orderId, passLink }) => [
          String(orderId),
          link?.reservationId ?? null,
          passLink?.passId ?? null,
        ])
      ).toEqual([
        ["MIXED11", reservationId, null],
        ["MIXED10", null, passId],
        ["MIXED09", reservationId, null],
        ["MIXED08", null, passId],
      ]);
    });

    test("joins Nexi's own orders and operations to the pass they paid for", async () => {
      const passId = await insertPass({
        attempts: [{ providerOrderId: "PASSINNEXI" }],
      });
      const orderId = nexiOrderId("PASSINNEXI");
      const operation = { orderId, operationType: "CAPTURE" };
      const nexi = NexiServiceMock({
        listOrders: () =>
          Effect.succeed([{ orderId, operations: [operation] }]),
        listOperations: () => Effect.succeed([operation, {}]),
      });
      // The window holds no local attempt, so the link comes from the order ID.
      const result = await run(
        (administration) =>
          administration.listOrders({
            fromTime: "2003-01-01T00:00:00Z",
            toTime: "2003-01-02T00:00:00Z",
          }),
        nexi
      );
      const operations = await run(
        (administration) => administration.listOperations({}),
        nexi
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        orderId,
        providerStatus: "available",
        link: null,
        passLink: { passId },
      });
      expect(
        Schema.encodeSync(AdministrationOperationList)(operations).items
      ).toEqual([
        { ...operation, linkedReservationId: null, linkedPassId: passId },
        { linkedReservationId: null, linkedPassId: null },
      ]);
    });
  }
);
