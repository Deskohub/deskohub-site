import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  setSystemTime,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableSchema,
  DotyposUnavailable,
  DotyposVersionConflict,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { beginUnlimitedPassChange } from "@deskohub/workspace-backend/features/passes/admin/begin-unlimited-pass-change";
import { completePassChange } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import { PassChangeRefused } from "@deskohub/workspace-backend/features/passes/admin/pass-change-records";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { reconcileUnlimitedPassReleases } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { createUnlimitedPassDayHold } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-dotypos-holds";
import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  getPlainDatesBetween,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Layer, References, Schema } from "effect";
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
 * Each default seed plays a sequence that an earlier version of the pass
 * changes got wrong: an extension over a lost booking, a failed extension whose
 * new booking staff moved, a booking nothing followed, or a day that ended
 * without staff being told. Set both variables to explore other sequences; a
 * failure names its own seed.
 */
const { PASS_SEQUENCES_SEED: firstSeed, PASS_SEQUENCES_COUNT: count } =
  process.env;
const seeds =
  firstSeed && count
    ? Array.from(
        { length: Number(count) },
        (_, index) => Number(firstSeed) + index
      )
    : [2049, 2051, 2052, 2053, 2054, 2055, 2057, 3027, 3031, 3062, 3134, 4295];
const changesPerSequence = 5;

/** mulberry32: the same seed always gives the same sequence. */
const makeRandom = (start: number) => {
  let state = start;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return {
    below,
    chance: (probability: number) => next() < probability,
    pick: <A>(items: readonly A[]): A | undefined => items[below(items.length)],
  };
};

const table = Schema.decodeUnknownSync(DotyposTableSchema)({
  id: "4144",
  _cloudId: "1",
  display: true,
  enabled: true,
  name: "Synthetic table",
  seats: "20",
  tags: ["cowork:open-space"],
});
const stranger = DotyposCustomerIdSchema.make("666");
const cowork = (date: Temporal.PlainDate) =>
  getCoworkReservationInterval("open-space", date.toString());

type Holder = { readonly id: string; readonly customerId: DotyposCustomerId };
type Row = {
  readonly date: string;
  readonly state: string;
  readonly bookingId: DotyposReservationId | null;
  /** Whether Workspace asked Dotypos for the booking. */
  readonly requested: boolean;
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "any sequence of pass changes and staff edits",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const actor = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("pass-sequences-operator"),
    };
    const holders: Holder[] = [];

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("pass_sequences")
      );
      const { pool } = database;
      // Waiting for the disk after each of thousands of commits is most of the
      // time, and this database never outlives the suite.
      await pool.query(
        `do $$ begin execute format('alter database %I set synchronous_commit = off', current_database()); end $$`
      );
      await pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '4999')",
        [actor.accountId]
      );
      for (const customerId of ["5001", "5002"]) {
        const id = crypto.randomUUID();
        await pool.query(
          "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
          [id, customerId]
        );
        await pool.query(
          `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
           values ($1, $2, 'Synthetic Holder', true, now(), now())`,
          [id, testEmailAddress(`pass-sequences-${customerId}`)]
        );
        holders.push({
          id,
          customerId: DotyposCustomerIdSchema.make(customerId),
        });
      }
      // Fails the write of a pass day or a change record that a sequence
      // numbered, once.
      await pool.query("create sequence pass_day_writes");
      await pool.query("create table failing_pass_day_write (number bigint)");
      await pool.query(
        `create function fail_pass_day_write() returns trigger language plpgsql as $$
         begin
           if nextval('pass_day_writes') = (select number from failing_pass_day_write) then
             raise exception 'Synthetic failed write';
           end if;
           return new;
         end $$`
      );
      await pool.query(
        `create trigger fail_pass_day_write before update on workspace_reservations
         for each row execute function fail_pass_day_write()`
      );
      await pool.query(
        `create trigger fail_pass_day_write before update on pass_administration_changes
         for each row execute function fail_pass_day_write()`
      );
    });
    afterEach(() => {
      setSystemTime();
    });
    afterAll(() => database?.close());

    const playSequence = async (sequenceSeed: number) => {
      const random = makeRandom(sequenceSeed);
      const { pool } = database;
      const log: string[] = [];
      const demand = (holds: boolean, problem: string) =>
        assert(holds, `${problem} (seed ${sequenceSeed})\n${log.join("\n")}`);
      await pool.query(
        "truncate workspace_reservations, pass_purchases, orders cascade"
      );

      let now = getWorkspaceDate(Temporal.Now.instant())
        .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: "09:00" })
        .toInstant();
      /** Staff edited, or time passed, since a change last read Dotypos. */
      let unread = false;
      const setNow = (next: Temporal.Instant) => {
        now = next;
        unread = true;
        setSystemTime(new Date(next.epochMilliseconds));
      };
      setNow(now);
      const today = () => getWorkspaceDate(now).toString();

      // What fails, and what staff do, while the next attempt runs.
      let refuses:
        | "CANCELLED"
        | "CONFIRMED"
        | "reads"
        | "reassigns"
        | undefined;
      let onStatusWrite: (() => void) | undefined;
      const provider = makeInMemoryDotypos({ tables: [table] });
      const unavailable = (operation: "getReservationsByIds") =>
        new DotyposUnavailable({
          operation,
          request: "reservations.page",
          reason: "transport",
          message: "Synthetic outage",
        });
      const interrupted = (
        operation:
          | "setReservationStatusIf"
          | "reassignReservationCustomerIfMatches"
      ) =>
        new DotyposVersionConflict({
          operation,
          message: "Synthetic interruption",
        });
      const base = Layer.mergeAll(
        database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        Layer.succeed(CurrentAdministrator, actor),
        Layer.succeed(DotyposService, {
          ...provider.service,
          getReservationsByIds: (ids, options) =>
            refuses === "reads"
              ? Effect.fail(unavailable("getReservationsByIds"))
              : provider.service.getReservationsByIds(ids, options),
          setReservationStatusIf: (input) =>
            Effect.suspend(() => {
              onStatusWrite?.();
              onStatusWrite = undefined;
              return refuses === input.status
                ? Effect.fail(interrupted("setReservationStatusIf"))
                : provider.service.setReservationStatusIf(input);
            }),
          reassignReservationCustomerIfMatches: (input) =>
            refuses === "reassigns" && random.chance(0.3)
              ? Effect.fail(interrupted("reassignReservationCustomerIfMatches"))
              : provider.service.reassignReservationCustomerIfMatches(input),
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
      ) =>
        Effect.runPromise(
          effect.pipe(
            Effect.provide(services),
            // A sequence runs hundreds of queries, and each logs a line.
            Effect.provideService(References.MinimumLogLevel, "None")
          )
        );

      // A pass of a few days that starts in two days, booked as a grant would.
      const start = getWorkspaceDate(now).add({ days: 2 });
      const at = (day: number) =>
        plainDateStringSchema.make(start.add({ days: day }).toString());
      let length = 5;
      let holderVersion = 0;
      const [firstHolder] = holders;
      assert(firstHolder);
      let holder = firstHolder;
      const passId = orderIdSchema.make(crypto.randomUUID());
      await pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at)
         values ($1, 'pass-purchase', $2, 'paid', 'fulfilled', now(), now())`,
        [passId, holder.customerId]
      );
      await pool.query(
        `insert into pass_purchases (id, buyer_account_id, holder_account_id, product, tier, status,
           valid_from, valid_until, quote, locale, created_at, unlimited_coffee)
         values ($1, $2, $2, 'unlimited', 'open-space', 'active', $3::date, $4::date, '{}', 'en-US', now(), false)`,
        [passId, holder.id, at(0), at(length)]
      );
      for (let index = 0; index < length; index++) {
        const generation = crypto.randomUUID();
        const serviceDate = start.add({ days: index });
        const { id } = await run(
          createUnlimitedPassDayHold({
            passId,
            customerId: holder.customerId,
            day: {
              serviceDate,
              tableId: table.id,
              interval: cowork(serviceDate),
            },
            generation,
          })
        );
        await Effect.runPromise(provider.service.confirmReservation(id));
        const key = new Bun.CryptoHasher("sha256")
          .update(`unlimited-pass-day:${passId}:${serviceDate}`)
          .digest("hex");
        await pool.query(
          `insert into workspace_reservations
             (id, checkout_attempt_key, dotypos_customer_id, dotypos_reservation_id, author_account_id,
              reservation_state, payment_state, fulfillment_state, reservation_details, locale,
              pass_id, service_date, pass_day_table_id, pass_day_hold_requested_at, pass_day_hold_generation,
              paid_at, fulfilled_at, reservation_confirmed_at)
           values ($1, $1, $2, $3, $4, 'confirmed', 'paid', 'fulfilled',
             '{"kind":"cowork","entryTier":"open-space","coffee":false}',
             'en-US', $5, $6, $7, now(), $8, now(), now(), now())`,
          [
            key,
            holder.customerId,
            id,
            holder.id,
            passId,
            serviceDate.toString(),
            table.id,
            generation,
          ]
        );
      }

      const givenAway = new Map<DotyposReservationId, DotyposReservation>();
      const moved = new Set<DotyposReservationId>();
      const staffCancelled = new Set<DotyposReservationId>();
      const bookedOn = ({ startDate }: DotyposReservation) =>
        getWorkspaceDate(
          Temporal.Instant.fromEpochMilliseconds(Date.parse(startDate))
        ).toString();
      const live = () =>
        [...provider.reservations.values()].filter(
          ({ status, _customerId }) =>
            status !== "CANCELLED" && _customerId !== stranger
        );
      // Workspace follows a booking until its date has passed, so staff edit
      // only the others.
      const upcomingBookings = () =>
        live().filter((booking) => bookedOn(booking) >= today());
      const staffEdit = (label: string, known = new Set<string>()) => {
        const bookings = upcomingBookings();
        const added = bookings.filter(({ id }) => !known.has(id));
        // Mostly the bookings the change just made, where an edit matters most.
        const booking = random.pick(
          added.length > 0 && random.chance(0.7) ? added : bookings
        );
        if (!booking) return;
        unread = true;
        const { id } = booking;
        const roll = random.below(10);
        if (roll < 3) {
          log.push(`${label}: staff cancel ${bookedOn(booking)}`);
          provider.reservations.set(id, { ...booking, status: "CANCELLED" });
          staffCancelled.add(id);
        } else if (roll < 4) {
          log.push(`${label}: staff give away ${bookedOn(booking)}`);
          const given = { ...booking, _customerId: stranger };
          provider.reservations.set(id, given);
          givenAway.set(id, given);
        } else {
          const target = getWorkspaceDate(now).add({
            days: random.below(length + 6) - 1,
          });
          log.push(`${label}: staff move ${bookedOn(booking)} to ${target}`);
          const { startsAt, endsAt } = cowork(target);
          provider.reservations.set(id, {
            ...booking,
            startDate: startsAt,
            endDate: endsAt,
          });
          moved.add(id);
        }
      };

      const readRows = async () =>
        (
          await pool.query<Row>(
            `select service_date::text as date, reservation_state as state, dotypos_reservation_id as "bookingId",
               pass_day_hold_requested_at is not null as requested
             from workspace_reservations where pass_id = $1 order by service_date`,
            [passId]
          )
        ).rows;
      const isActive = ({ state }: Row) =>
        state !== "cancelled" && state !== "hold_expired";

      // The days Workspace followed, by booking, until it ended them.
      const followed = new Map<DotyposReservationId, string>();
      const releasing = new Set<DotyposReservationId>();
      const observeRows = async () => {
        const rows = await readRows();
        for (const row of rows) {
          if (!row.bookingId || !isActive(row)) continue;
          followed.set(row.bookingId, row.date);
          if (row.state === "cancelling") releasing.add(row.bookingId);
        }
        return rows;
      };
      const readHistory = async () =>
        (
          await pool.query<{
            progress: Record<string, readonly string[] | undefined> | null;
            finished: boolean;
          }>(
            `select transfer_progress as progress, num_nonnulls(completed_at, failed_at) > 0 as finished
             from pass_administration_changes where pass_id = $1`,
            [passId]
          )
        ).rows;
      /** Every day that ended although no change released it is named, and why. */
      const findUntoldEndings = async (rows: readonly Row[]) => {
        const history = await readHistory();
        const isNamed = (reason: string, date: string) =>
          history.some(({ progress }) => progress?.[reason]?.includes(date));
        const active = new Set(
          rows.filter(isActive).map(({ bookingId }) => bookingId)
        );
        const problems: string[] = [];
        for (const [id, date] of followed) {
          if (active.has(id)) continue;
          followed.delete(id);
          if (givenAway.has(id)) {
            if (!isNamed("givenAway", date))
              problems.push(`staff were not told that ${date} was given away`);
            continue;
          }
          if (releasing.has(id)) continue;
          if (staffCancelled.has(id)) {
            if (!isNamed("cancelled", date))
              problems.push(`staff were not told that ${date} was cancelled`);
          } else if (provider.reservations.get(id)?.status !== "CANCELLED") {
            if (!isNamed("passed", date))
              problems.push(`staff were not told that ${date} had passed`);
          }
        }
        if (
          history.some(
            ({ progress, finished }) => finished && progress?.conflicts?.length
          )
        )
          problems.push("a finished change still asks staff to check a day");
        return problems;
      };

      /**
       * What must hold whenever no change is unfinished. A change that ends days
       * also leaves no booking from the end of the member's dates onwards.
       */
      const check = async (
        ended?: { readonly from: string },
        { hasHistory = true }: { readonly hasHistory?: boolean } = {}
      ) => {
        const rows = await readRows();
        const active = rows.filter(isActive);
        const tracked = new Set(active.map(({ bookingId }) => bookingId));
        const upcoming = upcomingBookings();
        // A withdrawal has no change record that could name a day.
        const problems = hasHistory ? await findUntoldEndings(rows) : [];
        for (const booking of upcoming) {
          if (!tracked.has(booking.id))
            problems.push(
              `nothing follows the booking on ${bookedOn(booking)}`
            );
          if (booking._customerId !== holder.customerId)
            problems.push(`${bookedOn(booking)} belongs to a former holder`);
        }
        for (const { date, state } of active)
          if (state !== "confirmed") problems.push(`${date} is left ${state}`);
        for (const [id, given] of givenAway)
          if (provider.reservations.get(id) !== given)
            problems.push("Workspace changed another customer's booking");
        const placed = upcoming
          .filter(({ id }) => !moved.has(id))
          .map(bookedOn);
        if (new Set(placed).size !== placed.length)
          problems.push("Workspace booked two seats on one date");
        if (!unread) {
          for (const booking of upcoming)
            if (ended && bookedOn(booking) >= ended.from)
              problems.push(`${bookedOn(booking)} is booked after the pass`);
          const upcomingIds = new Set(upcoming.map(({ id }) => id));
          for (const { date, bookingId } of active)
            if (date >= today() && !(bookingId && upcomingIds.has(bookingId)))
              problems.push(`${date} is shown as booked without a booking`);
        }
        demand(problems.length === 0, problems.join("; "));
      };

      const failWriteAfter = async (writes: number | undefined) => {
        await pool.query("truncate failing_pass_day_write");
        if (writes === undefined) return;
        await pool.query("select setval('pass_day_writes', 1, false)");
        await pool.query("insert into failing_pass_day_write values ($1)", [
          writes,
        ]);
      };
      /** One attempt, during which writes or reads may fail and staff may edit. */
      const attempt = async <A>(work: () => Promise<A>) => {
        unread = false;
        const roll = random.below(10);
        const failingWrite = roll === 0 ? 1 + random.below(8) : undefined;
        if (roll === 1) refuses = "CANCELLED";
        if (roll >= 2 && roll < 5) refuses = "CONFIRMED";
        if (roll === 5) refuses = "reads";
        if (roll === 6) refuses = "reassigns";
        if (roll === 7)
          onStatusWrite = () => {
            const cancelledBefore = new Set(staffCancelled);
            staffEdit("  during");
            // The change may be cancelling that booking itself.
            for (const id of staffCancelled)
              if (!cancelledBefore.has(id)) releasing.add(id);
          };
        const fault = failingWrite ? `write ${failingWrite}` : refuses;
        if (fault) log.push(`  failing: ${fault}`);
        await failWriteAfter(failingWrite);
        try {
          return await work();
        } catch (error) {
          // Only what this attempt injected may fail it.
          if (!fault) throw error;
          return undefined;
        } finally {
          refuses = undefined;
          onStatusWrite = undefined;
          await failWriteAfter(undefined);
        }
      };

      type Change = Parameters<typeof beginUnlimitedPassChange>[0]["change"];
      /** Other customers take every seat of a date, so it cannot be booked. */
      const fill = (day: number) => {
        const [template] = provider.reservations.values();
        assert(template);
        const { startsAt, endsAt } = cowork(at(day));
        log.push(`${today()}: other customers fill ${at(day)}`);
        for (let seat = 0; seat < Number(table.seats); seat++) {
          const id = DotyposReservationIdSchema.make(
            String(9_000_000 + provider.reservations.size)
          );
          provider.reservations.set(id, {
            ...template,
            id,
            _customerId: stranger,
            note: "",
            status: "CONFIRMED",
            startDate: startsAt,
            endDate: endsAt,
          });
        }
      };
      const isFull = (date: string) =>
        [...provider.reservations.values()].filter(
          (booking) =>
            booking.status !== "CANCELLED" && bookedOn(booking) === date
        ).length >= Number(table.seats);
      /** Whether the state of the pass and of Dotypos explains a refusal. */
      const isRefusalDue = (input: Change, reason: string) => {
        if (input._tag === "reassign")
          return reason === "first-use" && today() >= at(0);
        if (input._tag !== "validity") return false;
        if (reason === "invalid-validity")
          return input.lastDay < today() || input.expectedValidUntil < today();
        const added = getPlainDatesBetween(
          Temporal.PlainDate.from(input.expectedValidUntil),
          Temporal.PlainDate.from(input.lastDay)
        ).map(String);
        return (
          reason === "capacity" &&
          added.some((date) => date <= today() || isFull(date))
        );
      };
      /** Runs one administrator change until it finishes, and says how. */
      const change = async (label: string, input: Change) => {
        log.push(`${today()} ${label}`);
        const before = new Set(live().map(({ id }) => id));
        await observeRows();
        const request = {
          passId,
          requestId: crypto.randomUUID(),
          reason: "Synthetic change",
          change: input,
        };
        const begun = await run(
          beginUnlimitedPassChange(request).pipe(
            Effect.catchTag("UnlimitedPassCapacityUnavailable", () =>
              Effect.fail(new PassChangeRefused({ reason: "capacity" }))
            ),
            Effect.catchTag("PassChangeRefused", ({ reason }) =>
              Effect.sync(() => {
                log.push(`  refused: ${reason}`);
                // Nothing is pending, so nothing else may block a change.
                demand(
                  isRefusalDue(input, reason),
                  `Nothing explains the refusal "${reason}"`
                );
              })
            )
          )
        );
        if (!begun) return "refused";
        /** Until a change finishes, staff see each day it cannot resolve. */
        const checkUnresolved = async () => {
          const rows = await observeRows();
          if (!record || record.completedAt || record.failedAt) return;
          const history = await readHistory();
          const named = new Set(
            history.flatMap(({ progress, finished }) =>
              finished ? [] : (progress?.conflicts ?? [])
            )
          );
          for (const { date, state, bookingId, requested } of rows.filter(
            isActive
          ))
            demand(
              named.has(date) ||
                !(state === "cancelling" || (requested && !bookingId)),
              `Staff were not told that ${date} is unresolved`
            );
        };
        let record = await attempt(() => run(completePassChange(begun)));
        await checkUnresolved();
        for (let retry = 0; retry < 4; retry++) {
          if (record?.completedAt || record?.failedAt) break;
          if (retry === 0 && random.chance(0.8)) staffEdit("  between", before);
          // An unfinished extension gives up once its holds expire.
          if (retry === 2 || (retry === 0 && random.chance(0.7)))
            setNow(now.add({ hours: 1 }));
          unread = false;
          record = await run(completePassChange(begun));
          await checkUnresolved();
        }
        const finished = record?.completedAt ?? record?.failedAt;
        log.push(`  ${record?.completedAt ? "completed" : "not completed"}`);
        demand(Boolean(finished), "The change never finished");
        demand(
          !record?.failedAt || live().every(({ id }) => before.has(id)),
          "The change failed but left a booking it made"
        );
        return record?.completedAt ? "completed" : "failed";
      };

      const setLength = async (next: number) => {
        const outcome = await change(`length ${length} to ${next}`, {
          _tag: "validity",
          expectedValidUntil: at(length),
          lastDay: at(next - 1),
          refundValue: 0,
        });
        if (outcome !== "completed") return check();
        const isShorter = next < length;
        if (!isShorter && !unread) {
          const booked = new Set<string | null>(
            upcomingBookings().map(({ id }) => id)
          );
          const seated = new Set(
            (await readRows())
              .filter((row) => isActive(row) && booked.has(row.bookingId))
              .map(({ date }) => date)
          );
          for (let day = length; day < next; day++)
            demand(
              at(day) < today() || seated.has(at(day)),
              `The extension completed without a seat on ${at(day)}`
            );
        }
        length = next;
        return check(isShorter ? { from: at(next) } : undefined);
      };
      const transfer = async () => {
        const next = holders.find(({ id }) => id !== holder.id);
        assert(next);
        const outcome = await change(`transfer to ${next.customerId}`, {
          _tag: "reassign",
          expectedHolderAccountId: customerAccountIdSchema.make(holder.id),
          expectedHolderVersion: holderVersion,
          holderAccountId: customerAccountIdSchema.make(next.id),
          holderCustomerId: next.customerId,
        });
        if (outcome === "completed") {
          holder = next;
          holderVersion += 1;
        }
        return check();
      };
      const accessEndFor = () => {
        const tomorrow = getWorkspaceDate(now).add({ days: 1 }).toString();
        const end = [at(0), tomorrow].toSorted().at(-1) ?? tomorrow;
        return end < at(length) ? end : at(length);
      };
      // A member keeps no date of a pass that ends before it starts.
      const endedFrom = (end: string) => ({ from: end > at(0) ? end : "" });

      for (let step = 0; step < changesPerSequence; step++) {
        for (let edits = random.below(3); edits > 0; edits--)
          staffEdit(today());
        if (random.chance(0.2)) setNow(now.add({ hours: 24 }));
        if (random.chance(0.15)) fill(length + random.below(3));
        const roll = random.below(10);
        if (roll < 4 && length > 1)
          await setLength(1 + random.below(length - 1));
        else if (roll < 8) await setLength(length + 1 + random.below(3));
        else await transfer();
      }

      if (random.chance(0.5)) {
        const end = accessEndFor();
        const outcome = await change("cancel", {
          _tag: "cancel",
          expectedValidUntil: at(length),
          refundValue: 0,
          sendCancellationEmail: false,
        });
        demand(outcome !== "failed", "The cancellation failed");
        if (outcome === "completed") await check(endedFrom(end));
        return log;
      }
      const end = accessEndFor();
      log.push(`${today()} withdraw`);
      const hasDaysAfter = async () =>
        (await readRows()).some((row) => isActive(row) && row.date >= end);
      const isRead = await hasDaysAfter();
      await pool.query(
        "update pass_purchases set status = 'withdrawn', access_ends_on = $2 where id = $1",
        [passId, end]
      );
      const release = () =>
        run(
          reconcileUnlimitedPassReleases({
            now: Temporal.Now.instant(),
            limit: 1,
          })
        );
      await attempt(release);
      // The release job starts from days stored after the end, so a pass with
      // none left is not read again, and staff's later dates stay.
      if (await hasDaysAfter()) unread = false;
      await release();
      if (isRead) await check(endedFrom(end), { hasHistory: false });
      // A day staff moved to today ends with today.
      setNow(now.add({ hours: 24 }));
      await release();
      const finished = await run(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: passId,
            refundAmount: { value: 0, exponent: 2, currency: "CZK" },
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.result)
      );
      demand(finished._tag === "Success", "The withdrawal never finished");
      return log;
    };

    test.each(seeds)(
      "leaves Dotypos and the pass agreeing (seed %d)",
      playSequence
    );
  }
);
