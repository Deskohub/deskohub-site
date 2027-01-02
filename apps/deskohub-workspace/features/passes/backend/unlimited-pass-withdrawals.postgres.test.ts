import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  DotyposCustomerIdSchema,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposVersionConflict,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import {
  countHeldPassWithdrawals,
  listHeldPassWithdrawalSummaries,
  listHeldPassWithdrawals,
  readPassWithdrawal,
  retryPassWithdrawal,
} from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { WithdrawalEmails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import {
  type RecordedEnd,
  recordingEnd,
} from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import {
  defaultReservationBillingSelection,
  type ReservationBillingSelection,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { formatPassDayMarker } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import {
  accountingSnapshotKeyIdSchema,
  workspaceAccountingSupplier,
} from "@/features/accounting/accounting-document-snapshot";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { currencyCZK } from "@/shared/money/currencies";
import { redeemPassPromotions } from "@/shared/testing/redeemed-promotions.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type { PassTier } from "../pass-offer";
import { getUnlimitedPassEndDate } from "../unlimited-pass";
import { requireUnlimitedPassWindow } from "./unlimited-pass-orders";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "unlimited_pass_withdrawals"
);
const paidAt = "2027-03-24T12:00:00Z";
const beforeStart = Temporal.Instant.from("2027-03-26T22:55:00Z");
// The UTC date is still March 27, but the second service day has started.
const secondDay = Temporal.Instant.from("2027-03-27T23:20:00Z");
const amount = currencyCZK(300_050);
const dotyposCustomerId = DotyposCustomerIdSchema.make("1");
const key = {
  id: accountingSnapshotKeyIdSchema.make("WITHDRAWAL_TEST"),
  secret: "synthetic pass withdrawal accounting key",
};

afterEach(() => {
  setSystemTime();
});
afterAll(() => testDatabase?.close());

describe.skipIf(!testDatabase)("Unlimited pass withdrawals on Postgres", () => {
  if (!testDatabase) return;
  const { pool } = testDatabase;
  const accounting = testAccountingStorage(
    testDatabase.layer,
    Layer.succeed(AccountingSnapshotKeyService, {
      getActive: Effect.succeed(key),
      getById: () => Effect.succeed(key),
    })
  );
  const dotypos = makeInMemoryDotypos({ tables: [] });
  let isDotyposDown = false;
  const layer = Layer.mergeAll(
    UnlimitedPassWithdrawals.Default,
    UnlimitedPassWithdrawalContracts.Default,
    WithdrawalRepository.Default
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        testDatabase.layer,
        accounting,
        Layer.mock(InvoiceCancellationService, {
          reconcileForPassWithdrawal: () => Effect.void,
        }),
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.succeed(DotyposService, {
          ...dotypos.service,
          getReservationsByIds: (...input) =>
            isDotyposDown
              ? Effect.fail(
                  new DotyposVersionConflict({
                    operation: "getReservationsByIds",
                    message: "Synthetic Dotypos outage",
                  })
                )
              : dotypos.service.getReservationsByIds(...input),
        })
      )
    )
  );

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | UnlimitedPassWithdrawals
      | UnlimitedPassWithdrawalContracts
      | WithdrawalRepository
      | WorkspaceDatabase
      | WorkspaceDatabaseAdvisoryLock
      | DotyposService
      | AccountingDocumentSnapshots
    >
  ) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

  const seedPass = async (
    paid = amount,
    billing: ReservationBillingSelection = defaultReservationBillingSelection,
    evidence: {
      readonly acceptedAt?: string;
      readonly earlyPerformanceConsent?: boolean;
      readonly deliveredAt?: string | null;
      readonly purchasedAt?: string;
      readonly startDate?: string;
      readonly tier?: PassTier;
    } = {}
  ) => {
    const {
      purchasedAt = paidAt,
      acceptedAt = purchasedAt,
      earlyPerformanceConsent = true,
      deliveredAt = "2027-03-26T20:00:00Z",
      startDate = "2027-03-27",
      tier = "reserved-desk",
    } = evidence;
    const validFrom = plainDateStringSchema.make(startDate);
    const validUntil = getUnlimitedPassEndDate(validFrom);
    const buyer = customerAccountIdSchema.make(crypto.randomUUID());
    const holder = customerAccountIdSchema.make(crypto.randomUUID());
    const id = orderIdSchema.make(crypto.randomUUID());
    const attempt = paymentAttemptIdSchema.make(crypto.randomUUID());
    const internal = paid.value === 0;
    await pool.query("insert into customer_accounts (id) values ($1), ($2)", [
      buyer,
      holder,
    ]);
    await pool.query(
      `insert into orders (id, kind, dotypos_customer_id, payment_state,
         fulfillment_state, active_payment_attempt_id, paid_at, fulfilled_at)
       values ($1, 'pass-purchase', '1', 'paid', 'fulfilled', $2, $3, $3)`,
      [id, attempt, purchasedAt]
    );
    await pool.query(
      `insert into payment_attempts (id, order_id, provider, provider_order_id,
         state, amount_value, amount_exponent, currency)
       values ($1, $2, $3, $4, 'paid', $5, 2, 'CZK')`,
      [
        attempt,
        id,
        internal ? "internal" : "nexi",
        internal ? null : attempt,
        paid.value,
      ]
    );
    await pool.query(
      `insert into pass_purchases (id, buyer_account_id, holder_account_id, product,
         tier, status, valid_from, valid_until, quote, locale, created_at,
         buyer_confirmation_delivered_at, unlimited_coffee)
       values ($1, $2, $3, 'unlimited', $4, 'active',
         $5, $6, '{}', 'en-US', $7, $8, $9)`,
      [
        id,
        buyer,
        holder,
        tier,
        validFrom,
        validUntil,
        purchasedAt,
        deliveredAt,
        tier === "open-space" ? false : null,
      ]
    );
    const days = await pool.query<{ id: string; date: string }>(
      `insert into workspace_reservations (
         checkout_attempt_key, dotypos_customer_id, dotypos_reservation_id,
         author_account_id, reservation_state, payment_state, fulfillment_state,
         reservation_details, locale, pass_id, service_date, pass_day_table_id,
         paid_at, fulfilled_at)
       select uuid_generate_v7(), '1', uuid_generate_v7()::text, $2,
         'confirmed', 'paid', 'fulfilled', '{}', 'en-US', $1,
         $4::date + day, '9', $3, $3
       from generate_series(0, 29) day
       returning dotypos_reservation_id as id, service_date::text as date`,
      [id, buyer, purchasedAt, validFrom]
    );
    for (const { id: bookingId, date } of days.rows) {
      const { startsAt, endsAt } = getCoworkReservationInterval(tier, date);
      const booking = Schema.decodeSync(DotyposReservationSchema)({
        id: bookingId,
        _branchId: "1",
        _cloudId: "1",
        _customerId: "1",
        _tableId: "9",
        startDate: startsAt,
        endDate: endsAt,
        seats: "1",
        status: "CONFIRMED",
      });
      dotypos.reservations.set(booking.id, booking);
    }
    await pool.query(
      `insert into legal_evidence_events (
        order_id, document_key, document_path, document_hash, hash_algorithm,
        accepted, accepted_at, locale, source, acknowledgements)
       values ($1, 'termsAndConditions', '/terms', 'test', 'sha256',
         true, $2, 'en-US', 'payment_submit', $3)`,
      [
        id,
        acceptedAt,
        earlyPerformanceConsent ? { earlyPerformanceConsent: true } : {},
      ]
    );
    const product = { kind: "unlimited", tier } as const;
    await run(
      Effect.gen(function* () {
        const { transaction } = yield* WorkspaceDatabase;
        const snapshots = yield* AccountingDocumentSnapshots;
        yield* transaction(
          snapshots.recordPassPurchase({
            paymentAttemptId: attempt,
            orderId: id,
            dotyposCustomerId,
            locale: "en-US",
            amount: paid,
            snapshot: {
              orderId: id,
              dotyposCustomerId,
              locale: "en-US",
              supplier: workspaceAccountingSupplier,
              buyer:
                billing.purpose === "business"
                  ? billing.buyer
                  : { kind: "person", legalName: "Synthetic Buyer" },
              billing,
              delivery: { email: testEmailAddress("unlimited-buyer") },
              product,
              serviceDate: validFrom,
              quote: {
                product,
                discountableSubtotal: paid,
                discounts: [],
                totalDiscount: currencyCZK(0),
                discountedSubtotal: paid,
              },
            },
          })
        );
      })
    );
    return { id, attempt, buyer, holder };
  };

  const find = (id: string, accountId: CustomerAccountId) =>
    run(
      Effect.flatMap(UnlimitedPassWithdrawalContracts, (contracts) =>
        contracts.find({ contractId: id, accountId, locale: "en-US" })
      )
    );

  const statementFor = async (
    pass: Awaited<ReturnType<typeof seedPass>>,
    submittedAt: Temporal.Instant
  ) => {
    const contract = Option.getOrThrow(await find(pass.id, pass.buyer));
    const assessment = contract.assess(submittedAt);
    if (!assessment.withdrawable) throw new Error(assessment.reason);
    return {
      contract: contract.ref,
      accountId: pass.buyer,
      locale: "en-US" as const,
      contractLabel: contract.label,
      statementName: "Synthetic Buyer",
      submittedAt,
      periodEndsAt: assessment.periodEndsAt,
      paidAmount: contract.paidAmount,
      refundAmount: assessment.refundAmount,
      refundBasis: assessment.refundBasis,
      prepareContract: contract.prepareWithdrawal,
    };
  };

  type Statement = Awaited<ReturnType<typeof statementFor>>;
  const recordWithdrawal = (statement: Statement) =>
    Effect.flatMap(WithdrawalRepository, (repository) =>
      repository.record(statement)
    );
  const record = (statement: Statement) => run(recordWithdrawal(statement));
  const expectRefused = async (statement: Statement) => {
    const error = await run(Effect.flip(recordWithdrawal(statement)));
    expect(error._tag).toBe("WithdrawalContractChangedError");
  };
  const heldUp = () => run(listHeldPassWithdrawals());
  const recordedRetries: RecordedEnd[] = [];
  /** Settles over the real ledger, with emails that always arrive. */
  const retry = (id: OrderId) =>
    run(
      Effect.gen(function* () {
        const unlimited = yield* UnlimitedPassWithdrawals;
        const settlement = WithdrawalService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(WithdrawalRepository, yield* WithdrawalRepository),
              Layer.mock(WithdrawalEmails, {
                sendReceipt: () => Effect.void,
                sendOperatorNotice: () => Effect.void,
              }),
              Layer.succeed(WithdrawableContractFamilies, {
                get: () => unlimited,
              }),
              Layer.mock(CustomerAccountSections, {
                withActiveAccount: (accountId, section) =>
                  Effect.provideService(section, HeldCustomerAccount, {
                    accountId,
                    email: testEmailAddress("withdrawal-retry"),
                  }),
              }),
              Layer.mock(WithdrawalRecording, {})
            )
          )
        );
        return yield* recordingEnd(
          "administration.retryPassWithdrawal",
          retryPassWithdrawal(id),
          recordedRetries
        ).pipe(Effect.provide(settlement));
      })
    );
  /** Records a withdrawal that ends access on 29 March, some hours ago. */
  const withdrawHoursAgo = async (hours: number) => {
    const pass = await seedPass();
    await record(await statementFor(pass, secondDay));
    await pool.query(
      `update contract_withdrawals set submitted_at = now() - make_interval(hours => $2),
         settlement_claimed_at = null
       where contract_id = $1`,
      [pass.id, hours]
    );
    return pass;
  };
  const bookingOn = async (passId: string, date: string) => {
    const { rows } = await pool.query<{ id: string }>(
      `select dotypos_reservation_id as id from workspace_reservations
       where pass_id = $1 and service_date = $2`,
      [passId, date]
    );
    const booking = [...dotypos.reservations.values()].find(
      ({ id }) => id === rows[0]?.id
    );
    if (!booking) throw new Error("Expected a booking");
    return (change: Partial<DotyposReservation>) =>
      dotypos.reservations.set(booking.id, { ...booking, ...change });
  };
  const moveBooking = async (passId: string, from: string, to: string) => {
    const { startsAt, endsAt } = getCoworkReservationInterval(
      "reserved-desk",
      to
    );
    (await bookingOn(passId, from))({ startDate: startsAt, endDate: endsAt });
  };
  const settleCancellation = (statement: Statement) =>
    run(
      Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
        family.cancel({
          contractId: statement.contract.id,
          refundAmount: statement.refundAmount,
          refundBasis: statement.refundBasis,
        })
      )
    );

  const paymentAndCutoff = async (id: string) =>
    (
      await pool.query(
        `select pass_purchases.status, access_ends_on::text, refund_state, refund_target_value,
          refunded_amount_value from pass_purchases
         join orders on orders.id = pass_purchases.id
         join payment_attempts on payment_attempts.id = orders.active_payment_attempt_id
         where pass_purchases.id = $1`,
        [id]
      )
    ).rows[0];

  test("only the buyer can withdraw the gift, and before start all dates are released", async () => {
    const pass = await seedPass();
    expect(await find(pass.id, pass.holder)).toEqual(Option.none());
    const statement = await statementFor(pass, beforeStart);
    expect(statement.refundAmount).toEqual(amount);
    expect(statement.refundBasis).toEqual({ kind: "full" });
    await expectRefused({ ...statement, accountId: pass.holder });
    expect(await record(statement)).toMatchObject({ recorded: true });
    expect(await paymentAndCutoff(pass.id)).toEqual({
      status: "withdrawn",
      access_ends_on: "2027-03-27",
      refund_state: "required",
      refund_target_value: amount.value,
      refunded_amount_value: null,
    });
    // This period is empty even if the new 30-day window starts earlier
    // and covers the withdrawn pass's original start.
    const validFrom = plainDateStringSchema.make("2027-03-26");
    await run(
      Effect.gen(function* () {
        const { transaction } = yield* WorkspaceDatabase;
        yield* transaction(
          requireUnlimitedPassWindow({
            orderId: orderIdSchema.make(crypto.randomUUID()),
            holderAccountId: pass.holder,
            validFrom,
            validUntil: getUnlimitedPassEndDate(validFrom),
          })
        );
      })
    );
  });

  test("records one rounded-down refund across concurrent statements and keeps the current service day", async () => {
    const pass = await seedPass();
    const statement = await statementFor(pass, secondDay);
    expect(statement.refundAmount).toEqual(currencyCZK(280_000));
    expect(statement.refundBasis).toEqual({
      kind: "partial",
      unit: "day",
      unstarted: 28,
      total: 30,
    });
    const results = await Promise.all([record(statement), record(statement)]);
    expect(results.filter((result) => result.recorded)).toHaveLength(1);
    expect(results[0].withdrawal.id).toBe(results[1].withdrawal.id);
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "withdrawn",
      access_ends_on: "2027-03-29",
      refund_state: "required",
      refund_target_value: 280_000,
    });

    await expect(settleCancellation(statement)).rejects.toThrow(
      "still has days to release"
    );
    await pool.query(
      `update workspace_reservations set reservation_state = 'cancelled'
       where pass_id = $1 and service_date > '2027-03-29'`,
      [pass.id]
    );
    await pool.query(
      `update workspace_reservations
       set reservation_state = 'hold_expired', dotypos_reservation_id = null
       where pass_id = $1 and service_date = '2027-03-29'`,
      [pass.id]
    );
    await pool.query(
      `insert into unlimited_pass_day_moves
       (generation, reservation_id, customer_id, source_reservation_id, source_table_id,
        target_reservation_id, target_table_id, requested_at, checked_at)
       select uuid_generate_v7(), id, dotypos_customer_id, dotypos_reservation_id,
         pass_day_table_id, 'synthetic-staged-hold', '10', now(), now()
       from workspace_reservations where pass_id = $1 and service_date = '2027-03-30'`,
      [pass.id]
    );
    await expect(settleCancellation(statement)).rejects.toThrow(
      "still has days to release"
    );
    await pool.query(
      "update unlimited_pass_day_moves set settled_at = now() where target_reservation_id = 'synthetic-staged-hold'"
    );
    // Staff moved a day past the cutoff, and its release has not finished.
    const setFirstDay = (state: string) =>
      pool.query(
        `update workspace_reservations set reservation_state = $2
         where pass_id = $1 and service_date = '2027-03-27'`,
        [pass.id, state]
      );
    await setFirstDay("cancelling");
    await expect(settleCancellation(statement)).rejects.toThrow(
      "still has days to release"
    );
    await setFirstDay("confirmed");
    await settleCancellation(statement);
    const remaining = await pool.query(
      `select service_date::text from workspace_reservations
       where pass_id = $1 and reservation_state = 'confirmed'
       order by service_date`,
      [pass.id]
    );
    expect(remaining.rows).toEqual([
      { service_date: "2027-03-27" },
      { service_date: "2027-03-28" },
    ]);
  });

  // Staff moved days of a pass past its end and the customer withdraws on its
  // last day, but the withdrawal settles only around the midnight, in Prague,
  // that ends the first of the new dates.
  describe.each([
    ["in winter", "2027-02-10", "2027-02-10T23:00:00Z"],
    ["as summer time starts", "2027-03-28", "2027-03-28T22:00:00Z"],
    ["as summer time ends", "2027-10-31", "2027-10-31T23:00:00Z"],
  ])("a last-day withdrawal that settles late %s", (_, movedTo, midnight) => {
    const end = Temporal.PlainDate.from(movedTo);
    const lastDay = end.subtract({ days: 1 });
    const dayBefore = (days: number) => end.subtract({ days }).toString();
    const later = end.add({ days: 4 }).toString();
    const at = (date: Temporal.PlainDate, time: string) =>
      date
        .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: time })
        .toInstant();

    test.each([
      ["one moved day just before it passes", [movedTo], -1, []],
      ["one moved day once it has passed", [movedTo], 0, [movedTo]],
      ["moved days before any passes", [movedTo, later], -1, []],
      ["only the moved days still to come", [movedTo, later], 0, [movedTo]],
      [
        "no moved day once all have passed",
        [movedTo, later],
        5 * 86_400_000,
        [movedTo, later],
      ],
    ] as const)("handles %s", async (_case, movedDates, offset, kept) => {
      const pass = await seedPass(amount, undefined, {
        startDate: dayBefore(30),
        purchasedAt: at(lastDay, "08:00").toString(),
        deliveredAt: at(lastDay, "08:00").toString(),
      });
      for (const [index, date] of movedDates.entries())
        await moveBooking(pass.id, dayBefore(3 + index), date);
      const statement = await statementFor(pass, at(lastDay, "14:00"));
      await record(statement);
      const statuses = async () =>
        Object.fromEntries(
          await Promise.all(
            movedDates.map(async (date, index) => {
              const { rows } = await pool.query<{ id: string }>(
                `select dotypos_reservation_id as id from workspace_reservations
                 where pass_id = $1 and service_date = $2`,
                [pass.id, dayBefore(3 + index)]
              );
              const booking = [...dotypos.reservations.values()].find(
                ({ id }) => id === rows[0]?.id
              );
              return [date, booking?.status] as const;
            })
          )
        );
      const expected = Object.fromEntries(
        movedDates.map((date) => [
          date,
          kept.some((day) => day === date) ? "CONFIRMED" : "CANCELLED",
        ])
      );

      setSystemTime(new Date(Date.parse(midnight) + offset));
      await settleCancellation(statement);
      expect(await statuses()).toEqual(expected);
      // The days that took place before the end stay as they were.
      const { rows: days } = await pool.query<{ count: number }>(
        `select count(*)::int from workspace_reservations
         where pass_id = $1 and reservation_state = 'confirmed'`,
        [pass.id]
      );
      expect(days[0]?.count).toBe(30 - movedDates.length);

      expect((await retry(pass.id)).outcome).toBe("settled");
      expect(await statuses()).toEqual(expected);
    });
  });

  test("tells staff only about withdrawals that should have finished", async () => {
    await pool.query("delete from contract_withdrawals");
    await withdrawHoursAgo(0);
    expect(await run(countHeldPassWithdrawals())).toBe(0);
    const pass = await withdrawHoursAgo(2);
    expect(await run(listHeldPassWithdrawalSummaries())).toMatchObject({
      total: 1,
      withdrawals: [{ passId: pass.id, product: "unlimited" }],
    });

    expect((await retry(pass.id)).outcome).toBe("settled");
    expect(recordedRetries.at(-1)).toEqual({ outcome: "succeeded" });
    expect(await run(countHeldPassWithdrawals())).toBe(0);
    expect((await retry(pass.id)).outcome).toBe("already_settled");
    expect(recordedRetries.at(-1)).toEqual({ outcome: "replayed" });
  });

  test("tells staff why each day of a held-up withdrawal still has a booking", async () => {
    await pool.query("delete from contract_withdrawals");
    const pass = await withdrawHoursAgo(2);
    const setDay = (date: string, change: string) =>
      pool.query(
        `update workspace_reservations set ${change}
         where pass_id = $1 and service_date = $2`,
        [pass.id, date]
      );
    await pool.query(
      `update workspace_reservations set reservation_state = 'cancelled'
       where pass_id = $1 and service_date > '2027-04-02'`,
      [pass.id]
    );
    await moveBooking(pass.id, "2027-03-27", "2027-04-20");
    await moveBooking(pass.id, "2027-03-30", "2027-03-28");
    // Dotypos got the request for 31 March twice, and staff moved one booking.
    const generation = crypto.randomUUID();
    await moveBooking(pass.id, "2027-03-31", "2027-04-21");
    (await bookingOn(pass.id, "2027-03-31"))({
      note: formatPassDayMarker(
        pass.id,
        Temporal.PlainDate.from("2027-03-31"),
        generation
      ),
    });
    const [moved] = [...dotypos.reservations.values()].filter(({ note }) =>
      note?.includes(generation)
    );
    if (!moved) throw new Error("Expected the moved booking");
    for (const [status, date] of [
      ["CONFIRMED", "2027-03-31"],
      ["CANCELLED", "2027-04-22"],
    ] as const) {
      const { startsAt, endsAt } = getCoworkReservationInterval(
        "reserved-desk",
        date
      );
      const id = DotyposReservationIdSchema.make(crypto.randomUUID());
      dotypos.reservations.set(id, {
        ...moved,
        id,
        status,
        startDate: startsAt,
        endDate: endsAt,
      });
    }
    const unknownBooking =
      "reservation_state = 'creating_hold', dotypos_reservation_id = null, pass_day_hold_requested_at = now(), pass_day_hold_generation = uuid_generate_v7()";
    await setDay(
      "2027-03-31",
      `${unknownBooking}, failure_code = 'ambiguous_pass_day_hold', hold_outcome = 'ambiguous'`
    );
    await setDay("2027-03-31", `pass_day_hold_generation = '${generation}'`);
    await setDay("2027-04-01", unknownBooking);
    await pool.query(
      `insert into unlimited_pass_day_moves
       (generation, reservation_id, customer_id, source_reservation_id, source_table_id,
        target_reservation_id, target_table_id, requested_at, checked_at)
       select uuid_generate_v7(), id, dotypos_customer_id, dotypos_reservation_id,
         pass_day_table_id, 'synthetic-unfinished-move', '10', now(), now()
       from workspace_reservations where pass_id = $1 and service_date = '2027-04-02'`,
      [pass.id]
    );

    const { withdrawals } = await heldUp();
    expect(withdrawals).toMatchObject([
      { passId: pass.id, isHeldUp: true, blocker: null, givenAwayDays: [] },
    ]);
    expect(withdrawals[0]?.days.map((day) => ({ ...day }))).toEqual([
      { date: "2027-03-27", reason: "not-cancelled", bookedOn: ["2027-04-20"] },
      { date: "2027-03-29", reason: "not-cancelled", bookedOn: ["2027-03-29"] },
      {
        date: "2027-03-30",
        reason: "moved-to-kept-day",
        bookedOn: ["2027-03-28"],
      },
      {
        date: "2027-03-31",
        reason: "two-bookings",
        bookedOn: ["2027-03-31", "2027-04-21"],
      },
      { date: "2027-04-01", reason: "booking-not-found", bookedOn: [] },
      { date: "2027-04-02", reason: "desk-move", bookedOn: [] },
    ]);
  });

  test("names both bookings of a day whose copy staff edited, until one is cancelled", async () => {
    await pool.query("delete from contract_withdrawals");
    const pass = await withdrawHoursAgo(50);
    const date = "2027-04-01";
    await pool.query(
      `update workspace_reservations set reservation_state = 'cancelled'
       where pass_id = $1 and service_date >= '2027-03-29' and service_date <> $2`,
      [pass.id, date]
    );
    const generation = crypto.randomUUID();
    (await bookingOn(pass.id, date))({
      status: "NEW",
      note: formatPassDayMarker(
        pass.id,
        Temporal.PlainDate.from(date),
        generation
      ),
    });
    const [first] = [...dotypos.reservations.values()].filter(({ note }) =>
      note?.includes(generation)
    );
    if (!first) throw new Error("Expected the booking");
    const id = DotyposReservationIdSchema.make(crypto.randomUUID());
    dotypos.reservations.set(id, { ...first, id, seats: "2" });
    await pool.query(
      `update workspace_reservations set reservation_state = 'creating_hold',
         dotypos_reservation_id = null, pass_day_hold_generation = $2,
         pass_day_hold_requested_at = now() - interval '50 hours'
       where pass_id = $1 and service_date = $3`,
      [pass.id, generation, date]
    );

    for (const _attempt of [1, 2])
      expect(await retry(pass.id)).toMatchObject({
        outcome: "failed",
        withdrawal: {
          isHeldUp: true,
          days: [{ date, reason: "two-bookings", bookedOn: [date, date] }],
        },
      });
    dotypos.reservations.set(first.id, { ...first, status: "CANCELLED" });
    expect((await retry(pass.id)).outcome).toBe("settled");
    expect(dotypos.reservations.get(id)?.status).toBe("CANCELLED");
  });

  test("keeps a held-up withdrawal visible while Dotypos can't be read or the pass is changing", async () => {
    await pool.query("delete from contract_withdrawals");
    const pass = await withdrawHoursAgo(2);
    isDotyposDown = true;
    try {
      expect((await heldUp()).withdrawals).toMatchObject([
        { passId: pass.id, blocker: "dotypos-unavailable", days: [] },
      ]);
      expect(await retry(pass.id)).toMatchObject({
        outcome: "failed",
        withdrawal: { settlement: "needs_attention" },
      });
    } finally {
      isDotyposDown = false;
    }
    await pool.query(
      `insert into pass_administration_changes
         (request_id, pass_id, actor_account_id, actor_account_email, reason, change, requested_at)
       values (uuid_generate_v7(), $1, $2, $3, 'Synthetic change', '{"_tag":"cancel"}', now())`,
      [pass.id, pass.buyer, testEmailAddress("held-withdrawal-operator")]
    );
    expect((await heldUp()).withdrawals).toMatchObject([
      { passId: pass.id, blocker: "pass-change", days: [] },
    ]);
    expect((await retry(pass.id)).outcome).toBe("failed");
    // The server tries the failed step again on its schedule.
    expect(recordedRetries.at(-1)).toEqual({ outcome: "pending" });
  });

  test("lets staff finish a withdrawal at once and names the days given to another customer", async () => {
    await pool.query("delete from contract_withdrawals");
    const pass = await withdrawHoursAgo(2);
    await moveBooking(pass.id, "2027-04-05", "2027-04-25");
    (await bookingOn(pass.id, "2027-04-05"))({
      _customerId: DotyposCustomerIdSchema.make("77"),
    });
    expect(await retry(pass.id)).toMatchObject({
      outcome: "settled",
      withdrawal: {
        isHeldUp: false,
        settlement: "settled",
        days: [],
        givenAwayDays: [{ date: "2027-04-05", bookedOn: ["2027-04-25"] }],
      },
    });
    isDotyposDown = true;
    const unread = await run(readPassWithdrawal(pass.id));
    isDotyposDown = false;
    expect(Option.getOrThrow(unread).givenAwayDays).toEqual([
      { date: "2027-04-05", bookedOn: [] },
    ]);
    const { rows } = await pool.query<{ date: string }>(
      `select service_date::text as date from workspace_reservations
       where pass_id = $1 and reservation_state = 'confirmed' order by service_date`,
      [pass.id]
    );
    expect(rows.map(({ date }) => date)).toEqual(["2027-03-27", "2027-03-28"]);
    expect((await heldUp()).withdrawals).toEqual([]);
  });

  test("leaves a smaller back-office refund recorded and requires the remainder", async () => {
    const pass = await seedPass();
    await pool.query(
      `update payment_attempts set refund_state = 'refunded',
       refunded_amount_value = 10000, refunded_at = $2 where id = $1`,
      [pass.attempt, paidAt]
    );
    await record(await statementFor(pass, secondDay));
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      refund_state: "required",
      refund_target_value: 280_000,
      refunded_amount_value: 10_000,
    });
  });

  test("preserves an existing full refund obligation", async () => {
    const pass = await seedPass();
    await pool.query(
      "update payment_attempts set refund_state = 'required' where id = $1",
      [pass.attempt]
    );
    const statement = await statementFor(pass, secondDay);
    await record(statement);
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      refund_state: "required",
      refund_target_value: amount.value,
    });
  });

  test("keeps the cancellation pending when the ledger cutoff is missing", async () => {
    const pass = await seedPass();
    const statement = await statementFor(pass, secondDay);
    await record(statement);
    await pool.query(
      "update pass_purchases set access_ends_on = null where id = $1",
      [pass.id]
    );
    await expect(settleCancellation(statement)).rejects.toThrow(
      "pass or its cutoff is missing"
    );
  });

  test("rolls back the cutoff, refund and promotions when the withdrawal statement cannot be recorded", async () => {
    const pass = await seedPass();
    const { claims } = await redeemPassPromotions(testDatabase, {
      orderId: pass.id,
      paymentAttemptId: pass.attempt,
      promotion: "voucher",
    });
    const statement = await statementFor(pass, beforeStart);
    const error = await run(
      Effect.flip(
        // Postgres refuses a zero byte, so only the statement's insert fails.
        recordWithdrawal({ ...statement, contractLabel: "\u0000" })
      )
    );
    expect(error._tag).toBe("EffectDrizzleQueryError");
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "active",
      access_ends_on: null,
      refund_state: "not_required",
      refund_target_value: null,
    });
    const kept = { state: "redeemed", releaseReason: null, releasedAt: null };
    expect(await claims()).toEqual([kept, kept]);
  });

  test("refuses a previously quoted pass once its status changes", async () => {
    const pass = await seedPass();
    const statement = await statementFor(pass, secondDay);
    await pool.query(
      "update pass_purchases set status = 'cancelled' where id = $1",
      [pass.id]
    );
    await expectRefused(statement);
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "cancelled",
      access_ends_on: null,
      refund_state: "not_required",
    });
  });

  test("withdraws a zero-payment pass without creating a provider refund", async () => {
    const pass = await seedPass(currencyCZK(0));
    await record(await statementFor(pass, secondDay));
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "withdrawn",
      refund_state: "not_required",
      refund_target_value: null,
    });
  });

  test("counts from confirmation delivery through the extended final day", async () => {
    const pass = await seedPass(amount, defaultReservationBillingSelection, {
      acceptedAt: "2027-03-20T09:00:00Z",
      deliveredAt: "2027-03-27T20:00:00Z",
    });
    const contract = Option.getOrThrow(await find(pass.id, pass.buyer));
    const cutoff = Temporal.Instant.from("2027-04-12T22:00:00Z");
    expect(contract.assess(cutoff.subtract({ milliseconds: 1 }))).toMatchObject(
      {
        withdrawable: true,
        periodEndsAt: cutoff,
      }
    );
    expect(contract.assess(cutoff)).toEqual({
      withdrawable: false,
      reason: "period_ended",
    });
  });

  test("does not offer online withdrawal while buyer confirmation delivery is unknown", async () => {
    const pass = await seedPass(amount, defaultReservationBillingSelection, {
      deliveredAt: null,
    });
    const contract = Option.getOrThrow(await find(pass.id, pass.buyer));
    expect(contract.assess(beforeStart)).toEqual({
      withdrawable: false,
      reason: "not_withdrawable",
    });
  });

  test("rechecks the deadline if an earlier delivery is verified after the quote", async () => {
    const pass = await seedPass();
    const statement = await statementFor(
      pass,
      Temporal.Instant.from("2027-04-08T10:00:00Z")
    );
    await pool.query(
      "update pass_purchases set buyer_confirmation_delivered_at = $2 where id = $1",
      [pass.id, "2027-03-24T18:00:00Z"]
    );
    await expectRefused(statement);
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "active",
      access_ends_on: null,
      refund_state: "not_required",
    });
  });

  test("accepts withdrawal with a full refund when delayed delivery moves service inside the period", async () => {
    const pass = await seedPass(amount, defaultReservationBillingSelection, {
      purchasedAt: "2027-03-01T10:00:00Z",
      deliveredAt: "2027-03-03T10:00:00Z",
      startDate: "2027-03-16",
      earlyPerformanceConsent: false,
    });
    const statement = await statementFor(
      pass,
      Temporal.Instant.from("2027-03-16T10:00:00Z")
    );
    expect(statement).toMatchObject({
      refundAmount: amount,
      refundBasis: { kind: "full" },
    });
    expect(await record(statement)).toMatchObject({ recorded: true });
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "withdrawn",
      access_ends_on: "2027-03-17",
      refund_state: "required",
      refund_target_value: amount.value,
    });
  });

  test("accepts a zero-refund statement on the final day before the tier closes", async () => {
    const pass = await seedPass(amount, defaultReservationBillingSelection, {
      deliveredAt: "2027-04-20T12:00:00Z",
      tier: "open-space",
    });
    const close = Temporal.Instant.from("2027-04-25T22:00:00Z");
    const contract = Option.getOrThrow(await find(pass.id, pass.buyer));
    expect(contract.assess(close)).toEqual({
      withdrawable: false,
      reason: "performance_started",
    });
    const statement = await statementFor(pass, close.subtract({ minutes: 1 }));
    const refundBasis = {
      kind: "partial",
      unit: "day",
      unstarted: 0,
      total: 30,
    };
    expect(statement).toMatchObject({
      refundAmount: currencyCZK(0),
      refundBasis,
    });
    await expectRefused({ ...statement, submittedAt: close });
    expect(await record(statement)).toMatchObject({
      recorded: true,
      withdrawal: { refundBasis },
    });
    await settleCancellation(statement);
    expect(await paymentAndCutoff(pass.id)).toMatchObject({
      status: "withdrawn",
      access_ends_on: "2027-04-26",
      refund_state: "not_required",
      refund_target_value: null,
    });
    const { rows } = await pool.query(
      `select reservation_state from workspace_reservations
       where pass_id = $1 and service_date = '2027-04-25'`,
      [pass.id]
    );
    expect(rows).toEqual([{ reservation_state: "confirmed" }]);
  });

  test.each([0, 24])(
    "accepts an in-time full refund %d hours after service ends without early performance consent",
    async (hours) => {
      const pass = await seedPass(amount, defaultReservationBillingSelection, {
        deliveredAt: "2027-04-20T12:00:00Z",
        earlyPerformanceConsent: false,
        tier: "open-space",
      });
      const close = Temporal.Instant.from("2027-04-25T22:00:00Z");
      const statement = await statementFor(pass, close.add({ hours }));
      expect(statement).toMatchObject({
        refundAmount: amount,
        refundBasis: { kind: "full" },
      });
      expect(await record(statement)).toMatchObject({
        recorded: true,
        withdrawal: { refundAmount: amount, refundBasis: { kind: "full" } },
      });
      await settleCancellation(statement);
      expect(await paymentAndCutoff(pass.id)).toMatchObject({
        status: "withdrawn",
        access_ends_on: "2027-04-26",
        refund_state: "required",
        refund_target_value: amount.value,
      });
    }
  );

  test("refuses consumer withdrawal from a business purchase", async () => {
    const pass = await seedPass(amount, {
      purpose: "business",
      invoice: "required",
      buyer: {
        kind: "business",
        legalName: "Synthetic Business",
        companyId: "12345678",
        address: {
          line1: "Test Street 1",
          city: "Prague",
          postalCode: "180 00",
          country: "CZ",
        },
      },
    });
    const contract = Option.getOrThrow(await find(pass.id, pass.buyer));
    expect(contract.assess(beforeStart)).toEqual({
      withdrawable: false,
      reason: "business_purpose",
    });
  });

  test("refuses a pass day as a standalone reservation withdrawal", async () => {
    const pass = await seedPass();
    const { rows } = await pool.query<{ id: string }>(
      "select id from workspace_reservations where pass_id = $1 limit 1",
      [pass.id]
    );
    const statement = await statementFor(pass, beforeStart);
    const day = rows[0];
    if (!day) throw new Error("Expected a pass day");
    await expectRefused({
      ...statement,
      contract: { kind: "reservation", id: day.id },
      prepareContract: prepareReservationWithdrawal(day.id),
    });
  });

  describe("of a pass that renews automatically", () => {
    const agree = async (
      pass: Awaited<ReturnType<typeof seedPass>>,
      ended: { at: string; reason: string } | null
    ) => {
      await pool.query(
        `insert into unlimited_renewal_agreements (
          accepted_attempt_id, account_id, current_pass_id, provider_contract_id,
          next_renewal_on, amount_value, amount_exponent, currency,
          terms_path, terms_hash, quote_fingerprint, accepted_at, ended_at, end_reason
        ) values ($1, $2, $3, 'synthetic-contract', '2027-04-26', $4, 2, 'CZK',
          '/terms', $5, $5, $6, $7, $8)`,
        [
          pass.attempt,
          pass.buyer,
          pass.id,
          amount.value,
          "a".repeat(64),
          paidAt,
          ended?.at ?? null,
          ended?.reason ?? null,
        ]
      );
    };
    const ending = async (pass: Awaited<ReturnType<typeof seedPass>>) => {
      const { rows } = await pool.query<{
        ended_at: string;
        end_reason: string;
      }>(
        "select ended_at, end_reason from unlimited_renewal_agreements where accepted_attempt_id = $1",
        [pass.attempt]
      );
      return rows.map(({ ended_at, end_reason }) => ({
        at: Temporal.Instant.from(ended_at).toString(),
        reason: end_reason,
      }));
    };

    test("ends the renewal agreement", async () => {
      const pass = await seedPass();
      await agree(pass, null);
      const statement = await statementFor(pass, beforeStart);
      expect(await record(statement)).toMatchObject({ recorded: true });
      expect(await ending(pass)).toEqual([
        { at: beforeStart.toString(), reason: "withdrawn" },
      ]);
    });

    test("keeps when and why the customer already ended the agreement", async () => {
      const pass = await seedPass();
      const earlier = { at: "2027-03-25T10:00:00Z", reason: "customer" };
      await agree(pass, earlier);
      const statement = await statementFor(pass, beforeStart);
      expect(await record(statement)).toMatchObject({ recorded: true });
      expect(await ending(pass)).toEqual([earlier]);
    });
  });

  test.each([
    ["discount", amount],
    ["voucher", amount],
    ["voucher", currencyCZK(0)],
  ] as const)(
    "gives a %s and the first-booking invitation back once after a full withdrawal of a pass paid %o",
    async (promotion, paid) => {
      const pass = await seedPass(paid);
      const { claims, canUseInvitation } = await redeemPassPromotions(
        testDatabase,
        { orderId: pass.id, paymentAttemptId: pass.attempt, promotion }
      );
      expect(await canUseInvitation()).toBe(false);
      const statement = await statementFor(pass, beforeStart);
      const recorded = await Promise.all([
        record(statement),
        record(statement),
      ]);
      expect(recorded.filter(({ recorded }) => recorded)).toHaveLength(1);
      const released = {
        state: "released",
        releaseReason: "customer_withdrawal",
        releasedAt: new Date(beforeStart.epochMilliseconds).toISOString(),
      };
      expect(await claims()).toEqual([released, released]);
      expect(await canUseInvitation()).toBe(true);

      await record({ ...statement, submittedAt: secondDay });
      expect(await claims()).toEqual([released, released]);
    }
  );

  test.each([amount, currencyCZK(0)])(
    "keeps the promotions of a pass paid %o used after a partial withdrawal",
    async (paid) => {
      const pass = await seedPass(paid);
      const { claims, canUseInvitation } = await redeemPassPromotions(
        testDatabase,
        {
          orderId: pass.id,
          paymentAttemptId: pass.attempt,
          promotion: "voucher",
        }
      );
      const statement = await statementFor(pass, secondDay);
      expect(statement.refundBasis.kind).toBe("partial");
      await record(statement);
      const kept = { state: "redeemed", releaseReason: null, releasedAt: null };
      expect(await claims()).toEqual([kept, kept]);
      expect(await canUseInvitation()).toBe(false);
    }
  );

  test("refuses a full-refund statement of a zero-payment pass once its service started", async () => {
    const pass = await seedPass(currencyCZK(0));
    const statement = await statementFor(pass, beforeStart);
    await expectRefused({ ...statement, submittedAt: secondDay });
  });
});
