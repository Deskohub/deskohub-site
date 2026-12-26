import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  type DotyposOperation,
  DotyposReservationIdSchema,
  type DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
  DotyposUncertain,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type AdministrationOperationReference,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import { removeUnusedGiftLogins } from "@deskohub/workspace-backend/features/account/backend/auth/unused-gift-logins";
import { AdministrationActionLog } from "@deskohub/workspace-backend/features/admin-cli/administration-action-log.service";
import { recordAdministrationAction } from "@deskohub/workspace-backend/features/admin-cli/administration-action-record";
import { changePass } from "@deskohub/workspace-backend/features/passes/admin/change-pass";
import { reconcilePassChanges } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import type { passActionInputSchema } from "@deskohub/workspace-backend/features/passes/admin/pass-action-input";
import { PassChangeAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import {
  PassReservationCancellationFailed,
  PassReservationCanceller,
} from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { CoworkPassesReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { reconcileUnlimitedPassReleases } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { orderIdSchema } from "@/features/order";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";

type PassChange = (typeof passActionInputSchema.Type)["change"];
type Services =
  | CoworkPassesReleaseGate
  | CurrentAdministrator
  | DotyposService
  | GoogleCalendarWorkspaceLimitationsService
  | PassReservationCanceller
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | WorkspaceReservationRepository;

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "pass changes Dotypos interrupted, on disposable PostgreSQL",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const operator = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("pass-recovery-operator"),
    };
    const start = Temporal.Now.instant();
    const today = getWorkspaceDate(start);
    const day = (offset: number) =>
      plainDateStringSchema.make(today.add({ days: offset }).toString());

    /** The operations Dotypos can't be reached for. */
    let isDown = (_operation: DotyposOperation) => false;
    /** Whether a booking request reaches Dotypos before its answer is lost. */
    let losesCreate: "never" | "with-booking" | "without-booking" = "never";
    /** The day whose request is lost; without it, the first to arrive is. */
    let lostDay: string | undefined;
    /** The reservations whose cancellation is refused. */
    const uncancellable = new Set<string>();
    const cancelled: string[] = [];
    beforeEach(() => {
      isDown = () => false;
      losesCreate = "never";
      lostDay = undefined;
      uncancellable.clear();
      cancelled.length = 0;
    });

    const provider = makeInMemoryDotypos({
      tables: [
        Schema.decodeUnknownSync(DotyposTableSchema)({
          id: "4171",
          _cloudId: "1",
          display: true,
          enabled: true,
          name: "Synthetic open space",
          seats: "60",
          tags: ["cowork:open-space"],
        }),
      ],
    });
    const { service, reservations } = provider;
    const whenUp = <A, E>(
      operation: DotyposOperation,
      answer: Effect.Effect<A, E>
    ) =>
      Effect.suspend(() =>
        isDown(operation)
          ? Effect.fail(new DotyposUnavailable({ operation, reason: "server" }))
          : answer
      );
    const dotypos = DotyposServiceMock({
      ...service,
      // Every seeded holder is linked, so only a new address is looked up.
      findCustomer: () => Effect.succeed({ _tag: "NotFound", matches: [] }),
      createCustomer: ({ email, firstName }) =>
        Effect.succeed(
          Schema.decodeUnknownSync(DotyposCustomerSchema)({
            id: "4173",
            _cloudId: "1",
            email,
            firstName,
            points: "0",
            flags: "0",
            display: true,
            deleted: false,
          })
        ),
      createReservation: (input) =>
        whenUp(
          "createReservation",
          Effect.suspend(() => {
            if (
              lostDay &&
              getWorkspaceDate(
                Temporal.Instant.fromEpochMilliseconds(
                  input.startDate.getTime()
                )
              ).toString() !== lostDay
            )
              return service.createReservation(input);
            const lost = losesCreate;
            losesCreate = "never";
            if (lost === "never") return service.createReservation(input);
            return Effect.andThen(
              lost === "with-booking"
                ? service.createReservation(input)
                : Effect.void,
              Effect.fail(
                new DotyposUncertain({
                  operation: "createReservation",
                  reason: "timeout",
                })
              )
            );
          })
        ),
      listReservations: (input) =>
        whenUp("listReservations", service.listReservations(input)),
      getReservationsByIds: (ids, options) =>
        whenUp(
          "getReservationsByIds",
          service.getReservationsByIds(ids, options)
        ),
      reassignReservationCustomerIfMatches: (input) =>
        whenUp(
          "reassignReservationCustomerIfMatches",
          service.reassignReservationCustomerIfMatches(input)
        ),
      setReservationStatusIf: (input) =>
        whenUp("setReservationStatusIf", service.setReservationStatusIf(input)),
    });

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("pass_recovery")
      );
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '4170')",
        [operator.accountId]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Operator', true, now(), now())`,
        [operator.accountId, operator.email]
      );
    });
    afterAll(async () => database?.close());
    // The sweep takes the longest-waiting changes, so none may stay behind.
    afterEach(async () => {
      await database.pool.query(
        "update pass_administration_changes set failed_at = requested_at + interval '90 days', hold_rollback_at = null where completed_at is null and failed_at is null"
      );
      await database.pool.query(
        "delete from administration_actions where outcome = 'pending'"
      );
    });

    const run = <A, E>(
      effect: Effect.Effect<A, E, Services>,
      at: Temporal.Instant = Temporal.Now.instant()
    ) =>
      Effect.runPromise(
        Effect.andThen(TestClock.setTime(at.epochMilliseconds), effect).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provide(
            Layer.mergeAll(
              database.layer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
              Layer.succeed(CurrentAdministrator, operator),
              dotypos,
              CoworkPassesReleaseGate.fromDecision(true),
              WorkspaceReservationRepository.Default.pipe(
                Layer.provide(database.layer)
              ),
              Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
                listLimitations: () => Effect.succeed([]),
              }),
              Layer.succeed(PassReservationCanceller, {
                cancel: ({ reservationId }) =>
                  Effect.suspend(() => {
                    if (uncancellable.has(reservationId))
                      return Effect.fail(
                        new PassReservationCancellationFailed({
                          cause: "Synthetic refusal",
                        })
                      );
                    cancelled.push(reservationId);
                    return Effect.void;
                  }),
              })
            )
          )
        )
      );

    const later = (duration: Temporal.DurationLike) =>
      Temporal.Now.instant().add(duration);
    /** What the scheduled job does, `after` the request. */
    const sweep = (after: Temporal.DurationLike) =>
      run(reconcilePassChanges(2), later(after));

    /** What staff are shown, `after` the request. */
    const heldUp = (after: Temporal.DurationLike) =>
      run(
        Effect.flatMap(PassChangeAdministration, ({ listHeld }) =>
          listHeld()
        ).pipe(Effect.provide(PassChangeAdministration.Default)),
        later(after)
      );
    /** What the job that releases ended passes does, `after` the request. */
    const release = (after: Temporal.DurationLike) =>
      run(
        reconcileUnlimitedPassReleases({ now: later(after), limit: 10 }),
        later(after)
      );

    /** Makes the change as staff do, recorded like every administrator change. */
    const change = async (
      input: PassChange,
      after: Temporal.DurationLike = { seconds: 0 }
    ) => {
      const requestId = crypto.randomUUID();
      const passId = orderIdSchema.make(
        input._tag === "grant" ? requestId : input.passId
      );
      const operation: AdministrationOperationReference = `AdminPasses.changePass.${input._tag}`;
      const { status } = await run(
        recordAdministrationAction(
          { operation, changedRecordId: passId },
          changePass(
            { requestId, reason: "Fixture change", change: input },
            "en-US"
          ),
          Effect.orDie
        ).pipe(
          Effect.provide(AdministrationActionLog.Default),
          Effect.provideService(CurrentAdministrationCaller, {
            actor: operator,
            channel: { _tag: "AdminUi" },
          })
        ),
        later(after)
      );
      return { passId, status };
    };

    const one = async (text: string, passId: string) =>
      (await database.pool.query(text, [passId])).rows[0];
    /** How the latest change of a pass ended, and what its record says. */
    const outcomeOf = async (passId: string) => ({
      change: (
        await one(
          `select case when completed_at is not null then 'completed'
             when failed_at is not null then 'failed' else 'pending' end as status
           from pass_administration_changes where pass_id = $1
           order by requested_at desc limit 1`,
          passId
        )
      )?.status,
      record: (
        await one(
          `select concat_ws(': ', outcome, failure) as outcome
           from administration_actions where changed_record_id = $1
           order by started_at desc limit 1`,
          passId
        )
      )?.outcome,
    });
    const passOf = (passId: string) =>
      one(
        `select status, holder_account_id as holder, valid_until::text as until
         from pass_purchases where id = $1`,
        passId
      );
    const statesOf = async (passId: string, from: string) =>
      (
        await database.pool.query(
          `select distinct reservation_state as state from workspace_reservations
           where pass_id = $1 and service_date >= $2 order by 1`,
          [passId, from]
        )
      ).rows.map(({ state }) => state);
    /** The pass's bookings Dotypos has not cancelled, by service date. */
    const liveBookings = (passId: string) =>
      [...reservations.values()].filter(
        ({ note, status }) => note?.includes(passId) && status !== "CANCELLED"
      );

    const pending = { change: "pending", record: "pending" };
    const completed = { change: "completed", record: "succeeded" };
    const failed = { change: "failed", record: "failed: PassChangeFailed" };

    const seedHolder = async () => {
      const id = customerAccountIdSchema.make(crypto.randomUUID());
      const email = testEmailAddress(`pass-recovery-${id.slice(0, 8)}`);
      const customerId = `pass-recovery-${id}`;
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [id, customerId]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Holder', true, now(), now())`,
        [id, email]
      );
      return { id, email, customerId };
    };
    type Holder = Awaited<ReturnType<typeof seedHolder>>;
    const grant = ({ email }: Holder) =>
      change({
        _tag: "grant",
        email,
        selection: { tier: "open-space", startDate: day(5), coffee: false },
      });
    const holding = async () => {
      const holder = await seedHolder();
      const { passId, status } = await grant(holder);
      expect(status).toBe("completed");
      return { holder, passId };
    };
    const extend = (passId: string) =>
      change({
        _tag: "validity",
        passId: orderIdSchema.make(passId),
        expectedValidUntil: day(35),
        lastDay: day(37),
        refundValue: 0,
      });
    const cancel = (
      passId: string,
      until = day(35),
      after?: Temporal.DurationLike
    ) =>
      change(
        {
          _tag: "cancel",
          passId: orderIdSchema.make(passId),
          expectedValidUntil: until,
          refundValue: 0,
          sendCancellationEmail: false,
        },
        after
      );

    describe("a booking request Dotypos never answered", () => {
      // Days are booked two at a time, so either request can arrive first.
      test.each([
        ["first", 35],
        ["second", 36],
      ])(
        "an extension is undone once the booking of its %s day hasn't appeared for a day",
        async (_, lost) => {
          const { holder, passId } = await holding();
          losesCreate = "without-booking";
          lostDay = day(lost);
          expect((await extend(passId)).status).toBe("pending");
          // The customer books one of the new days on their own meanwhile.
          const own = await run(
            Effect.suspend(() =>
              service.createReservation({
                customerId: DotyposCustomerIdSchema.make(holder.customerId),
                tableId: DotyposTableIdSchema.make("4171"),
                startDate: new Date(`${day(35)}T08:00:00Z`),
                endDate: new Date(`${day(35)}T16:00:00Z`),
                seats: 1,
                status: "CONFIRMED",
                note: "Synthetic booking of the customer's own",
              })
            )
          );

          await sweep({ minutes: 11 });
          expect(await heldUp({ minutes: 55 })).toEqual({
            total: 0,
            changes: [],
            unreleased: { total: 0, passes: [] },
          });
          await sweep({ hours: 23 });
          expect(await outcomeOf(passId)).toEqual(pending);
          expect(await heldUp({ hours: 23 })).toMatchObject({
            total: 1,
            changes: [
              {
                passId,
                product: "unlimited",
                change: "validity",
                isBeingUndone: true,
                days: [day(lost)],
              },
            ],
          });
          await sweep({ hours: 25 });
          expect(await outcomeOf(passId)).toEqual(failed);
          expect(await heldUp({ hours: 25 })).toMatchObject({ total: 0 });
          expect(await passOf(passId)).toMatchObject({
            status: "active",
            until: day(35),
          });
          expect(liveBookings(passId)).toHaveLength(30);
          expect(reservations.get(own.id)?.status).toBe("CONFIRMED");

          // The pass can be changed again.
          expect((await extend(passId)).status).toBe("completed");
          expect(liveBookings(passId)).toHaveLength(33);
        }
      );

      test("a grant is undone once the booking hasn't appeared for a day", async () => {
        const holder = await seedHolder();
        losesCreate = "without-booking";
        const { passId, status } = await grant(holder);
        expect(status).toBe("pending");
        await sweep({ hours: 25 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(await passOf(passId)).toMatchObject({ status: "void" });
        expect(liveBookings(passId)).toEqual([]);
        expect((await grant(holder)).status).toBe("completed");
      });

      test("a booking that appears hours later is cancelled with the others", async () => {
        const { passId } = await holding();
        losesCreate = "with-booking";
        const known = new Set(reservations.keys());
        expect((await extend(passId)).status).toBe("pending");
        const [late] = [...reservations.values()].filter(
          ({ id }) => !known.has(id)
        );
        if (!late) throw new Error("Dotypos made no booking.");
        reservations.delete(late.id);
        await sweep({ hours: 2 });
        expect(await outcomeOf(passId)).toEqual(pending);
        reservations.set(late.id, late);
        await sweep({ hours: 3 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(reservations.get(late.id)?.status).toBe("CANCELLED");
        expect(liveBookings(passId)).toHaveLength(30);
      });

      test("a day that got two bookings ends once staff cancelled one", async () => {
        const { passId } = await holding();
        losesCreate = "with-booking";
        const known = new Set(reservations.keys());
        expect((await extend(passId)).status).toBe("pending");
        const [made] = [...reservations.values()].filter(
          ({ id }) => !known.has(id)
        );
        if (!made) throw new Error("Dotypos made no booking.");
        const second = {
          ...made,
          id: DotyposReservationIdSchema.make(`${made.id}9`),
        };
        // Staff edited the first, so only its note still tells whose it is.
        reservations.set(made.id, { ...made, seats: "2" });
        reservations.set(second.id, second);
        await sweep({ hours: 2 });
        await sweep({ hours: 25 });
        expect(await outcomeOf(passId)).toEqual(pending);
        expect(reservations.get(second.id)?.status).toBe(made.status);
        reservations.set(second.id, { ...second, status: "CANCELLED" });
        await sweep({ hours: 26 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(liveBookings(passId)).toHaveLength(30);
      });

      test("an unpaid pass's day with two bookings is shown until staff cancel one", async () => {
        const { passId } = await holding();
        const [target] = liveBookings(passId).filter(({ note }) =>
          note?.includes(`${passId}/${day(10)}`)
        );
        if (!target) throw new Error("Dotypos made no booking.");
        const first = { ...target, status: "NEW" as const };
        // Staff moved the second one and changed its seats.
        const second = {
          ...first,
          id: DotyposReservationIdSchema.make(`${target.id}7`),
          seats: "2",
          startDate: `${day(12)}T08:00:00Z`,
          endDate: `${day(12)}T16:00:00Z`,
        };
        reservations.set(first.id, first);
        reservations.set(second.id, second);
        await database.pool.query(
          "update orders set payment_state = 'expired' where id = $1",
          [passId]
        );
        await database.pool.query(
          "update pass_purchases set status = 'void', holds_expire_at = now() where id = $1",
          [passId]
        );
        await database.pool.query(
          `update workspace_reservations set reservation_confirmed_at = null,
             reservation_state = case when service_date = $2 then 'creating_hold' else 'held' end,
             dotypos_reservation_id = case when service_date = $2 then null else dotypos_reservation_id end
           where pass_id = $1`,
          [passId, day(10)]
        );
        const none = { total: 0, passes: [] };

        await release({ minutes: 30 });
        expect((await heldUp({ minutes: 30 })).unreleased).toEqual(none);
        for (const after of [{ hours: 2 }, { hours: 25 }, { hours: 1440 }]) {
          await release(after);
          expect((await heldUp(after)).unreleased).toEqual({
            total: 1,
            passes: [
              {
                passId,
                validFrom: day(5),
                days: [
                  {
                    date: day(10),
                    reason: "two-bookings",
                    bookedOn: [day(10), day(12)],
                  },
                ],
              },
            ],
          });
        }
        // Without Dotypos the day and its reason still show.
        isDown = (operation) => operation === "listReservations";
        expect((await heldUp({ hours: 26 })).unreleased.passes).toMatchObject([
          { days: [{ date: day(10), reason: "two-bookings", bookedOn: [] }] },
        ]);
        isDown = () => false;
        expect(liveBookings(passId)).toHaveLength(2);

        reservations.set(first.id, { ...first, status: "CANCELLED" });
        await release({ hours: 1441 });
        expect((await heldUp({ hours: 1441 })).unreleased).toEqual(none);
        expect(liveBookings(passId)).toEqual([]);
      });

      test("an extension keeps the one booking Dotypos did make", async () => {
        const { passId } = await holding();
        losesCreate = "with-booking";
        expect((await extend(passId)).status).toBe("pending");
        await sweep({ minutes: 5 });
        expect(await outcomeOf(passId)).toEqual(completed);
        expect(await passOf(passId)).toMatchObject({ until: day(38) });
        expect(liveBookings(passId)).toHaveLength(33);
        await sweep({ minutes: 15 });
        expect(liveBookings(passId)).toHaveLength(33);
      });
    });

    describe("an ended pass whose bookings remain", () => {
      const none = { total: 0, passes: [] };
      const bookingOf = (passId: string, offset: number) => {
        const found = [...reservations.values()].find(({ note }) =>
          note?.includes(`${passId}/${day(offset)}`)
        );
        if (!found) throw new Error("Dotypos made no booking.");
        return found;
      };
      const move = (passId: string, offset: number, to: number) => {
        const booking = bookingOf(passId, offset);
        reservations.set(booking.id, {
          ...booking,
          startDate: `${day(to)}T08:00:00Z`,
          endDate: `${day(to)}T16:00:00Z`,
        });
      };
      const abandon = async (passId: string) => {
        await database.pool.query(
          "update orders set payment_state = 'expired' where id = $1",
          [passId]
        );
        await database.pool.query(
          "update pass_purchases set status = 'void', holds_expire_at = now() where id = $1",
          [passId]
        );
        await database.pool.query(
          "update workspace_reservations set reservation_state = 'held', reservation_confirmed_at = null where pass_id = $1",
          [passId]
        );
      };

      test("a cancelled pass keeps a booking staff moved to its last day, unlisted", async () => {
        const { passId } = await holding();
        move(passId, 20, 10);
        expect((await cancel(passId, day(35), { hours: 240 })).status).toBe(
          "completed"
        );
        for (const hours of [240.5, 242, 263]) {
          await release({ minutes: hours * 60 });
          expect((await heldUp({ minutes: hours * 60 })).unreleased).toEqual(
            none
          );
          expect(bookingOf(passId, 20).status).toBe("CONFIRMED");
        }
        // The day has passed: the visit stays, and nothing is left to release.
        await release({ hours: 264 });
        expect((await heldUp({ hours: 264 })).unreleased).toEqual(none);
        expect(await statesOf(passId, day(20))).toEqual(["cancelled"]);
        expect(bookingOf(passId, 20).status).toBe("CONFIRMED");
      });

      test("a kept day staff move past the end of a finished cancellation stays, unlisted", async () => {
        const { passId } = await holding();
        await cancel(passId, day(35), { hours: 240 });
        move(passId, 10, 25);
        isDown = (operation) => operation === "setReservationStatusIf";
        await release({ hours: 242 });
        expect((await heldUp({ hours: 242 })).unreleased).toEqual(none);
        isDown = () => false;
        await release({ hours: 243 });
        expect(bookingOf(passId, 10).status).toBe("CONFIRMED");
      });

      test("a cancelled pass's booking staff moved on is listed after an hour, by its date in Dotypos", async () => {
        const { passId } = await holding();
        move(passId, 20, 10);
        await cancel(passId, day(35), { hours: 240 });
        move(passId, 20, 25);
        isDown = (operation) => operation === "setReservationStatusIf";
        await release({ hours: 240, minutes: 30 });
        expect((await heldUp({ hours: 240, minutes: 30 })).unreleased).toEqual(
          none
        );
        await release({ hours: 242 });
        expect((await heldUp({ hours: 242 })).unreleased).toEqual({
          total: 1,
          passes: [
            {
              passId,
              validFrom: day(5),
              days: [
                {
                  date: day(20),
                  reason: "not-cancelled",
                  bookedOn: [day(25)],
                },
              ],
            },
          ],
        });
        isDown = () => false;
        await release({ hours: 243 });
        expect((await heldUp({ hours: 243 })).unreleased).toEqual(none);
        expect(bookingOf(passId, 20).status).toBe("CANCELLED");
      });

      test.each([
        // The visits of the days that came may have taken place.
        ["cancelled", "CONFIRMED"],
        ["withdrawn", "CONFIRMED"],
        // Nobody paid, so there were no visits.
        ["unpaid", "CANCELLED"],
      ] as const)(
        "a %s pass released days later leaves its past bookings %s and frees today's and later ones",
        async (kind, past) => {
          const { passId } = await holding();
          move(passId, 12, 7);
          move(passId, 7, 13);
          isDown = (operation) => operation === "setReservationStatusIf";
          if (kind === "cancelled")
            expect((await cancel(passId)).status).toBe("pending");
          else if (kind === "unpaid") await abandon(passId);
          else
            await database.pool.query(
              "update pass_purchases set status = 'withdrawn', access_ends_on = valid_from where id = $1",
              [passId]
            );
          await release({ hours: 2 });
          await sweep({ hours: 2 });
          isDown = () => false;
          await sweep({ hours: 240 });
          for (const hours of [240, 241]) await release({ hours });

          const statusOf = (offset: number) => bookingOf(passId, offset).status;
          expect([statusOf(5), statusOf(9), statusOf(12)]).toEqual([
            past,
            past,
            past,
          ]);
          expect([statusOf(7), statusOf(10), statusOf(11)]).toEqual([
            "CANCELLED",
            "CANCELLED",
            "CANCELLED",
          ]);
          expect(await statesOf(passId, day(5))).toEqual(["cancelled"]);
          expect(await heldUp({ hours: 242 })).toEqual({
            total: 0,
            changes: [],
            unreleased: none,
          });
        }
      );

      test("an unpaid pass's bookings Dotypos refuses to cancel show their dates there", async () => {
        const { passId } = await holding();
        await abandon(passId);
        move(passId, 12, 14);
        const gone = bookingOf(passId, 13);
        reservations.set(gone.id, { ...gone, status: "CANCELLED" });
        isDown = (operation) => operation === "setReservationStatusIf";
        await release({ minutes: 30 });
        expect((await heldUp({ minutes: 30 })).unreleased).toEqual(none);
        const daysAfter = async (after: Temporal.DurationLike) => {
          const { unreleased } = await heldUp(after);
          return new Map(
            unreleased.passes[0]?.days.map((listed) => [listed.date, listed])
          );
        };
        const listed = await daysAfter({ hours: 2 });
        expect(listed.get(day(11))).toMatchObject({ bookedOn: [day(11)] });
        expect(listed.get(day(12))).toMatchObject({
          reason: "not-cancelled",
          bookedOn: [day(14)],
        });
        expect(listed.has(day(13))).toBe(false);

        // While Dotypos can't be read, the days still show, without dates.
        isDown = () => true;
        expect((await daysAfter({ hours: 3 })).get(day(12))).toMatchObject({
          reason: "not-cancelled",
          bookedOn: [],
        });
        isDown = () => false;
        for (const hours of [4, 5]) await release({ hours });
        expect((await heldUp({ hours: 5 })).unreleased).toEqual(none);
        expect(liveBookings(passId)).toEqual([]);
      });
    });

    describe("an outage partway through", () => {
      const outage = (from: DotyposOperation, afterCalls: number) => {
        let calls = 0;
        let down = false;
        isDown = (operation) => {
          if (operation === from && ++calls > afterCalls) down = true;
          return down;
        };
      };

      test("a cancelled pass releases its days once Dotypos is back", async () => {
        const { passId } = await holding();
        outage("setReservationStatusIf", 3);
        expect((await cancel(passId)).status).toBe("pending");
        expect(await passOf(passId)).toMatchObject({ status: "cancelled" });
        await sweep({ minutes: 10 });
        expect(await outcomeOf(passId)).toEqual(pending);
        isDown = () => false;
        await sweep({ hours: 5 });
        expect(await outcomeOf(passId)).toEqual(completed);
        expect(liveBookings(passId)).toEqual([]);
      });

      test("a shortened pass releases its last days once Dotypos is back", async () => {
        const { passId } = await holding();
        outage("setReservationStatusIf", 1);
        const shortened = await change({
          _tag: "validity",
          passId,
          expectedValidUntil: day(35),
          lastDay: day(30),
          refundValue: 0,
        });
        expect(shortened.status).toBe("pending");
        isDown = () => false;
        await sweep({ hours: 5 });
        expect(await outcomeOf(passId)).toEqual(completed);
        expect(await passOf(passId)).toMatchObject({ until: day(31) });
        expect(liveBookings(passId)).toHaveLength(26);
      });

      test.each([
        ["within the hold", { minutes: 5 }, completed, day(38), 33],
        [
          "after its new days were due to be paid",
          { hours: 5 },
          completed,
          day(38),
          33,
        ],
      ] as const)(
        "an extension ends when Dotypos is back %s",
        async (_when, after, outcome, until, bookings) => {
          const { passId } = await holding();
          outage("setReservationStatusIf", 1);
          expect((await extend(passId)).status).toBe("pending");
          isDown = () => false;
          await sweep(after);
          expect(await outcomeOf(passId)).toEqual(outcome);
          expect(await passOf(passId)).toMatchObject({ until });
          expect(liveBookings(passId)).toHaveLength(bookings);
        }
      );

      test("a reassignment moves the other days once Dotypos is back", async () => {
        const { holder, passId } = await holding();
        const recipient = await seedHolder();
        outage("reassignReservationCustomerIfMatches", 4);
        const reassigned = await change({
          _tag: "reassign",
          passId,
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        });
        expect(reassigned.status).toBe("pending");
        expect(await passOf(passId)).toMatchObject({ holder: holder.id });
        isDown = () => false;
        await sweep({ hours: 5 });
        expect(await outcomeOf(passId)).toEqual(completed);
        expect(await passOf(passId)).toMatchObject({ holder: recipient.id });
        expect(
          new Set(liveBookings(passId).map(({ _customerId }) => _customerId))
        ).toEqual(new Set([recipient.customerId]));
      });

      test("a reassignment refused once its days had moved gives them back", async () => {
        const { holder, passId } = await holding();
        const recipient = await seedHolder();
        outage("reassignReservationCustomerIfMatches", 4);
        await change({
          _tag: "reassign",
          passId,
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        });
        isDown = () => false;
        await seedPass(recipient.id, "unlimited");
        await sweep({ hours: 1 });
        await sweep({ hours: 2 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(await passOf(passId)).toMatchObject({ holder: holder.id });
        expect(
          new Set(liveBookings(passId).map(({ _customerId }) => _customerId))
        ).toEqual(new Set([holder.customerId]));
      });
    });

    describe("the login of a recipient who had none", () => {
      const newRecipient = () => {
        const id = crypto.randomUUID();
        const email = testEmailAddress(`pass-recovery-new-${id.slice(0, 8)}`);
        return {
          email,
          login: async () =>
            (await one(`select id from auth."user" where email = $1`, email))
              ?.id,
        };
      };
      const cleanUp = (after: Temporal.DurationLike) =>
        run(removeUnusedGiftLogins(later(after)));

      test("goes a month after their grant failed, not while it can be retried", async () => {
        const recipient = newRecipient();
        losesCreate = "without-booking";
        const { passId, status } = await change({
          _tag: "grant",
          email: recipient.email,
          recipientName: "Synthetic Recipient",
          selection: { tier: "open-space", startDate: day(5), coffee: false },
        });
        expect(status).toBe("pending");
        expect(await recipient.login()).toBeDefined();
        expect(await cleanUp({ hours: 24 * 60 })).toBe(0);

        await sweep({ hours: 25 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(await cleanUp({ hours: 24 * 30 })).toBe(0);
        expect(await recipient.login()).toBeDefined();
        expect(await cleanUp({ hours: 24 * 32 })).toBe(1);
        expect(await recipient.login()).toBeUndefined();
      });

      test("goes a month after the reassignment to them failed", async () => {
        const { holder, passId } = await holding();
        const recipient = newRecipient();
        isDown = (operation) =>
          operation === "reassignReservationCustomerIfMatches";
        const { status } = await change({
          _tag: "reassign",
          passId,
          email: recipient.email,
          recipientName: "Synthetic Recipient",
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        });
        expect(status).toBe("pending");
        expect(await cleanUp({ hours: 24 * 60 })).toBe(0);

        // The pass starts before Dotypos is back.
        isDown = () => false;
        await sweep({ hours: 24 * 6 });
        expect(await outcomeOf(passId)).toEqual(failed);
        expect(await cleanUp({ hours: 24 * 37 })).toBe(1);
        expect(await recipient.login()).toBeUndefined();
        expect(await passOf(passId)).toMatchObject({ holder: holder.id });
      });
    });

    const seedPass = async (
      holder: string,
      product: "entry-pack" | "unlimited"
    ) => {
      const passId = orderIdSchema.make(crypto.randomUUID());
      await database.pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, fulfilled_at)
         values ($1, 'pass-purchase', '4172', 'complimentary', 'fulfilled', now())`,
        [passId]
      );
      await database.pool.query(
        `insert into pass_purchases
         (id, buyer_account_id, holder_account_id, product, tier, entry_count, unlimited_coffee, status, valid_from, valid_until, quote, locale, created_at)
         values ($1, $2, $2, $3, 'open-space', $4, $5, 'active', $6, $7, '{}', 'en-US', now())`,
        [
          passId,
          holder,
          product,
          product === "entry-pack" ? 5 : null,
          product === "unlimited" ? false : null,
          day(0),
          day(40),
        ]
      );
      return passId;
    };

    /** An Entry pack with one booked entry on each of the dates. */
    const seedPackBookings = async (offsets: readonly number[]) => {
      const { id } = await seedHolder();
      const passId = await seedPass(id, "entry-pack");
      const ids: string[] = [];
      for (const offset of offsets) {
        const { id: reservationId } = await Effect.runPromise(
          workspaceFixtures(database.db).reservation({
            stage: { reservation: "draft" },
            author: id,
          })
        );
        await database.pool.query(
          "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, $3, 'consumed')",
          [reservationId, passId, day(offset)]
        );
        ids.push(reservationId);
      }
      return { passId, ids };
    };

    test("one Entry pack booking that can't be cancelled doesn't keep the others", async () => {
      const { passId, ids } = await seedPackBookings([3, 4, 5]);
      const [first, ...others] = ids;
      if (!first) throw new Error("No booking was made.");
      uncancellable.add(first);
      expect((await cancel(passId, day(40))).status).toBe("pending");
      expect(cancelled).toEqual(others);
      expect(
        (
          await one(
            "select transfer_progress->'conflicts' as dates from pass_administration_changes where pass_id = $1",
            passId
          )
        ).dates
      ).toEqual([day(3)]);
      uncancellable.clear();
      await sweep({ hours: 2 });
      expect(await outcomeOf(passId)).toEqual(completed);
      expect(cancelled).toEqual([...others, first]);
    });

    test("an Entry pack cancellation that finishes days later leaves the visits since", async () => {
      const { passId, ids } = await seedPackBookings([2, 3, 4, 5]);
      for (const id of ids) uncancellable.add(id);
      expect((await cancel(passId, day(40))).status).toBe("pending");
      // The booking of the second day still can't be cancelled.
      for (const id of ids.slice(1)) uncancellable.delete(id);
      await sweep({ hours: 96 });
      expect(cancelled).toEqual(ids.slice(3));
      expect(await outcomeOf(passId)).toEqual(completed);
      const { rows } = await database.pool.query(
        "select status from pass_entry_claims where pass_id = $1 order by date",
        [passId]
      );
      expect(rows.map(({ status }) => status)).toEqual([
        "consumed",
        "consumed",
        "consumed",
        "released",
      ]);
    });

    test("a record written after the change ended still gets its outcome", async () => {
      const { passId } = await holding();
      isDown = (operation) => operation === "setReservationStatusIf";
      expect((await cancel(passId)).status).toBe("pending");
      isDown = () => false;
      await sweep({ minutes: 1 });
      await database.pool.query(
        "update administration_actions set outcome = 'pending', failure = null where changed_record_id = $1",
        [passId]
      );
      expect(await outcomeOf(passId)).toEqual({
        change: "completed",
        record: "pending",
      });
      await sweep({ minutes: 2 });
      expect(await outcomeOf(passId)).toEqual(completed);
      expect(await statesOf(passId, day(5))).toEqual(["cancelled"]);
    });
  }
);
