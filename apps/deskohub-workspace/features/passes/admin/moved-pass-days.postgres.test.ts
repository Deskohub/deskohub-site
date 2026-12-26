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
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableSchema,
  DotyposVersionConflict,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { beginUnlimitedPassChange } from "@deskohub/workspace-backend/features/passes/admin/begin-unlimited-pass-change";
import { completePassChange } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import { grantPass } from "@deskohub/workspace-backend/features/passes/admin/grant-pass";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { reconcileUnlimitedPassReleases } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { orderIdSchema } from "@/features/order";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

/**
 * Staff move the last day of a pass to its 11th day and then shorten the pass.
 * The moved booking stays, so Workspace has to keep following it.
 */
describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "a pass day staff moved to a date the member keeps",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const actor = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("moved-days-operator"),
    };
    let customers = 5000;

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("moved_pass_days")
      );
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '4999')",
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

    const addHolder = async () => {
      const id = customerAccountIdSchema.make(crypto.randomUUID());
      const customerId = DotyposCustomerIdSchema.make(String(++customers));
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [id, customerId]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Holder', true, now(), now())`,
        [id, testEmailAddress(`moved-days-${customerId}`)]
      );
      return { id, customerId };
    };

    /** Runs one attempt while the matching writes of a table fail. */
    const failWrites = async (
      table: string,
      condition: string,
      work: () => Promise<unknown>
    ) => {
      await database.pool.query(
        `create function fail_write() returns trigger language plpgsql as
         $$ begin raise exception 'Synthetic failed write'; end $$`
      );
      await database.pool.query(
        `create trigger fail_write before update on ${table} for each row
         when (${condition}) execute function fail_write()`
      );
      await work()
        .catch(() => undefined)
        .finally(() =>
          database.pool.query("drop function fail_write() cascade")
        );
    };

    const start = getWorkspaceDate(Temporal.Now.instant()).add({ days: 2 });
    const at = (day: number) =>
      plainDateStringSchema.make(start.add({ days: day }).toString());
    const movedTo = 10;

    const grantWithMovedDay = async () => {
      const holder = await addHolder();
      const provider = makeInMemoryDotypos({
        tables: [
          Schema.decodeUnknownSync(DotyposTableSchema)({
            id: "4144",
            _cloudId: "1",
            display: true,
            enabled: true,
            name: "Synthetic table",
            seats: "3",
            tags: ["cowork:open-space"],
          }),
        ],
      });
      /** Status writes Dotypos refuses until cleared. */
      let refuses = (_input: {
        readonly reservationId: string;
        readonly status: string;
      }) => false;
      /** Runs before each time Workspace reads the bookings of the pass. */
      let beforeRead = () => {};
      const base = Layer.mergeAll(
        database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        Layer.succeed(CurrentAdministrator, actor),
        Layer.succeed(DotyposService, {
          ...provider.service,
          getReservationsByIds: (...input) =>
            Effect.suspend(() => {
              beforeRead();
              return provider.service.getReservationsByIds(...input);
            }),
          setReservationStatusIf: (input) =>
            refuses(input)
              ? Effect.fail(
                  new DotyposVersionConflict({
                    operation: "setReservationStatusIf",
                    message: "Synthetic interruption",
                  })
                )
              : provider.service.setReservationStatusIf(input),
        }),
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(database.layer)
        ),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        }),
        Layer.mock(PassReservationCanceller, {})
      );
      const services = UnlimitedPassWithdrawals.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(UnlimitedPassWithdrawalContracts, {}),
            Layer.mock(AccountingDocumentSnapshots, {}),
            Layer.mock(InvoiceCancellationService, {
              reconcileForPassWithdrawal: () => Effect.void,
            })
          )
        ),
        Layer.provideMerge(base)
      );
      const run = <A, E>(
        effect: Effect.Effect<A, E, Layer.Success<typeof services>>
      ) => Effect.runPromise(effect.pipe(Effect.provide(services)));

      const passId = orderIdSchema.make(crypto.randomUUID());
      const grant = await run(
        grantPass(
          {
            passId,
            requestId: passId,
            reason: "Synthetic grant",
            change: {
              _tag: "grant",
              holderAccountId: holder.id,
              selection: {
                tier: "open-space",
                startDate: at(0),
                coffee: false,
              },
            },
          },
          "en-US"
        )
      );
      expect((await run(completePassChange(grant))).completedAt).not.toBeNull();

      const readDays = async () =>
        (
          await database.pool.query<{
            id: string;
            state: string;
            dotypos_id: string;
          }>(
            `select id, reservation_state as state, dotypos_reservation_id as dotypos_id
             from workspace_reservations where pass_id = $1 order by service_date`,
            [passId]
          )
        ).rows;
      const last = (await readDays()).at(-1);
      assert(last);
      const movedBooking = () => {
        const booking = [...provider.reservations.values()].find(
          ({ id }) => id === last.dotypos_id
        );
        assert(booking);
        return booking;
      };
      const movedBookingTemplate = movedBooking();
      const staffEdit = (change: Partial<DotyposReservation>) => {
        const booking = movedBooking();
        provider.reservations.set(booking.id, { ...booking, ...change });
      };
      const staffMoveTo = (date: string) => {
        const { startsAt, endsAt } = getCoworkReservationInterval(
          "open-space",
          date
        );
        staffEdit({ startDate: startsAt, endDate: endsAt });
      };
      staffMoveTo(at(movedTo));

      let validUntil = at(30);
      const begin = (
        change: Parameters<typeof beginUnlimitedPassChange>[0]["change"]
      ) =>
        run(
          beginUnlimitedPassChange({
            passId,
            requestId: crypto.randomUUID(),
            reason: "Synthetic change",
            change,
          })
        );
      const beginValidity = (days: number) =>
        begin({
          _tag: "validity",
          expectedValidUntil: validUntil,
          lastDay: at(days - 1),
          refundValue: 0,
        });
      const complete = (change: Awaited<ReturnType<typeof begin>>) =>
        run(completePassChange(change));

      return {
        provider,
        run,
        complete,
        beginValidity,
        movedBooking,
        movedId: last.dotypos_id,
        staffMoveTo,
        staffEdit,
        readDays,
        passId,
        refuse: (next: typeof refuses) => {
          refuses = next;
        },
        /** Staff act between the first and the second look at the bookings. */
        afterFirstRead: (staffAct: () => void) => {
          let reads = 0;
          beforeRead = () => {
            if (++reads === 2) staffAct();
          };
        },
        /** Dotypos took the request for the last day twice and answered neither. */
        duplicateLastBooking: async () => {
          const copy = DotyposReservationIdSchema.make("8811");
          provider.reservations.set(copy, { ...movedBooking(), id: copy });
          await database.pool.query(
            `update workspace_reservations
             set reservation_state = 'creating_hold', dotypos_reservation_id = null
             where id = $1`,
            [last.id]
          );
          return (change: Partial<DotyposReservation>) => {
            const booking = provider.reservations.get(copy);
            assert(booking);
            provider.reservations.set(copy, { ...booking, ...change });
          };
        },
        /** How many bookings Dotypos shows for the member on a day of the pass. */
        seatsOn: (day: number) =>
          [...provider.reservations.values()].filter(
            ({ status, startDate, _customerId }) =>
              status !== "CANCELLED" &&
              _customerId === holder.customerId &&
              Date.parse(startDate) ===
                Date.parse(
                  getCoworkReservationInterval("open-space", at(day)).startsAt
                )
          ).length,
        /** Changes how many days the pass lasts. */
        setLength: async (days: number) => {
          const change = await complete(await beginValidity(days));
          expect(change.completedAt).not.toBeNull();
          validUntil = at(days);
        },
        beginCancel: () =>
          begin({
            _tag: "cancel",
            expectedValidUntil: validUntil,
            refundValue: 0,
            sendCancellationEmail: false,
          }),
        transferTo: (recipient: Awaited<ReturnType<typeof addHolder>>) =>
          begin({
            _tag: "reassign",
            expectedHolderAccountId: holder.id,
            expectedHolderVersion: 0,
            holderAccountId: recipient.id,
            holderCustomerId: recipient.customerId,
          }),
        withdraw: (accessEndsOn: string) =>
          database.pool.query(
            "update pass_purchases set status = 'withdrawn', access_ends_on = $2 where id = $1",
            [passId, accessEndsOn]
          ),
        /** The job that releases the days of withdrawn passes. */
        reconcile: () =>
          run(
            reconcileUnlimitedPassReleases({
              now: Temporal.Now.instant(),
              limit: 2,
            })
          ),
        finishWithdrawal: () =>
          run(
            Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
              family.cancel({
                contractId: passId,
                refundAmount: { value: 0, exponent: 2, currency: "CZK" },
                refundBasis: { kind: "full" },
              })
            ).pipe(Effect.result)
          ).then(({ _tag }) => _tag),
        booked: () =>
          [...provider.reservations.values()].filter(
            ({ status }) => status !== "CANCELLED"
          ),
        lastState: async () => (await readDays()).at(-1)?.state,
        /** Other customers take seats on a day of the pass, by default all. */
        fill: (day: number, seats = 3) => {
          const { startsAt, endsAt } = getCoworkReservationInterval(
            "open-space",
            at(day)
          );
          const ids = Array.from({ length: seats }, (_, seat) =>
            DotyposReservationIdSchema.make(String(9_000_000 + seat))
          );
          for (const id of ids)
            provider.reservations.set(id, {
              ...movedBookingTemplate,
              id,
              _customerId: DotyposCustomerIdSchema.make("4999"),
              note: "",
              status: "CONFIRMED",
              startDate: startsAt,
              endDate: endsAt,
            });
          return {
            remove: () => {
              for (const id of ids) provider.reservations.delete(id);
            },
          };
        },
        /** The days the change history names to staff for one reason. */
        namedDays: async (
          reason: "givenAway" | "cancelled" | "passed" | "conflicts"
        ) =>
          (
            await database.pool.query<{ date: string }>(
              `select jsonb_array_elements_text(transfer_progress->$2::text) as date
               from pass_administration_changes where pass_id = $1 order by date`,
              [passId, reason]
            )
          ).rows.map(({ date }) => date),
      };
    };

    test("is cancelled with the pass after the pass was shortened", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(pass.booked()).toHaveLength(29);

      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is not booked again when the pass is extended, and is cancelled with it", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      await pass.setLength(30);
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(pass.booked()).toHaveLength(30);

      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is the only day an extension gives back", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(29);
      await pass.setLength(30);
      expect(pass.booked()).toHaveLength(30);
      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is released when the buyer withdraws after the pass was shortened", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      await pass.withdraw(at(0));
      expect(await pass.finishWithdrawal()).toBe("Failure");
      expect(await pass.reconcile()).toBe(1);
      expect(pass.booked()).toEqual([]);
      expect(await pass.finishWithdrawal()).toBe("Success");
      expect(await pass.reconcile()).toBe(0);
    });

    test("is released by a withdrawal on the last day when staff moved it past the end", async () => {
      const pass = await grantWithMovedDay();
      pass.staffMoveTo(at(31));
      await pass.withdraw(at(30));
      pass.refuse(() => true);
      expect(await pass.finishWithdrawal()).toBe("Failure");
      expect(pass.movedBooking().status).toBe("CONFIRMED");

      pass.refuse(() => false);
      await pass.reconcile();
      expect(await pass.finishWithdrawal()).toBe("Success");
      expect(pass.movedBooking().status).toBe("CANCELLED");
      expect(pass.booked()).toHaveLength(29);
    });

    test.each([
      ["one of its two bookings", false],
      ["both of its bookings", true],
    ])(
      "is released by a withdrawal once staff cancel %s",
      async (_, cancelsBoth) => {
        const pass = await grantWithMovedDay();
        pass.staffMoveTo(at(29));
        const editCopy = await pass.duplicateLastBooking();
        await pass.withdraw(at(0));
        await pass.reconcile();
        await pass.reconcile();
        expect(pass.booked()).toHaveLength(2);
        expect(await pass.finishWithdrawal()).toBe("Failure");

        editCopy({ status: "CANCELLED" });
        if (cancelsBoth) pass.staffEdit({ status: "CANCELLED" });
        await pass.reconcile();
        expect(pass.booked()).toEqual([]);
        expect(await pass.finishWithdrawal()).toBe("Success");
      }
    );

    test("is cancelled by a second shortening that ends before its new date", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      await pass.setLength(movedTo);
      expect(pass.movedBooking().status).toBe("CANCELLED");
      expect(pass.booked()).toHaveLength(movedTo);
    });

    test("is still followed after two shortenings that both keep it", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      await pass.setLength(20);
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is cancelled by the retry when its cancellation failed at first", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      pass.refuse(({ reservationId }) => reservationId === pass.movedId);
      const change = await pass.beginCancel();
      expect((await pass.complete(change)).completedAt).toBeNull();
      expect(pass.booked().map(({ id }) => String(id))).toEqual([pass.movedId]);

      pass.refuse(() => false);
      expect((await pass.complete(change)).completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is still followed when the shortening itself needed a retry", async () => {
      const pass = await grantWithMovedDay();
      pass.refuse(() => true);
      const change = await pass.beginValidity(28);
      expect((await pass.complete(change)).completedAt).toBeNull();
      pass.refuse(() => false);
      expect((await pass.complete(change)).completedAt).not.toBeNull();
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(await pass.lastState()).toBe("confirmed");

      await database.pool.query(
        "update pass_purchases set status = 'withdrawn', access_ends_on = valid_from where id = $1",
        [pass.passId]
      );
      await pass.reconcile();
      expect(pass.booked()).toEqual([]);
    });

    test("stays booked and followed when an extension over it is rolled back", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      pass.refuse(({ status }) => status === "CONFIRMED");
      const change = await pass.beginValidity(30);
      expect((await pass.complete(change)).completedAt).toBeNull();
      await database.pool.query(
        `update workspace_reservations set reservation_hold_expires_at = now() - interval '1 minute'
         where pass_id = $1 and reservation_state = 'confirming'`,
        [pass.passId]
      );
      expect((await pass.complete(change)).failedAt).not.toBeNull();
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(pass.booked()).toHaveLength(29);

      pass.refuse(() => false);
      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("goes to the new holder with the shortened pass", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      const recipient = await addHolder();
      const transferred = await pass.complete(await pass.transferTo(recipient));
      expect(transferred.completedAt).not.toBeNull();
      expect(String(pass.movedBooking()._customerId)).toBe(
        recipient.customerId
      );

      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is cancelled with a pass that ends before it starts, even when staff moved it earlier still", async () => {
      const pass = await grantWithMovedDay();
      pass.staffMoveTo(at(-1));
      const cancelled = await pass.complete(await pass.beginCancel());
      expect(cancelled.completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });

    test("is followed until its new date has passed, and is then left in Dotypos", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      await pass.withdraw(at(movedTo + 1));
      await pass.reconcile();
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(await pass.lastState()).toBe("confirmed");

      pass.staffMoveTo(
        getWorkspaceDate(Temporal.Now.instant())
          .subtract({ days: 1 })
          .toString()
      );
      await pass.reconcile();
      expect(pass.movedBooking().status).toBe("CONFIRMED");
      expect(await pass.lastState()).toBe("cancelled");
      expect(await pass.reconcile()).toBe(0);
      expect(await pass.finishWithdrawal()).toBe("Success");
    });

    const losses = [
      ["staff cancelled", { status: "CANCELLED" }],
      [
        "staff gave to another customer",
        { _customerId: DotyposCustomerIdSchema.make("4999") },
      ],
      [
        "has passed",
        {
          startDate: getWorkspaceDate(Temporal.Now.instant())
            .subtract({ days: 1 })
            .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: "09:00" })
            .toInstant()
            .toString(),
        },
      ],
    ] as const satisfies readonly (readonly [
      string,
      Partial<DotyposReservation>,
    ])[];

    test.each(losses)(
      "is booked again by an extension when its booking %s",
      async (_, loss) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        pass.staffEdit(loss);
        const lost = pass.movedBooking();
        await pass.setLength(30);
        expect(pass.seatsOn(29)).toBe(1);
        expect(pass.movedBooking()).toEqual(lost);
      }
    );

    test.each(losses)(
      "does not hold up a transfer when its booking %s",
      async (_, loss) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        pass.staffEdit(loss);
        const lost = pass.movedBooking();
        const transferred = await pass.complete(
          await pass.transferTo(await addHolder())
        );
        expect(transferred.completedAt).not.toBeNull();
        expect(pass.movedBooking()).toEqual(lost);
        expect(await pass.lastState()).toBe("cancelled");
      }
    );

    test("fails an extension that relied on it once staff cancel its booking", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      pass.refuse(({ status }) => status === "CONFIRMED");
      const change = await pass.beginValidity(30);
      expect((await pass.complete(change)).completedAt).toBeNull();
      pass.staffEdit({ status: "CANCELLED" });
      pass.refuse(() => false);
      expect((await pass.complete(change)).failedAt).not.toBeNull();
      expect(pass.booked()).toHaveLength(28);
    });

    test("stays when a failed extension cancels its own booking on an earlier date", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      const before = pass.booked().map(({ id }) => id);
      pass.refuse(({ status }) => status === "CONFIRMED");
      const change = await pass.beginValidity(30);
      await pass.complete(change);
      const added = pass.booked().find(({ id }) => !before.includes(id));
      assert(added);
      const { startsAt, endsAt } = getCoworkReservationInterval(
        "open-space",
        at(5)
      );
      pass.provider.reservations.set(added.id, {
        ...added,
        startDate: startsAt,
        endDate: endsAt,
      });
      await database.pool.query(
        `update workspace_reservations set reservation_hold_expires_at = now() - interval '1 minute'
         where pass_id = $1 and reservation_state = 'confirming'`,
        [pass.passId]
      );
      expect((await pass.complete(change)).failedAt).not.toBeNull();
      expect(pass.booked().map(({ id }) => id)).toEqual(before);
    });

    test.each([
      ["later", 12],
      ["already past", -4],
    ])(
      "stays when a failed extension cancels its own unsaved booking on a date that is %s",
      async (_, day) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        const before = pass.booked().map(({ id }) => id);
        const change = await pass.beginValidity(30);
        await failWrites(
          "workspace_reservations",
          "new.reservation_state = 'held'",
          () => pass.complete(change)
        );
        const added = pass.booked().find(({ id }) => !before.includes(id));
        assert(added);
        const { startsAt, endsAt } = getCoworkReservationInterval(
          "open-space",
          at(day)
        );
        pass.provider.reservations.set(added.id, {
          ...added,
          startDate: startsAt,
          endDate: endsAt,
        });
        await database.pool.query(
          `update workspace_reservations set reservation_hold_expires_at = now() - interval '1 minute'
           where pass_id = $1 and reservation_state = 'creating_hold'`,
          [pass.passId]
        );
        expect((await pass.complete(change)).failedAt).not.toBeNull();
        expect(pass.booked().map(({ id }) => id)).toEqual(before);
      }
    );

    test.each([
      ["cancelled", losses[0][1]],
      ["givenAway", losses[1][1]],
      ["passed", losses[2][1]],
    ] as const)(
      "is named to staff as %s by the first change that is not refused",
      async (reason, loss) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        pass.staffEdit(loss);
        const others = pass.fill(28);
        await expect(pass.beginValidity(29)).rejects.toThrow();
        // Nothing could tell staff, so the day has not ended either.
        expect(await pass.lastState()).toBe("confirmed");
        expect(await pass.namedDays(reason)).toEqual([]);

        others.remove();
        await pass.setLength(29);
        expect(await pass.lastState()).toBe("cancelled");
        expect(await pass.namedDays(reason)).toEqual([at(29)]);
      }
    );

    test.each([
      ["ends the extension", false],
      ["has to be tried again", true],
    ])(
      "is named to staff when only the rollback finds it given away and %s",
      async (_, isInterrupted) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        const change = await pass.beginValidity(30);
        if (isInterrupted) {
          pass.refuse(() => true);
          expect((await pass.complete(change)).completedAt).toBeNull();
        }
        await database.pool.query(
          `update workspace_reservations set reservation_hold_expires_at = now() - interval '1 minute'
           where pass_id = $1 and reservation_state in ('creating_hold', 'confirming')`,
          [pass.passId]
        );
        pass.afterFirstRead(() => pass.staffEdit(losses[1][1]));
        const { failedAt } = await pass.complete(change);
        expect(failedAt === null).toBe(isInterrupted);
        expect(await pass.namedDays("givenAway")).toEqual([at(29)]);
        expect(await pass.namedDays("conflicts")).toEqual(
          isInterrupted ? [at(28)] : []
        );
      }
    );

    test("ends only together with the note that tells staff why", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      pass.staffEdit(losses[1][1]);
      const change = await pass.beginCancel();
      await failWrites(
        "pass_administration_changes",
        "new.transfer_progress is not null",
        () => pass.complete(change)
      );
      expect(await pass.lastState()).toBe("confirmed");
      expect((await pass.complete(change)).completedAt).not.toBeNull();
      expect(await pass.namedDays("givenAway")).toEqual([at(29)]);
    });

    test("keeps no seat of its own once its booking is gone from Dotypos", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      pass.provider.reservations.delete(pass.movedBooking().id);
      pass.fill(29, 2);
      await pass.setLength(30);
      expect(pass.seatsOn(29)).toBe(1);
    });

    test("is followed again when staff move it back during its cancellation", async () => {
      const pass = await grantWithMovedDay();
      pass.staffMoveTo(at(29));
      const change = await pass.beginValidity(28);
      pass.refuse(({ status }) => status === "CANCELLED");
      expect((await pass.complete(change)).completedAt).toBeNull();
      expect(await pass.lastState()).toBe("cancelling");
      expect(await pass.namedDays("conflicts")).toEqual([at(28), at(29)]);

      pass.refuse(() => false);
      pass.staffMoveTo(at(movedTo));
      expect((await pass.complete(change)).completedAt).not.toBeNull();
      expect(await pass.lastState()).toBe("confirmed");
      expect(await pass.namedDays("conflicts")).toEqual([]);
    });

    test.each([
      ["before the extension gives up", false],
      ["once the extension is being rolled back", true],
    ])(
      "is not the day staff must check when an extension has two bookings, found %s",
      async (_, isRollingBack) => {
        const pass = await grantWithMovedDay();
        await pass.setLength(28);
        const before = pass.booked().map(({ id }) => id);
        const change = await pass.beginValidity(29);
        await failWrites(
          "workspace_reservations",
          "new.reservation_state = 'held'",
          () => pass.complete(change)
        );
        const added = pass.booked().find(({ id }) => !before.includes(id));
        assert(added);
        const expireHold = () =>
          database.pool.query(
            `update workspace_reservations set reservation_hold_expires_at = now() - interval '1 minute'
             where pass_id = $1 and reservation_state = 'creating_hold'`,
            [pass.passId]
          );
        if (isRollingBack) {
          // The rollback starts while Dotypos does not show the booking.
          pass.provider.reservations.delete(added.id);
          await expireHold();
          await pass.complete(change);
          expect(await pass.namedDays("conflicts")).toEqual([at(28)]);
          pass.provider.reservations.set(added.id, added);
        }
        const copy = DotyposReservationIdSchema.make("8811");
        pass.provider.reservations.set(copy, { ...added, id: copy });
        for (let retry = 0; retry < 3; retry++) {
          if (retry === 1) await expireHold();
          expect((await pass.complete(change)).failedAt).toBeNull();
          expect(await pass.namedDays("conflicts")).toEqual([at(28)]);
        }
      }
    );

    test("keeps its cancellation unfinished until a failed database write is retried", async () => {
      const pass = await grantWithMovedDay();
      await pass.setLength(28);
      const change = await pass.beginCancel();
      await failWrites(
        "workspace_reservations",
        `new.reservation_state = 'cancelling' and new.dotypos_reservation_id = '${pass.movedId}'`,
        async () => {
          expect((await pass.complete(change)).completedAt).toBeNull();
        }
      );
      expect((await pass.complete(change)).completedAt).not.toBeNull();
      expect(pass.booked()).toEqual([]);
    });
  }
);
