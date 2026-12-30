import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCustomerIdSchema,
  type DotyposReservation,
  DotyposService,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { NexiService } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceLockSections } from "@deskohub/workspace-backend/db/workspace-locks";
import { CustomerDotyposAdapter } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { AccountingDocumentSnapshots } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshots";
import { PaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { OrderPaymentHandlers } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
import { beginUnlimitedPassChange } from "@deskohub/workspace-backend/features/passes/admin/begin-unlimited-pass-change";
import { completePassChange } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import { grantPass } from "@deskohub/workspace-backend/features/passes/admin/grant-pass";
import { readAdminPassView } from "@deskohub/workspace-backend/features/passes/admin/pass-detail-view";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { readAccountUnlimitedPassHoldings } from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import { listCustomerPasses } from "@deskohub/workspace-backend/features/passes/backend/customer-pass-reads";
import { beginUnlimitedPassPurchase } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { prepareUnlimitedPassRecovery } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-recovery";
import { runScheduledUnlimitedRenewals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-scheduled-renewals";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { Effect, Fiber, Layer, Option, Random, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service";
import { silentCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { DiscountService } from "@/features/discounts/discount.service";
import { type OrderId, orderIdSchema } from "@/features/order";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { currencyCZK } from "@/shared/money/currencies";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { atInstant } from "@/shared/testing/workspace-test-clock.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";
import { PassReminderReads } from "./pass-reminder-reads.service";

/**
 * Moves the test clock on slowly enough for real database work, so a retry's
 * wait ends well inside the renewal's ten minutes.
 */
const letRetriesWait = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    while (fiber.pollUnsafe() === undefined) {
      yield* Effect.promise(() => Bun.sleep(20));
      yield* TestClock.adjust("100 millis");
    }
    return yield* Fiber.join(fiber);
  }).pipe(
    // Without jitter the clock stays on whole milliseconds.
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => 0.5,
      nextIntUnsafe: () => 0,
    })
  );

const makeDesk = (id: string, ...tags: string[]) =>
  Schema.decodeUnknownSync(DotyposTableSchema)({
    id,
    _cloudId: "1",
    display: true,
    enabled: true,
    name: `Desk ${id}`,
    seats: "1",
    tags,
  });
const original = makeDesk("14", "cowork:reserved-desk");
const moved = makeDesk("15", "cowork:reserved-desk");
const third = makeDesk("16", "cowork:reserved-desk");
/** A table no pass can be sold at. */
const lounge = makeDesk("90", "meeting-room");
const lastIndex = 29;

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "the desk of a pass whose days staff moved in Dotypos",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const actor = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("moved-desks-operator"),
    };
    const start = getWorkspaceDate(Temporal.Now.instant());
    const at = (index: number) =>
      plainDateStringSchema.make(start.add({ days: index }).toString());
    let customers = 7000;

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("moved_pass_desks")
      );
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '6999')",
        [actor.accountId]
      );
    });
    // Every in-memory Dotypos restarts its reservation ids.
    beforeEach(() =>
      database.pool.query(
        "truncate workspace_reservations, pass_purchases, orders cascade"
      )
    );
    afterAll(() => database?.close());

    /** A paid Reserved Desk pass at Desk 14 whose first day is `firstDay`. */
    const holdPass = async (firstDay = 0) => {
      const accountId = customerAccountIdSchema.make(crypto.randomUUID());
      const customerId = DotyposCustomerIdSchema.make(String(++customers));
      const email = testEmailAddress(`moved-desks-${customerId}`);
      const passId = orderIdSchema.make(crypto.randomUUID());
      const { pool } = database;
      await pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [accountId, customerId]
      );
      await pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Holder', true, now(), now())`,
        [accountId, email]
      );

      let tables = [original];
      let bookingsUnreadable = false;
      let readToFail: number | undefined;
      let bookingReads = 0;
      let chargeReached = false;
      let tablesUnreadable = false;
      let renewalId: OrderId | undefined;
      const provider = makeInMemoryDotypos({
        tables: [original, moved, third, lounge],
      });
      const unavailable = (operation: "getReservationsByIds" | "getTables") =>
        Effect.fail(new DotyposUnavailable({ operation, reason: "transport" }));
      const session = {
        ...testSessionProfile,
        accountId,
        email,
        deletionRequested: false,
      };
      const base = Layer.mergeAll(
        database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        Layer.succeed(CurrentAdministrator, actor),
        Layer.succeed(DotyposService, {
          ...provider.service,
          getTables: () =>
            tablesUnreadable
              ? unavailable("getTables")
              : Effect.succeed(tables),
          getReservationsByIds: (...input) =>
            Effect.suspend(() =>
              bookingsUnreadable || ++bookingReads === readToFail
                ? unavailable("getReservationsByIds")
                : provider.service.getReservationsByIds(...input)
            ),
        }),
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(database.layer)
        ),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        }),
        Layer.mock(PassReservationCanceller, {}),
        CoworkPassesReleaseGate.fromEvaluation(Effect.succeed(true)),
        Layer.mock(CustomerAuthentication, {}),
        Layer.mock(AdministrationCustomerDirectory, {
          findMany: () => Effect.succeed(new Map()),
        }),
        Layer.mock(CurrentCustomerAccount, {
          requireActive: Effect.succeed(session),
          peek: Effect.succeed({
            kind: "linked",
            session: { ...session, verifiedSignInAt: undefined },
            reviewMarker: "absent",
            account: { accountId, dotyposCustomerId: customerId },
            autoLinked: false,
          }),
        }),
        Layer.mock(CustomerAccountSections, {
          withActiveAccount: (buyer, operation) =>
            Effect.provideService(operation, HeldCustomerAccount, {
              accountId: buyer,
              email,
            }),
        }),
        Layer.mock(CustomerAccountContactService, {}),
        passCheckoutTestServices(Effect.succeed(true)),
        Layer.mock(DiscountService, {
          quote: ({ product, discountableSubtotal }) =>
            Effect.succeed({
              product,
              discountableSubtotal,
              discountedSubtotal: discountableSubtotal,
              totalDiscount: currencyCZK(0),
              discounts: [],
            }),
        })
      );
      const services = PassReminderReads.Default.pipe(
        Layer.provideMerge(AdvisoryAvailabilityInventory.Provider),
        Layer.provideMerge(base)
      );
      const run = <A, E>(
        effect: Effect.Effect<A, E, Layer.Success<typeof services>>
      ) => Effect.runPromise(effect.pipe(Effect.provide(services)));

      const grant = await run(
        grantPass(
          {
            passId,
            requestId: passId,
            reason: "Synthetic grant",
            change: {
              _tag: "grant",
              holderAccountId: accountId,
              selection: { tier: "reserved-desk", startDate: at(firstDay) },
            },
          },
          "en-US"
        )
      );
      expect((await run(completePassChange(grant))).completedAt).not.toBeNull();
      await pool.query(
        `update orders set payment_state = 'paid', paid_at = now() where id = $1`,
        [passId]
      );
      await pool.query(
        `update pass_purchases set buyer_account_id = holder_account_id, gift_issued_at = null,
           gift_claimed_at = null where id = $1`,
        [passId]
      );
      tables = [original, moved, third, lounge];

      const booking = async (index: number) => {
        const { rows } = await pool.query<{ id: string }>(
          `select dotypos_reservation_id as id from workspace_reservations
           where pass_id = $1 and service_date = $2`,
          [passId, at(firstDay + index)]
        );
        const found = [...provider.reservations.values()].find(
          ({ id }) => id === rows[0]?.id
        );
        assert(found);
        return found;
      };
      /** Staff edit one booking of the pass directly in Dotypos. */
      const staffEdit = async (
        index: number,
        change: Partial<DotyposReservation>
      ) => {
        const current = await booking(index);
        provider.reservations.set(current.id, { ...current, ...change });
      };
      const staffMove = async (
        desk: { readonly id: typeof original.id },
        from: number,
        to = from
      ) => {
        for (let index = from; index <= to; index++)
          await staffEdit(index, { _tableId: desk.id });
      };
      /** Another customer takes a desk on a date. */
      const occupy = async (
        desk: { readonly id: typeof original.id },
        date: string
      ) => {
        const template = await booking(0);
        const { startsAt, endsAt } = getCoworkReservationInterval(
          "reserved-desk",
          date
        );
        const id = template.id.constructor(`9${provider.reservations.size}`);
        provider.reservations.set(id, {
          ...template,
          id,
          _customerId: DotyposCustomerIdSchema.make("6999"),
          _tableId: desk.id,
          note: "",
          status: "CONFIRMED",
          startDate: startsAt,
          endDate: endsAt,
        });
      };
      /** The desks Workspace booked for an order's days. */
      const desksOf = async (orderId: string, from = "2000-01-01") =>
        (
          await pool.query<{ desk: string }>(
            `select distinct pass_day_table_id as desk from workspace_reservations
             where pass_id = $1 and service_date >= $2::date`,
            [orderId, from]
          )
        ).rows.map(({ desk }) => desk);

      const accountCard = async (
        instant = Temporal.Now.instant(),
        id: string = passId
      ) => {
        const held = await run(
          atInstant(instant)(readAccountUnlimitedPassHoldings())
        );
        assert(held !== "unavailable");
        const seating = held.find(({ orderId }) => orderId === id)?.seating;
        assert(seating?.kind === "assigned");
        return seating.name;
      };
      const customerList = async (instant = Temporal.Now.instant()) => {
        const { held } = await run(
          atInstant(instant)(listCustomerPasses("en-US"))
        );
        const pass = held.find((item) => item.passId === passId);
        assert(pass?.kind === "unlimited");
        return pass.seatLabel;
      };
      const validUntil = at(firstDay + 30);
      return {
        passId,
        staffEdit,
        staffMove,
        occupy,
        desksOf,
        loseBookings: () => {
          bookingsUnreadable = true;
        },
        loseTables: () => {
          tablesUnreadable = true;
        },
        hideTable: (id: string) => {
          tables = tables.filter((table) => table.id !== id);
        },
        /** Dotypos fails one of its next reads of bookings by number, once. */
        failRead: (which: number) => {
          readToFail = bookingReads + which;
        },
        chargeReached: () => chargeReached,
        /** Early access end, as after a withdrawal. */
        endEarly: (accessEndsOn: string) =>
          pool.query(
            "update pass_purchases set status = 'withdrawn', access_ends_on = $2 where id = $1",
            [passId, accessEndsOn]
          ),
        /** `cards` at an instant. */
        cardsAt: async (instant: Temporal.Instant) => [
          await accountCard(instant),
          await customerList(instant),
        ],
        /** The website's card for the paid renewal at an instant. */
        renewalCard: async (instant: Temporal.Instant) => {
          assert(renewalId);
          await pool.query(
            "update orders set payment_state = 'paid', paid_at = now() where id = $1",
            [renewalId]
          );
          await pool.query(
            "update pass_purchases set status = 'active', holder_account_id = $2 where id = $1",
            [renewalId, accountId]
          );
          return accountCard(instant, renewalId);
        },
        /** The website's pass card, then the app's pass list. */
        cards: async () => [await accountCard(), await customerList()],
        /** The desk administration names for each day of the pass. */
        adminDays: async () => {
          const detail = Option.getOrThrow(
            await run(readAdminPassView(passId))
          );
          const labels = new Map(
            detail.deskLabels.map(({ tableId, label }) => [tableId, label])
          );
          return detail.days.map(({ tableId }) =>
            tableId === null ? null : (labels.get(tableId) ?? tableId)
          );
        },
        reminder: async () => {
          const dueDate = at(firstDay + lastIndex - 5);
          const now = Temporal.Instant.from(`${dueDate}T10:00:00Z`);
          const due = await run(
            atInstant(now)(
              Effect.flatMap(PassReminderReads, (reads) =>
                reads.readDue({
                  kind: "unlimited",
                  dueDate,
                  now,
                  passId,
                  holderAccountId: accountId,
                  holderVersion: 0,
                  includeDeskLabel: true,
                })
              )
            )
          );
          const candidate = Option.getOrThrow(due);
          assert(candidate.kind === "unlimited");
          return candidate.deskLabel;
        },
        /** The holder extends the pass on the website, in the app or by an assistant. */
        renew: async () => {
          const orderId = orderIdSchema.make(crypto.randomUUID());
          const { outcome } = await run(
            beginUnlimitedPassPurchase({
              orderId,
              locale: "en-US",
              selection: { tier: "reserved-desk", startDate: validUntil },
              renewsPassId: passId,
            })
          );
          expect(outcome._tag).toBe("Success");
          renewalId = orderId;
          return desksOf(orderId);
        },
        /** The extension's holds ran out, then its card payment arrived. */
        recoverRenewal: async () => {
          const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
          assert(renewalId);
          await pool.query(
            `insert into payment_attempts (id, order_id, provider, provider_order_id, state,
               failure_code, amount_value, amount_exponent, currency)
             values ($1, $2, 'nexi', $3, 'expired', 'fixture_expired', 599000, 2, 'CZK')`,
            [attemptId, renewalId, `ur${attemptId.slice(0, 8)}`]
          );
          await pool.query(
            "update orders set active_payment_attempt_id = $2, payment_state = 'expired' where id = $1",
            [renewalId, attemptId]
          );
          await pool.query(
            "update pass_purchases set status = 'void' where id = $1",
            [renewalId]
          );
          expect(
            await run(
              prepareUnlimitedPassRecovery(renewalId, attemptId).pipe(
                WorkspaceLockSections.unlimitedPassRecovery(renewalId)
              )
            )
          ).toBe(true);
          return desksOf(renewalId);
        },
        /** An administrator adds two days. */
        extend: async () => {
          const result = await run(
            Effect.result(
              beginUnlimitedPassChange({
                passId,
                requestId: crypto.randomUUID(),
                reason: "Synthetic extension",
                change: {
                  _tag: "validity",
                  expectedValidUntil: validUntil,
                  lastDay: at(firstDay + 31),
                  refundValue: 0,
                },
              })
            )
          );
          if (result._tag === "Success") return desksOf(passId, validUntil);
          const { failure } = result;
          return "reason" in failure ? failure.reason : failure._tag;
        },
        /** The midnight job renews the pass; stops before it charges the card. */
        renewAutomatically: async () => {
          const attemptId = crypto.randomUUID();
          const termsHash = "a".repeat(64);
          await pool.query(
            `insert into payment_attempts (id, order_id, provider, provider_order_id, state,
               amount_value, amount_exponent, currency)
             values ($1, $2, 'nexi', $3, 'paid', 599000, 2, 'CZK')`,
            [attemptId, passId, `ur${attemptId.slice(0, 8)}`]
          );
          await pool.query(
            "update orders set active_payment_attempt_id = $2, dotypos_customer_id = $3 where id = $1",
            [passId, attemptId, customerId]
          );
          await pool.query(
            "update pass_purchases set auto_renew = true where id = $1",
            [passId]
          );
          const agreementId = crypto.randomUUID();
          await pool.query(
            `insert into unlimited_renewal_agreements
               (id, accepted_attempt_id, account_id, current_pass_id, provider_contract_id,
                next_renewal_on, amount_value, amount_exponent, currency, terms_path, terms_hash,
                quote_fingerprint, accepted_at)
             values ($1, $2, $3, $4, 'synthetic-contract', $5, 599000, 2, 'CZK', '/terms', $6, $6, now())`,
            [agreementId, attemptId, accountId, passId, validUntil, termsHash]
          );
          await pool.query(
            `insert into unlimited_renewal_notices
               (agreement_id, kind, renewal_on, state, sent_at) values ($1, 'reminder', $2, 'sent', now())`,
            [agreementId, validUntil]
          );
          const now = Temporal.PlainDate.from(validUntil)
            .toZonedDateTime("Europe/Prague")
            .add({ minutes: 5 })
            .toInstant();
          const person = { firstName: "Synthetic", lastName: "Holder" };
          const renewalServices = Layer.mergeAll(
            Layer.mock(PaymentSubmitDocuments, {
              forLocale: () =>
                Effect.succeed({
                  unlimitedAutoRenewalOffered: true,
                  termsAndConditions: { hash: termsHash, path: "/terms" },
                }),
            }),
            Layer.mock(AccountingDocumentSnapshots, {
              findPassPurchase: () =>
                Effect.succeed({
                  product: { kind: "unlimited", tier: "reserved-desk" },
                  billing: { purpose: "personal", invoice: "none" },
                }),
            }),
            Layer.mock(CustomerDotyposAdapter, {
              readCustomerProfile: () => Effect.succeed(person),
            }),
            Layer.mock(NexiService, {
              listCustomerContracts: () =>
                Effect.succeed([
                  {
                    contractId: "synthetic-contract",
                    contractType: "MIT_SCHEDULED",
                  },
                ]),
            }),
            Layer.succeed(CheckoutAnalytics, silentCheckoutAnalytics),
            Layer.succeed(OrderPaymentHandlers, {
              byKind: {
                "pass-purchase": {
                  admitProvider: () => {
                    chargeReached = true;
                    return Effect.fail("stop before the charge");
                  },
                },
              },
            })
          );
          await run(
            atInstant(now)(
              letRetriesWait(
                runScheduledUnlimitedRenewals({
                  now,
                  limit: 5,
                  salesOpen: true,
                })
              )
            ).pipe(Effect.provide(renewalServices))
          );
          const { rows } = await pool.query<{ id: string }>(
            "select id from pass_purchases where renews_pass_id = $1",
            [passId]
          );
          if (!rows[0]) return "not renewed";
          renewalId = orderIdSchema.make(rows[0].id);
          return desksOf(renewalId);
        },
      };
    };

    test("stays the booked desk while staff leave the days alone", async () => {
      const pass = await holdPass();
      expect(await pass.cards()).toEqual(["Desk 14", "Desk 14"]);
      expect(await pass.adminDays()).toEqual(Array(30).fill("Desk 14"));
      expect(await pass.reminder()).toBe("Desk 14");
    });

    describe("on a pass card", () => {
      test("is the desk staff moved today to", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0);
        expect(await pass.cards()).toEqual(["Desk 15", "Desk 15"]);
      });

      test("is the desk staff moved the first day of an upcoming pass to", async () => {
        const pass = await holdPass(3);
        await pass.staffMove(moved, 0);
        expect(await pass.cards()).toEqual(["Desk 15", "Desk 15"]);
      });

      test("follows a second move, and a move back", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0);
        await pass.staffMove(third, 0);
        expect(await pass.cards()).toEqual(["Desk 16", "Desk 16"]);
        await pass.staffMove(original, 0);
        expect(await pass.cards()).toEqual(["Desk 14", "Desk 14"]);
      });

      test("stays today's desk when staff moved only a later day", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 1, lastIndex);
        expect(await pass.cards()).toEqual(["Desk 14", "Desk 14"]);
      });

      test("is the next day's desk when staff cancelled today's booking", async () => {
        const pass = await holdPass();
        await pass.staffEdit(0, { status: "CANCELLED" });
        await pass.staffMove(moved, 1);
        expect(await pass.cards()).toEqual(["Desk 15", "Desk 15"]);
      });

      test("is never a desk staff gave to another customer", async () => {
        const pass = await holdPass();
        await pass.staffEdit(0, {
          _customerId: DotyposCustomerIdSchema.make("6999"),
          _tableId: third.id,
        });
        await pass.staffMove(moved, 1);
        expect(await pass.cards()).toEqual(["Desk 15", "Desk 15"]);
      });

      test("stays the last known desk while staff leave the day without a table", async () => {
        const pass = await holdPass();
        await pass.staffEdit(0, { _tableId: undefined });
        expect(await pass.cards()).toEqual(["Desk 14", "Desk 14"]);
      });
    });

    test("changes on the card at midnight in Prague", async () => {
      const pass = await holdPass();
      await pass.staffMove(moved, 4);
      await pass.staffMove(third, 5);
      const midnight = Temporal.PlainDate.from(at(5))
        .toZonedDateTime("Europe/Prague")
        .toInstant();
      expect(
        await pass.cardsAt(midnight.subtract({ milliseconds: 1 }))
      ).toEqual(["Desk 15", "Desk 15"]);
      expect(await pass.cardsAt(midnight)).toEqual(["Desk 16", "Desk 16"]);
    });

    test("stays the last allowed day's desk on the card of a pass that ended early", async () => {
      const pass = await holdPass();
      await pass.staffMove(moved, 2);
      await pass.staffMove(third, 3, lastIndex);
      await pass.endEarly(at(3));
      const noon = (index: number) =>
        Temporal.Instant.from(`${at(index)}T11:00:00Z`);
      expect(await pass.cardsAt(noon(2))).toEqual(["Desk 15", "Desk 15"]);
      expect((await pass.cardsAt(noon(5)))[0]).toBe("Desk 15");
    });

    describe("when Dotypos cannot say which desk it is", () => {
      test.each([
        ["the bookings cannot be read", "loseBookings"],
        ["the tables cannot be read", "loseTables"],
      ] as const)("is left out while %s", async (_label, lose) => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0, lastIndex);
        pass[lose]();
        expect(await pass.cards()).toEqual([undefined, undefined]);
        expect(await pass.reminder()).toBeUndefined();
      });

      test("is left out when its new table is not listed", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0, lastIndex);
        pass.hideTable(moved.id);
        expect(await pass.cards()).toEqual([undefined, undefined]);
        expect(await pass.reminder()).toBeUndefined();
        expect((await pass.adminDays())[0]).toBe(moved.id);
      });

      test("is unknown to administration while the bookings cannot be read", async () => {
        const pass = await holdPass();
        pass.loseBookings();
        expect(await pass.adminDays()).toEqual(Array(30).fill(null));
      });
    });

    test("is shown to administration for each day where staff put it", async () => {
      const pass = await holdPass();
      await pass.staffMove(moved, 3);
      await pass.staffMove(third, 4);
      await pass.staffMove(original, 4);
      await pass.staffEdit(5, { status: "CANCELLED" });
      const { startsAt, endsAt } = getCoworkReservationInterval(
        "reserved-desk",
        at(40)
      );
      await pass.staffEdit(6, { startDate: startsAt, endDate: endsAt });
      expect((await pass.adminDays()).slice(2, 8)).toEqual([
        "Desk 14",
        "Desk 15",
        "Desk 14",
        null,
        null,
        "Desk 14",
      ]);
    });

    describe("in the ending reminder", () => {
      test("is the last day's desk, which the extension keeps", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 10, lastIndex);
        expect(await pass.reminder()).toBe("Desk 15");
      });

      test("ignores a day staff moved for one date only", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0);
        expect(await pass.reminder()).toBe("Desk 14");
      });
    });

    describe.each([
      ["the holder's extension", "renew"],
      ["the automatic renewal", "renewAutomatically"],
      ["an administrator's extension", "extend"],
    ] as const)("in %s", (_label, continuePass) => {
      test("is the desk staff moved the remaining days to", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 10, lastIndex);
        expect(await pass[continuePass]()).toEqual(["15"]);
      });

      test("is the last of two moves", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 5, lastIndex);
        await pass.staffMove(third, 20, lastIndex);
        expect(await pass[continuePass]()).toEqual(["16"]);
      });

      test("is the first desk again after staff moved the days back", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0, lastIndex);
        await pass.staffMove(original, 20, lastIndex);
        expect(await pass[continuePass]()).toEqual(["14"]);
      });

      test("is unchanged by a move of the first day only", async () => {
        const pass = await holdPass();
        await pass.staffMove(moved, 0);
        expect(await pass[continuePass]()).toEqual(["14"]);
      });

      test("falls back to the pass's own desk when the last day sits at a table no pass can use", async () => {
        const pass = await holdPass();
        await pass.staffMove(third, 0, 27);
        await pass.staffMove(lounge, lastIndex);
        await pass.staffMove(moved, 28);
        expect(await pass[continuePass]()).toEqual(["15"]);
      });
    });

    test("is the moved desk when a late payment revives the holder's extension", async () => {
      const pass = await holdPass();
      expect(await pass.renew()).toEqual(["14"]);
      await pass.staffMove(moved, 10, lastIndex);
      expect(await pass.recoverRenewal()).toEqual(["15"]);
    });

    describe("when staff moved every day to a table no pass can use", () => {
      test.each([
        ["the holder's extension", "renew"],
        ["the automatic renewal", "renewAutomatically"],
        ["an administrator's extension", "extend"],
      ] as const)("is the booked desk again in %s", async (_label, next) => {
        const pass = await holdPass();
        await pass.staffMove(lounge, 0, lastIndex);
        await pass.occupy(moved, at(40));
        expect(await pass[next]()).toEqual(["14"]);
      });

      test("is not another desk while the booked one is taken", async () => {
        const pass = await holdPass();
        await pass.staffMove(lounge, 0, lastIndex);
        await pass.occupy(original, at(30));
        expect(await pass.extend()).toBe("capacity");
        expect(await pass.renewAutomatically()).toBe("not renewed");
      });
    });

    test("is any free desk in an administrator's extension once staff cancelled every day", async () => {
      const pass = await holdPass();
      for (let index = 0; index <= lastIndex; index++)
        await pass.staffEdit(index, { status: "CANCELLED" });
      await pass.occupy(original, at(30));
      expect(await pass.renewAutomatically()).toBe("not renewed");
      expect(await pass.extend()).toEqual(["15"]);
    });

    test.each([
      ["choosing the desk", 1],
      ["checking the held days before the charge", 2],
    ])(
      "survives a brief Dotypos error while %s in the automatic renewal",
      async (_label, read) => {
        const pass = await holdPass();
        await pass.staffMove(moved, 10, lastIndex);
        pass.failRead(read);
        expect(await pass.renewAutomatically()).toEqual(["15"]);
        expect(pass.chargeReached()).toBe(true);
      }
    );

    test.each([
      ["the holder's extension", "renew"],
      ["an automatic renewal", "renewAutomatically"],
    ] as const)(
      "is named on the card from the first day of %s that had to change it",
      async (_label, renew) => {
        const pass = await holdPass();
        // An automatic renewal keeps a desk the pass had, so staff used 15 once.
        await pass.staffMove(moved, 3);
        await pass.occupy(original, at(40));
        expect(await pass[renew]()).toEqual(["15"]);
        for (const time of [
          `${at(29)}T23:30:00Z`,
          `${at(30)}T11:00:00Z`,
          `${at(59)}T11:00:00Z`,
        ])
          expect(await pass.renewalCard(Temporal.Instant.from(time))).toBe(
            "Desk 15"
          );
      }
    );

    test("is free to change in the holder's extension only when none of the pass's desks is free", async () => {
      const pass = await holdPass();
      await pass.staffMove(moved, 10, lastIndex);
      await pass.occupy(original, at(30));
      await pass.occupy(moved, at(30));
      expect(await pass.extend()).toBe("capacity");
      expect(await pass.renewAutomatically()).toBe("not renewed");
      expect(await pass.renew()).toEqual(["16"]);
    });
  }
);
