import {
  type DotyposCustomerId,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { AdministrationReadCore } from "@deskohub/workspace-backend/features/administration/administration-read-core";
import {
  type AdministrationBookingSummary,
  type AdministrationSortDirection,
  findBookingTable,
  type SafeReservationRow,
  safeReservationSelection,
  toBookingSummary,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
import { eq, inArray } from "drizzle-orm";
import { DateTime, Effect, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { workspaceReservations } from "@/db/schema";
import { loadEarlySetupDetails } from "@/features/reservation/backend/early-setup-details";
import { StoredReservationDetails } from "@/features/reservation/backend/stored-reservation-details.server";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { getAdministrationPagination } from "./listing";
import {
  getAdministrationReservationHeldRangeBounds,
  getBookedStart,
  getBookedStartsAt,
  getReservationDate,
  isAdministrationDateInRange,
} from "./reservation-booked-date";

const bookingPageSize = 24;

export type AdministrationBookingListInput = {
  readonly date: string;
  readonly direction?: AdministrationSortDirection;
  readonly page?: number;
  readonly sort?: AdministrationBookingSort;
};

type AdministrationBookingSort = "booking" | "status";

export type AdministrationBookingPage = {
  readonly items: readonly AdministrationBookingSummary[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
};

export type AdministrationBookingDetail = {
  readonly booking: AdministrationBookingSummary;
  readonly references: {
    readonly bookingId: DotyposReservationId;
    readonly customerId: DotyposCustomerId | null;
    readonly workspaceReservationId: WorkspaceReservationId | null;
  };
};

export const makeAdministrationBookingReads = Effect.fnUntraced(function* ({
  loadBookingTables,
}: AdministrationReadCore) {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const customerDirectory = yield* AdministrationCustomerDirectory;

  const listBookings = Effect.fn("AdministrationService.listBookings")(
    function* (input: AdministrationBookingListInput) {
      // Dotypos holds an early-setup meeting room from before its booked
      // start, so the read starts that much earlier and the bookings'
      // stored details decide their booked start, date, and order.
      const range = { from: input.date, to: input.date };
      const heldBookings = yield* dotypos.listReservations({
        ...getAdministrationReservationHeldRangeBounds(range),
        order: "startDateAscending",
      });
      const earlySetupDetails = yield* loadEarlySetupDetails(
        db,
        heldBookings.map(({ id }) => id)
      );
      const direction = input.direction === "desc" ? -1 : 1;
      const sortedBookings = heldBookings
        .flatMap((booking) => {
          const details = earlySetupDetails.get(booking.id);
          return isAdministrationDateInRange(
            getReservationDate(booking, details),
            range
          )
            ? [{ booking, startsAt: getBookedStart(booking, details) }]
            : [];
        })
        .toSorted((left, right) => {
          const byStart = Temporal.Instant.compare(
            left.startsAt,
            right.startsAt
          );
          const primary =
            input.sort === "status"
              ? left.booking.status.localeCompare(right.booking.status)
              : byStart;
          return (
            direction *
            (primary ||
              byStart ||
              left.booking.id.localeCompare(right.booking.id))
          );
        })
        .map(({ booking }) => booking);
      const pagination = getAdministrationPagination({
        pageSize: bookingPageSize,
        requestedPage: input.page,
        total: sortedBookings.length,
      });
      const pageBookings = sortedBookings.slice(
        pagination.offset,
        pagination.offset + bookingPageSize
      );
      const bookingIds = pageBookings.map(({ id }) => id);
      const customerIds = [
        ...new Set(
          pageBookings.flatMap((booking) =>
            booking._customerId ? [booking._customerId] : []
          )
        ),
      ];
      const { customersById, rows, tables } = yield* Effect.all(
        {
          customersById: customerDirectory.findMany(customerIds),
          rows:
            bookingIds.length > 0
              ? db
                  .select(safeReservationSelection)
                  .from(workspaceReservations)
                  .where(
                    inArray(
                      workspaceReservations.dotyposReservationId,
                      bookingIds
                    )
                  )
                  .pipe(Effect.flatMap(StoredReservationDetails.decodeRows))
              : Effect.succeed<readonly SafeReservationRow[]>([]),
          tables: loadBookingTables(),
        },
        { concurrency: 3 }
      );
      const rowsByBookingId = new Map(
        rows.flatMap((row) =>
          row.dotyposReservationId
            ? [[row.dotyposReservationId, row] as const]
            : []
        )
      );
      const tablesById = new Map(
        tables.map((table) => [table.id, table] as const)
      );

      const now = yield* DateTime.nowAsDate;
      return {
        items: pageBookings.map((booking) =>
          toBookingSummary({
            booking,
            now,
            customer: booking._customerId
              ? (customersById.get(booking._customerId) ?? null)
              : null,
            row: rowsByBookingId.get(booking.id) ?? null,
            table: booking._tableId
              ? (tablesById.get(booking._tableId) ?? null)
              : null,
          })
        ),
        page: pagination.page,
        pageCount: pagination.pageCount,
        total: sortedBookings.length,
      } satisfies AdministrationBookingPage;
    }
  );

  /** The Dotypos booking, or null when Dotypos no longer has it. */
  const findBookingDetails = (id: DotyposReservationId) =>
    dotypos.getReservation(id).pipe(
      Effect.map(Option.getOrNull),
      // A missing booking is the none above, so a not-found rejection
      // here is the booking's linked customer missing, which also reads
      // as no booking for now.
      Effect.catchIf(
        (failure) =>
          failure._tag === "DotyposRejected" && failure.reason === "not-found",
        () => Effect.succeed(null)
      )
    );

  const loadBooking = Effect.fn("AdministrationService.loadBooking")(function* (
    id: DotyposReservationId
  ) {
    const { details, rows, tables } = yield* Effect.all(
      {
        details: findBookingDetails(id),
        rows: db
          .select(safeReservationSelection)
          .from(workspaceReservations)
          .where(eq(workspaceReservations.dotyposReservationId, id))
          .limit(1)
          .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
        tables: loadBookingTables(),
      },
      { concurrency: 3 }
    );
    if (!details) return null;
    const { customer, reservation } = details;
    const [row] = rows;
    const booking = toBookingSummary({
      booking: { ...reservation, id },
      customer,
      now: yield* DateTime.nowAsDate,
      row: row ?? null,
      table: findBookingTable(tables, reservation._tableId),
    });

    return {
      booking,
      references: {
        bookingId: id,
        customerId: booking.customerId,
        workspaceReservationId: booking.linkedReservation?.id ?? null,
      },
    } satisfies AdministrationBookingDetail;
  });

  const loadBookingBreadcrumb = Effect.fn(
    "AdministrationService.loadBookingBreadcrumb"
  )(function* (id: DotyposReservationId) {
    const { details, earlySetupDetails, tables } = yield* Effect.all(
      {
        details: findBookingDetails(id),
        earlySetupDetails: loadEarlySetupDetails(db, [id]),
        tables: loadBookingTables(),
      },
      { concurrency: 3 }
    );
    if (!details) return null;
    return {
      startsAt: getBookedStartsAt(
        details.reservation,
        earlySetupDetails.get(id)
      ),
      tableName:
        findBookingTable(tables, details.reservation._tableId)?.name ?? null,
    };
  });

  return { listBookings, loadBooking, loadBookingBreadcrumb };
});
