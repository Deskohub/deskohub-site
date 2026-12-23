import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DotyposTableSchema } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { changePass } from "@deskohub/workspace-backend/features/passes/admin/change-pass";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { CoworkPassesReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { recordedEndOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { orderIdSchema } from "@/features/order";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { currencyCZK } from "@/shared/money/currencies";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { getPassShorteningRefund, passValidityEnd } from "./pass-adjustments";
import { readPassActionData } from "./pass-administration-actions.server";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "changes the pass page offers on disposable PostgreSQL",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const operator = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("pass-form-operator"),
    };
    const today = getWorkspaceDate(Temporal.Now.instant());
    const day = (offset: number) =>
      plainDateStringSchema.make(today.add({ days: offset }).toString());
    const provider = makeInMemoryDotypos({
      tables: [
        Schema.decodeUnknownSync(DotyposTableSchema)({
          id: "4161",
          _cloudId: "1",
          display: true,
          enabled: true,
          name: "Synthetic open space",
          seats: "4",
          tags: ["cowork:open-space"],
        }),
      ],
    });

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("pass_action_data")
      );
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '4160')",
        [operator.accountId]
      );
    });

    afterAll(async () => database?.close());

    const run = (effect) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(
            Layer.mergeAll(
              database.layer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
              Layer.succeed(CurrentAdministrator, operator),
              provider.layer,
              CoworkPassesReleaseGate.fromDecision(true),
              WorkspaceReservationRepository.Default.pipe(
                Layer.provide(database.layer)
              ),
              Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
                listLimitations: () => Effect.succeed([]),
              }),
              Layer.mock(PassReservationCanceller, {})
            )
          )
        )
      );

    const seedHolder = async () => {
      const id = customerAccountIdSchema.make(crypto.randomUUID());
      const email = testEmailAddress(`pass-form-${id.slice(0, 8)}`);
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [id, `pass-form-${id}`]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Holder', true, now(), now())`,
        [id, email]
      );
      return { id, email };
    };

    const seedPass = async (
      holder: string,
      pass: {
        readonly product: "entry-pack" | "unlimited";
        readonly from: number;
        readonly until: number;
        readonly paid?: number;
        readonly renews?: string;
      }
    ) => {
      const passId = orderIdSchema.make(crypto.randomUUID());
      const attemptId = crypto.randomUUID();
      await database.pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at, active_payment_attempt_id)
         values ($1, 'pass-purchase', '4162', 'paid', 'fulfilled', now(), now(), $2)`,
        [passId, attemptId]
      );
      await database.pool.query(
        `insert into payment_attempts (id, order_id, provider, state, provider_order_id, amount_value, amount_exponent, currency)
         values ($1, $2, 'nexi', 'paid', $1, $3, 2, 'CZK')`,
        [attemptId, passId, pass.paid ?? 300_000]
      );
      await database.pool.query(
        `insert into pass_purchases
         (id, buyer_account_id, holder_account_id, product, tier, entry_count, unlimited_coffee, status, valid_from, valid_until, renews_pass_id, quote, locale, created_at)
         values ($1, $2, $2, $3, 'open-space', $4, $5, 'active', $6, $7, $8, '{}', 'en-US', now())`,
        [
          passId,
          holder,
          pass.product,
          pass.product === "entry-pack" ? 5 : null,
          pass.product === "unlimited" ? false : null,
          day(pass.from),
          day(pass.until),
          pass.renews ?? null,
        ]
      );
      return { passId, attemptId };
    };

    const claimEntry = async (
      passId: string,
      holder: string,
      offset: number,
      status: "consumed" | "reserved"
    ) => {
      const reservation = await Effect.runPromise(
        workspaceFixtures(database.db).reservation({
          stage: { reservation: "draft" },
          author: holder,
        })
      );
      await database.pool.query(
        "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, $3, $4)",
        [reservation.id, passId, day(offset), status]
      );
    };

    const refundInNexi = (attemptId: string, value: number) =>
      database.pool.query(
        "update payment_attempts set refund_state = 'refunded', refunded_amount_value = $2, refunded_at = now() where id = $1",
        [attemptId, value]
      );

    const offered = async (passId: string) =>
      (await run(readPassActionData(passId))).adjustment;

    /** What the form suggests for a new last day, from what the page gives it. */
    const suggested = async (passId: string, lastDay: string) => {
      const pass = await offered(passId);
      return Math.min(
        pass.refundLimit,
        getPassShorteningRefund({
          ...pass,
          paid: currencyCZK(pass.paidValue),
          newValidUntil: passValidityEnd(plainDateStringSchema.make(lastDay)),
          credits: pass.refundCredits,
        })
      );
    };

    const refusalOf = (reason: string) => ({
      _tag: "Failure",
      failure: { _tag: "PassChangeRefused", reason },
    });

    const change = (input) =>
      run(
        Effect.result(
          changePass(
            {
              requestId: crypto.randomUUID(),
              reason: "Fixture change",
              change: input,
            },
            "en-US"
          )
        )
      );

    /** An Unlimited pass with every day booked, as the server's changes need. */
    const grantUnlimited = async (email: string, from: number) => {
      const granted = await change({
        _tag: "grant",
        email,
        selection: { tier: "open-space", startDate: day(from), coffee: false },
      });
      expect(granted).toMatchObject({ success: { status: "completed" } });
      return granted.success.passId;
    };

    test("a refund made in Nexi leaves only the rest of the unused share to suggest", async () => {
      const { id } = await seedHolder();
      const { passId, attemptId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await claimEntry(passId, id, -1, "consumed");
      expect((await offered(passId)).cancellationRefund).toBe(240_000);

      await refundInNexi(attemptId, 50_000);
      expect(await offered(passId)).toMatchObject({
        cancellationRefund: 190_000,
        unassignedRefund: 50_000,
        refundLimit: 250_000,
      });
    });

    test("a recorded shortening refund counts once, before and after Nexi pays it", async () => {
      const { id } = await seedHolder();
      const { passId, attemptId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      expect(
        await change({
          _tag: "validity",
          passId,
          expectedValidUntil: day(50),
          lastDay: day(39),
          refundValue: 50_000,
        })
      ).toMatchObject({ _tag: "Success", success: { status: "completed" } });
      const suggestion = { cancellationRefund: 250_000, unassignedRefund: 0 };
      expect(await offered(passId)).toMatchObject(suggestion);

      await refundInNexi(attemptId, 50_000);
      expect(await offered(passId)).toMatchObject(suggestion);
    });

    test.each([
      ["part of the first step", [26, 18], [30_000, 80_000]],
      ["all of the first step", [29, 24, 18], [0, 50_000, 60_000]],
      ["several whole steps", [32, 30, 18], [0, 0, 110_000]],
    ])(
      "a refund made in Nexi that covers %s is taken off only once",
      async (_covers, lastDays, amounts) => {
        const { id } = await seedHolder();
        const { passId, attemptId } = await seedPass(id, {
          product: "unlimited",
          from: 5,
          until: 35,
        });
        await refundInNexi(attemptId, 50_000);
        expect(await suggested(passId, day(18))).toBe(110_000);

        const accepted: number[] = [];
        let validUntil = 35;
        for (const lastDay of lastDays) {
          const refundValue = await suggested(passId, day(lastDay));
          expect(
            await change({
              _tag: "validity",
              passId,
              expectedValidUntil: day(validUntil),
              lastDay: day(lastDay),
              refundValue,
            })
          ).toMatchObject({ success: { status: "completed" } });
          accepted.push(refundValue);
          validUntil = lastDay + 1;
        }
        expect(accepted).toEqual(amounts);
      }
    );

    test("a deleted holder's Unlimited pass offers reassignment and cancellation, not a new last day", async () => {
      const holder = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      const pack = await seedPass(holder.id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await database.pool.query(
        "update customer_accounts set deleted_at = now(), dotypos_customer_id = null where id = $1",
        [holder.id]
      );
      expect((await offered(passId)).refusals).toEqual({
        validity: "holder-unavailable",
        reassign: null,
        cancel: null,
      });
      for (const lastDay of [day(30), day(36)]) {
        expect(
          await change({
            _tag: "validity",
            passId,
            expectedValidUntil: day(35),
            lastDay,
            refundValue: 0,
          })
        ).toMatchObject(refusalOf("holder-unavailable"));
      }
      expect((await offered(pack.passId)).refusals.validity).toBeNull();
      const recipient = await seedHolder();
      expect(
        await change({
          _tag: "reassign",
          passId,
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        })
      ).toMatchObject({ _tag: "Success" });
    });

    test("an expired Entry pack nobody used isn't offered for reassignment", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "entry-pack",
        from: -40,
        until: 0,
      });
      expect((await offered(passId)).offersReassignment).toBe(false);
      await claimEntry(passId, id, -20, "consumed");
      expect(await offered(passId)).toMatchObject({
        offersReassignment: true,
        refusals: { reassign: "first-use" },
      });
    });

    test("a renewed Unlimited pass offers only cancellation", async () => {
      const holder = await seedHolder();
      const { passId } = await seedPass(holder.id, {
        product: "unlimited",
        from: 5,
        until: 35,
      });
      expect((await offered(passId)).refusals).toEqual({
        validity: null,
        reassign: null,
        cancel: null,
      });
      await seedPass(holder.id, {
        product: "unlimited",
        from: 35,
        until: 65,
        renews: passId,
      });

      expect((await offered(passId)).refusals).toEqual({
        validity: "successor-present",
        reassign: "successor-present",
        cancel: null,
      });
    });

    test("the server refuses to extend, shorten or reassign a renewed pass because of its renewal", async () => {
      const holder = await seedHolder();
      const recipient = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      await seedPass(holder.id, {
        product: "unlimited",
        from: 35,
        until: 65,
        renews: passId,
      });
      for (const attempt of [
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(36),
          refundValue: 0,
        },
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(30),
          refundValue: 0,
        },
        {
          _tag: "reassign",
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        },
      ]) {
        expect(await change({ passId, ...attempt })).toMatchObject(
          refusalOf("successor-present")
        );
      }
    });

    test("extending an Unlimited pass stops before the holder's next one", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "unlimited",
        from: 5,
        until: 35,
      });
      await seedPass(id, { product: "unlimited", from: 40, until: 70 });
      expect((await offered(passId)).validityRange).toEqual({
        earliest: day(5),
        latest: day(39),
      });
    });

    test("the server names an overlap with another Unlimited pass", async () => {
      const holder = await seedHolder();
      const recipient = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      await seedPass(holder.id, { product: "unlimited", from: 40, until: 70 });
      await seedPass(recipient.id, {
        product: "unlimited",
        from: 10,
        until: 40,
      });

      for (const attempt of [
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(40),
          refundValue: 0,
        },
        {
          _tag: "reassign",
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        },
        {
          _tag: "grant",
          email: recipient.email,
          selection: { tier: "open-space", startDate: day(12), coffee: false },
        },
      ]) {
        expect(await change({ passId, ...attempt })).toMatchObject(
          refusalOf("overlapping-pass")
        );
      }
    });

    test("a pass change that failed is recorded as failed, and a repeated one as a repeat", async () => {
      const holder = await seedHolder();
      const { passId } = await seedPass(holder.id, {
        product: "entry-pack",
        from: 0,
        until: 90,
      });
      const { adjustment } = await run(readPassActionData(passId));
      const requestId = crypto.randomUUID();
      const cancel = () =>
        run(
          recordedEndOf(
            "AdminPasses.changePass.cancel",
            changePass(
              {
                requestId,
                reason: "Fixture change",
                change: {
                  _tag: "cancel",
                  passId,
                  expectedValidUntil: adjustment.validUntil,
                  refundValue: 0,
                  sendCancellationEmail: false,
                },
              },
              "en-US"
            )
          )
        );

      expect(await cancel()).toEqual({ outcome: "succeeded" });
      expect(await cancel()).toEqual({ outcome: "replayed" });
      await database.pool.query(
        "update pass_administration_changes set completed_at = null, failed_at = now() where request_id = $1",
        [requestId]
      );
      expect(await cancel()).toEqual({
        outcome: "failed",
        failure: "PassChangeFailed",
      });
    });

    test("an ended Unlimited pass has no last day to offer", async () => {
      const { id } = await seedHolder();
      const ended = await seedPass(id, {
        product: "unlimited",
        from: -40,
        until: -10,
      });
      expect((await offered(ended.passId)).validityRange).toBeNull();
      const pack = await seedPass(id, {
        product: "entry-pack",
        from: -40,
        until: -10,
      });
      expect((await offered(pack.passId)).validityRange).toEqual({
        earliest: day(0),
        latest: null,
      });
    });

    test("an Entry pack with a booking held for payment can't be cancelled yet", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await claimEntry(passId, id, 3, "reserved");
      expect((await offered(passId)).refusals).toEqual({
        validity: null,
        reassign: "first-use",
        cancel: "pending-claims",
      });
      expect(
        await change({
          _tag: "cancel",
          passId,
          expectedValidUntil: day(50),
          refundValue: 0,
          sendCancellationEmail: false,
        })
      ).toMatchObject(refusalOf("pending-claims"));
    });
  }
);
