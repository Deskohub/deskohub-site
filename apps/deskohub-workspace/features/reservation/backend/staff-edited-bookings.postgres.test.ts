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
  type DotyposReservationId,
  DotyposService,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { completePassChange } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { getBookableUnlimitedStarts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-capacity";
import { createUnlimitedPassDayHold } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-dotypos-holds";
import { confirmUnlimitedPassDays } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-holds";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { reservationOrderIssuanceSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { passAdministrationChanges, passPurchases } from "@/db/schema";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { ReservationHoldCleanupScheduleService } from "@/features/checkout/backend/holds";
import { WorkspaceTableAssignmentService } from "@/features/checkout/backend/reservation/workspace-table-assignment.service";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { getTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import { checkoutDetailsSchema } from "@/features/checkout/schemas/checkout-details";
import { getTableCheckoutDetails } from "@/features/checkout/schemas/checkout-details-table";
import { orderIdSchema } from "@/features/order";
import { OpenSpaceTableMoves } from "@/features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "@/features/team-table/backend/team-table-hold-claims";
import { TeamTableInventory } from "@/features/team-table/backend/team-table-inventory";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "./google-calendar-workspace-limitations.service";
import { ReservationHolds } from "./reservation-holds.service";
import { WorkspaceAvailabilityService } from "./workspace-availability.service";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

// Team Tables can be booked at most six months ahead.
const day = getWorkspaceDate(Temporal.Now.instant()).add({ days: 60 });
const date = day.toString();
const otherDate = day.add({ days: 30 }).toString();

const makeTable = (id: string, seats: string, ...tags: string[]) =>
  Schema.decodeUnknownSync(DotyposTableSchema)({
    id,
    seats,
    tags,
    _cloudId: "1",
    display: true,
    enabled: true,
    name: `Synthetic ${id}`,
  });

type BookingSelection =
  | {
      readonly kind: "cowork";
      readonly entryTier: "open-space";
      readonly date: string;
      readonly coffee: boolean;
    }
  | {
      readonly kind: "table";
      readonly seats: number;
      readonly startsAt: string;
      readonly endsAt: string;
    };

/** Staff edit bookings directly in Dotypos; Workspace must follow them there. */
describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "bookings staff edited in Dotypos",
  () => {
    let database: WorkspacePostgresSuiteDatabase;

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("staff_edited_bookings")
      );
    });
    // Every in-memory Dotypos restarts its reservation ids.
    beforeEach(() =>
      database.pool.query(
        "truncate workspace_reservations, pass_purchases, orders cascade"
      )
    );
    afterAll(() => database?.close());

    /** The booking paths the website, app, MCP and CLI share. */
    const makeWorld = (tables: readonly ReturnType<typeof makeTable>[]) => {
      const omitted = new Set<DotyposReservationId>();
      let duringRequest = (_operation: string) => {};
      const provider = makeInMemoryDotypos(
        { tables },
        {
          onRequest: ({ operation }) =>
            Effect.sync(() => duringRequest(operation)),
        }
      );
      const base = Layer.mergeAll(
        database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(database.layer)
        ),
        Layer.succeed(DotyposService, {
          ...provider.service,
          listActiveReservationsOverlapping: (interval) =>
            provider.service
              .listActiveReservationsOverlapping(interval)
              .pipe(
                Effect.map((records) =>
                  records.filter(({ id }) => !omitted.has(id))
                )
              ),
        }),
        TeamTableReleaseGate.fromDecision(true),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        }),
        Layer.mock(ReservationHoldCleanupScheduleService, {
          enqueueCleanup: () => Effect.void,
        }),
        Layer.mock(PassReservationCanceller, {}),
        recordCheckoutAnalytics().layer,
        TestSealedStateKeys
      );
      const services = ReservationHolds.Default.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            WorkspaceAvailabilityService.Default,
            WorkspaceTableAssignmentService.Default,
            OpenSpaceTableMoves.Default,
            TeamTableHoldClaims.Default
          ).pipe(
            Layer.provide(AdvisoryAvailabilityInventory.Provider),
            Layer.provideMerge(TeamTableInventory.Default),
            Layer.provideMerge(base)
          )
        )
      );
      const run = <A, E>(
        effect: Effect.Effect<A, E, Layer.Success<typeof services>>
      ) => Effect.runPromise(effect.pipe(Effect.provide(services)));

      const book = async (selection: BookingSelection) => {
        const author = await Effect.runPromise(
          workspaceFixtures(database.db).customerAccount()
        );
        const reservation = Schema.decodeUnknownSync(
          reservationOrderIssuanceSchema("CZ")
        )({
          name: "Synthetic Visitor",
          email: testEmailAddress("staff-edits"),
          phone: "+420 777 777 777",
          billing: { purpose: "personal", invoice: "none" },
          ...selection,
        });
        const money = { value: 29_000, exponent: 2, currency: "CZK" };
        const checkoutDetails =
          reservation.kind === "table"
            ? getTableCheckoutDetails({
                locale: "en-US",
                reservation,
                quote: await Effect.runPromise(
                  getTableReservationQuote(reservation)
                ),
                legalEvidence: {},
              })
            : Schema.decodeUnknownSync(checkoutDetailsSchema)({
                locale: "en-US",
                reservation: selection,
                payment: {
                  expectedPrice: money,
                  undiscountedPrice: money,
                  discounts: [],
                  summary: { sections: [], total: money },
                },
                legal: {},
              });
        const before = new Set(provider.reservations.keys());
        const outcome = await run(
          Effect.flatMap(ReservationHolds, (holds) =>
            holds.holdForAttempt({
              checkout: {
                sessionId: checkoutSessionIdSchema.make(crypto.randomUUID()),
                attemptId: checkoutAttemptIdSchema.make(crypto.randomUUID()),
              },
              reservation,
              recheckTeamTableAuthority: Effect.void,
              booking: {
                author,
                customer: syntheticDotyposCustomerId(),
                locale: "en-US",
                purpose: "personal",
                bookedAt: Temporal.Now.instant(),
              },
              checkoutDetails,
            })
          ).pipe(
            Effect.map(({ kind }) => kind),
            Effect.catchTag("WorkspaceTableUnavailableError", () =>
              Effect.succeed("unavailable" as const)
            )
          )
        );
        const created = [...provider.reservations.values()].find(
          ({ id }) => !before.has(id)
        );
        return { author, outcome, created };
      };

      /** Sells Open Space day tickets until refused, then removes them. */
      const openSpaceSeats = async (on = date) => {
        const sold: Record<string, number> = {};
        const added: DotyposReservationId[] = [];
        for (;;) {
          const { outcome, created } = await book({
            kind: "cowork",
            entryTier: "open-space",
            date: on,
            coffee: false,
          });
          if (outcome !== "created") break;
          assert(created?._tableId);
          added.push(created.id);
          sold[created._tableId] = (sold[created._tableId] ?? 0) + 1;
        }
        for (const id of added) provider.reservations.delete(id);
        await database.pool.query(
          "delete from workspace_reservations where dotypos_reservation_id = any($1)",
          [added]
        );
        return sold;
      };

      const staffEdit = (
        id: DotyposReservationId,
        change: Partial<DotyposReservation>
      ) => {
        const current = provider.reservations.get(id);
        assert(current);
        provider.reservations.set(id, { ...current, ...change });
      };

      return {
        provider,
        run,
        book,
        openSpaceSeats,
        staffEdit,
        /** Runs `change` once, just before Dotypos answers the first status write. */
        duringFirstStatusWrite: (change: () => void) => {
          duringRequest = (operation) => {
            if (
              operation !== "setReservationStatusIf" &&
              operation !== "cancelReservation"
            )
              return;
            duringRequest = () => {};
            change();
          };
        },
        omitFromLists: (ids: Iterable<DotyposReservationId>) => {
          for (const id of ids) omitted.add(id);
        },
      };
    };

    describe("Team Table", () => {
      const party = {
        kind: "table",
        seats: 3,
        startsAt: `${date}T09:00:00Z`,
        endsAt: `${date}T12:00:00Z`,
      } as const;

      const bookTeamTable = async () => {
        const world = makeWorld([
          makeTable("A4", "4", "cowork:open-space", "reservation:table"),
          makeTable("B6", "6", "cowork:open-space", "reservation:table"),
        ]);
        const { author, created } = await world.book(party);
        assert(created);
        expect(created._tableId).toBe("A4");
        await Effect.runPromise(
          world.provider.service.confirmReservation(created.id)
        );
        await database.pool.query(
          `update workspace_reservations set reservation_state = 'confirmed', payment_state = 'paid',
             fulfillment_state = 'fulfilled', paid_at = now(), fulfilled_at = now(), reservation_confirmed_at = now()
           where author_account_id = $1`,
          [author]
        );
        return {
          ...world,
          edit: (change: Partial<DotyposReservation>) =>
            world.staffEdit(created.id, change),
        };
      };

      test("blocks its table until staff change it", async () => {
        const { openSpaceSeats } = await bookTeamTable();
        expect(await openSpaceSeats()).toEqual({ B6: 6 });
      });

      test("blocks only the table staff moved it to", async () => {
        const { book, edit, openSpaceSeats, run } = await bookTeamTable();
        edit({ _tableId: makeTable("B6", "6").id });

        expect(await openSpaceSeats()).toEqual({ A4: 4 });
        const passStarts = await run(
          getBookableUnlimitedStarts({
            selection: { tier: "open-space" },
            startsOn: day,
            endsBefore: day.add({ days: 1 }),
          })
        );
        expect(passStarts.map(String)).toEqual([date]);

        const second = await book({ ...party, seats: 4 });
        expect(second).toMatchObject({
          outcome: "created",
          created: { _tableId: "A4" },
        });
        expect((await book({ ...party, seats: 4 })).outcome).toBe(
          "unavailable"
        );
      });

      test("blocks only the day staff rescheduled it to", async () => {
        const { edit, openSpaceSeats } = await bookTeamTable();
        edit({
          startDate: `${otherDate}T09:00:00.000Z`,
          endDate: `${otherDate}T12:00:00.000Z`,
        });
        expect(await openSpaceSeats()).toEqual({ A4: 4, B6: 6 });
        expect(await openSpaceSeats(otherDate)).toEqual({ B6: 6 });
      });

      test("frees its table when staff cancel it", async () => {
        const { edit, openSpaceSeats } = await bookTeamTable();
        edit({ status: "CANCELLED" });
        expect(await openSpaceSeats()).toEqual({ A4: 4, B6: 6 });
      });
    });

    describe("Unlimited Pass day", () => {
      const shared = makeTable("OS-A", "2", "cowork:open-space");
      const other = makeTable("OS-B", "1", "cowork:open-space");

      const stranger = DotyposCustomerIdSchema.make("1002");

      /** A pass whose days run from `day`, one Dotypos booking each. */
      const bookPassDay = async ({
        tables = [shared, other],
        days = 1,
        confirmed = true,
      }: {
        readonly tables?: readonly ReturnType<typeof makeTable>[];
        readonly days?: number;
        readonly confirmed?: boolean;
      } = {}) => {
        const world = makeWorld(tables);
        const { provider } = world;
        const passId = orderIdSchema.make(crypto.randomUUID());
        const holder = crypto.randomUUID();
        const customerId = DotyposCustomerIdSchema.make("1001");
        const { pool } = database;
        await pool.query("insert into customer_accounts (id) values ($1)", [
          holder,
        ]);
        await pool.query(
          `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at)
           values ($1, 'pass-purchase', $2, 'paid', 'fulfilled', now(), now())`,
          [passId, customerId]
        );
        await pool.query(
          `insert into pass_purchases (id, buyer_account_id, holder_account_id, product, tier, status,
             valid_from, valid_until, quote, locale, created_at, unlimited_coffee)
           values ($1, $2, $2, 'unlimited', 'open-space', 'active', $3::date, $3::date + $4::int, '{}', 'en-US', now(), false)`,
          [passId, holder, date, days]
        );
        const ids: DotyposReservationId[] = [];
        for (let index = 0; index < days; index++) {
          const serviceDate = day.add({ days: index });
          const generation = crypto.randomUUID();
          const { id } = await world.run(
            createUnlimitedPassDayHold({
              passId,
              customerId,
              day: {
                serviceDate,
                tableId: shared.id,
                interval: getCoworkReservationInterval(
                  "open-space",
                  serviceDate.toString()
                ),
              },
              generation,
            })
          );
          if (confirmed)
            await Effect.runPromise(provider.service.confirmReservation(id));
          ids.push(id);
          await pool.query(
            `insert into workspace_reservations
               (checkout_attempt_key, dotypos_customer_id, dotypos_reservation_id, author_account_id,
                reservation_state, payment_state, fulfillment_state, reservation_details, locale,
                pass_id, service_date, pass_day_table_id, pass_day_hold_requested_at, pass_day_hold_generation,
                paid_at, fulfilled_at, reservation_confirmed_at)
             values (uuid_generate_v7(), $1, $2, $3, $8, 'paid', $9,
               '{"kind":"cowork","entryTier":"open-space","coffee":false}',
               'en-US', $4, $5, $6, now(), $7, now(), now(), now())`,
            [
              customerId,
              id,
              holder,
              passId,
              serviceDate.toString(),
              shared.id,
              generation,
              confirmed ? "confirmed" : "confirming",
              confirmed ? "fulfilled" : "processing",
            ]
          );
        }
        const statuses = () =>
          ids.map((id) => provider.reservations.get(id)?.status);
        /** Runs the administrator's cancellation the way its request and retry job do. */
        const cancelPass = async (accessEndsOn = date) => {
          const requestId = crypto.randomUUID();
          await pool.query(
            "update pass_purchases set status = 'cancelled', access_ends_on = $2 where id = $1",
            [passId, accessEndsOn]
          );
          await pool.query(
            `insert into pass_administration_changes
               (request_id, pass_id, actor_account_id, actor_account_email, reason, change, requested_at)
             values ($1, $2, $3, $4, 'Synthetic cancellation', $5, now())`,
            [
              requestId,
              passId,
              holder,
              testEmailAddress("staff-edits-admin"),
              {
                _tag: "cancel",
                expectedValidUntil: day.add({ days }).toString(),
                refundValue: 0,
                sendCancellationEmail: false,
              },
            ]
          );
          const settle = async () => {
            const change = await world.run(
              Effect.gen(function* () {
                const { db } = yield* WorkspaceDatabase;
                const [record] = yield* db
                  .select()
                  .from(passAdministrationChanges)
                  .where(eq(passAdministrationChanges.requestId, requestId));
                assert(record);
                return yield* completePassChange(record);
              })
            );
            const { rows } = await pool.query<{
              conflicts: string[] | null;
              states: string[];
            }>(
              `select (select transfer_progress->'conflicts' from pass_administration_changes where request_id = $2) as conflicts,
                 array_agg(reservation_state::text order by service_date) as states
               from workspace_reservations where pass_id = $1`,
              [passId, requestId]
            );
            return {
              completed: change.completedAt !== null,
              conflicts: rows[0]?.conflicts ?? [],
              dotypos: statuses(),
              workspace: rows[0]?.states,
            };
          };
          return { ...(await settle()), settle };
        };
        const [firstId] = ids;
        assert(firstId);
        const booked = provider.reservations.get(firstId);
        assert(booked);
        return {
          ...world,
          booked,
          cancelPass,
          ids,
          passId,
          statuses,
          edit: (change: Partial<DotyposReservation>, index = 0) => {
            const id = ids[index];
            assert(id);
            world.staffEdit(id, change);
          },
        };
      };

      const onDate = (on: string) => ({
        startDate: `${on}T09:00:00.000Z`,
        endDate: `${on}T17:00:00.000Z`,
      });
      const withoutMarker = { note: "Synthetic staff note" };
      const earlierEnd = {
        endDate: Temporal.Instant.from(
          getCoworkReservationInterval("open-space", date).endsAt
        )
          .subtract({ hours: 1 })
          .toString(),
      };

      test.each([
        ["left it alone", {}, { "OS-A": 1, "OS-B": 1 }],
        ["replaced its note", withoutMarker, { "OS-A": 1, "OS-B": 1 }],
        ["cleared its note", { note: null }, { "OS-A": 1, "OS-B": 1 }],
        ["shortened it", earlierEnd, { "OS-A": 1, "OS-B": 1 }],
        ["moved it", { _tableId: other.id }, { "OS-A": 2 }],
        [
          "moved it and cleared its note",
          { _tableId: other.id, note: null },
          { "OS-A": 2 },
        ],
        ["added a seat", { seats: "2" }, { "OS-B": 1 }],
        [
          "moved it to another date",
          onDate(otherDate),
          { "OS-A": 2, "OS-B": 1 },
        ],
        ["cancelled it", { status: "CANCELLED" }, { "OS-A": 2, "OS-B": 1 }],
        [
          "gave it to another customer",
          { _customerId: stranger },
          { "OS-A": 1, "OS-B": 1 },
        ],
        [
          "gave it to another customer at another table",
          { _customerId: stranger, _tableId: other.id },
          { "OS-A": 2 },
        ],
        [
          "cleared its table",
          { _tableId: undefined },
          { "OS-A": 1, "OS-B": 1 },
        ],
      ] as const)(
        "counts only its Dotypos booking after staff %s",
        async (_label, change, seats) => {
          const { edit, openSpaceSeats } = await bookPassDay();
          edit(change);
          expect(await openSpaceSeats()).toEqual(seats);
        }
      );

      test.each([
        ["left it alone", {}],
        ["moved it", { _tableId: other.id }],
        ["replaced its note", withoutMarker],
        ["shortened it", earlierEnd],
        ["moved it to another date", onDate(otherDate)],
      ] as const)(
        "is cancelled in Dotypos with its pass after staff %s",
        async (_label, change) => {
          const { cancelPass, edit, openSpaceSeats } = await bookPassDay();
          edit(change);
          expect(await cancelPass()).toMatchObject({
            completed: true,
            conflicts: [],
            dotypos: ["CANCELLED"],
            workspace: ["cancelled"],
          });
          expect(await openSpaceSeats()).toEqual({ "OS-A": 2, "OS-B": 1 });
        }
      );

      describe("in the way of a Team Table", () => {
        const teamTable = makeTable(
          "OS-A",
          "2",
          "cowork:open-space",
          "reservation:table"
        );
        const party = {
          kind: "table",
          seats: 2,
          startsAt: `${date}T09:00:00Z`,
          endsAt: `${date}T12:00:00Z`,
        } as const;

        test("moves automatically while it is as Workspace booked it", async () => {
          const { book, provider } = await bookPassDay({
            tables: [teamTable, other],
          });
          expect((await book(party)).outcome).toBe("created");
          const active = [...provider.reservations.values()]
            .filter(({ status }) => status !== "CANCELLED")
            .map(({ _tableId, seats }) => ({ _tableId, seats }));
          expect(active).toHaveLength(2);
          expect(active).toContainEqual({ _tableId: "OS-A", seats: "2" });
          expect(active).toContainEqual({ _tableId: "OS-B", seats: "1" });
        });

        test.each([
          ["replaced its note", withoutMarker],
          ["shortened it", earlierEnd],
        ] as const)(
          "never moves automatically after staff %s",
          async (_label, change) => {
            const { book, booked, edit, provider } = await bookPassDay({
              tables: [teamTable, other],
            });
            edit(change);
            expect((await book(party)).outcome).toBe("unavailable");
            expect([...provider.reservations.values()]).toEqual([
              { ...booked, ...change },
            ]);
          }
        );
      });

      test("keeps its seat while the Dotypos list omits it", async () => {
        const { ids, omitFromLists, openSpaceSeats } = await bookPassDay();
        omitFromLists(ids);
        expect(await openSpaceSeats()).toEqual({ "OS-A": 1, "OS-B": 1 });
      });

      test("blocks its new table while the Dotypos list omits it", async () => {
        const { edit, ids, omitFromLists, openSpaceSeats } =
          await bookPassDay();
        edit({ _tableId: other.id });
        omitFromLists(ids);
        expect(await openSpaceSeats()).toEqual({ "OS-A": 2 });
      });

      test("is left alone, and reported to staff, when its Dotypos booking belongs to another customer", async () => {
        const { cancelPass, edit } = await bookPassDay({ days: 2 });
        edit({ _customerId: stranger }, 1);
        const { settle, ...refused } = await cancelPass();
        expect(refused).toEqual({
          completed: false,
          conflicts: [day.add({ days: 1 }).toString()],
          dotypos: ["CANCELLED", "CONFIRMED"],
          workspace: ["cancelled", "cancelling"],
        });

        edit({ _customerId: DotyposCustomerIdSchema.make("1001") }, 1);
        expect(await settle()).toEqual({
          completed: true,
          conflicts: [],
          dotypos: ["CANCELLED", "CANCELLED"],
          workspace: ["cancelled", "cancelled"],
        });
      });

      test("is never cancelled once staff give it to another customer during the cancellation", async () => {
        const { cancelPass, duringFirstStatusWrite, edit } = await bookPassDay({
          days: 6,
        });
        duringFirstStatusWrite(() => edit({ _customerId: stranger }, 5));
        const { conflicts, dotypos } = await cancelPass();
        expect(dotypos.at(-1)).toBe("CONFIRMED");
        expect(dotypos.slice(0, -1)).toEqual(Array(5).fill("CANCELLED"));
        expect(conflicts).toEqual([day.add({ days: 5 }).toString()]);
      });

      test("is cancelled when staff moved it past the date the pass ends", async () => {
        const { cancelPass, edit } = await bookPassDay({ days: 3 });
        edit(onDate(otherDate));
        expect(await cancelPass(day.add({ days: 1 }).toString())).toMatchObject(
          {
            completed: true,
            dotypos: ["CANCELLED", "CANCELLED", "CANCELLED"],
            workspace: ["cancelled", "cancelled", "cancelled"],
          }
        );
      });

      test("is cancelled when staff moved it past the end of a pass cancelled on its last day", async () => {
        const { cancelPass, edit } = await bookPassDay({ days: 2 });
        edit(onDate(otherDate));
        expect(await cancelPass(day.add({ days: 2 }).toString())).toMatchObject(
          {
            completed: true,
            dotypos: ["CANCELLED", "CONFIRMED"],
            workspace: ["cancelled", "confirmed"],
          }
        );
      });

      test("stays booked when staff moved it to a date the member keeps", async () => {
        const { cancelPass, edit } = await bookPassDay({ days: 3 });
        edit(onDate(date), 2);
        expect(await cancelPass(day.add({ days: 1 }).toString())).toMatchObject(
          {
            completed: true,
            conflicts: [],
            dotypos: ["CONFIRMED", "CANCELLED", "CONFIRMED"],
            // Its booking is still held, so Workspace keeps following it.
            workspace: ["confirmed", "cancelled", "confirmed"],
          }
        );
      });

      test("is not confirmed once staff give it to another customer", async () => {
        const { edit, passId, run, statuses } = await bookPassDay({
          confirmed: false,
        });
        edit({ _customerId: stranger });
        const confirmed = await run(
          Effect.gen(function* () {
            const { db } = yield* WorkspaceDatabase;
            const [purchase] = yield* db
              .select()
              .from(passPurchases)
              .where(eq(passPurchases.id, passId));
            assert(purchase);
            return yield* Effect.result(
              confirmUnlimitedPassDays(purchase, {
                from: purchase.validFrom,
                until: purchase.validUntil,
              })
            );
          })
        );
        expect(confirmed._tag).toBe("Failure");
        expect(statuses()).toEqual(["NEW"]);
      });
    });
  }
);
