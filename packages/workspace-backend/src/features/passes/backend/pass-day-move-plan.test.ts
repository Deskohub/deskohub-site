import { expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposReservationIdSchema,
  type DotyposTable,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  getTableBookingOccupancyById,
  type OccupancyWindow,
  type TableBooking,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import { type MovablePassDay, planPassDayMove } from "./pass-day-move-plan";

const blocked = DotyposTableIdSchema.make("blocked");
const free = DotyposTableIdSchema.make("free");

const table = (id: typeof blocked, seats: number): DotyposTable => ({
  id,
  _cloudId: DotyposCloudIdSchema.make("cloud"),
  display: true,
  enabled: true,
  name: id,
  seats: String(seats),
  tags: ["cowork:open-space"],
});

const between = (startHour: number, endHour: number): OccupancyWindow => ({
  startsAt: Date.UTC(2099, 5, 10, startHour),
  endsAt: Date.UTC(2099, 5, 10, endHour),
});
const booking = (
  startHour: number,
  endHour: number,
  seats = 1
): TableBooking => ({
  ...between(startHour, endHour),
  tableId: blocked,
  seats,
});

const passDay = booking(6, 18);
const source: MovablePassDay = {
  reservationId: workspaceReservationIdSchema.make(crypto.randomUUID()),
  passId: orderIdSchema.make(crypto.randomUUID()),
  serviceDate: plainDateStringSchema.make("2099-06-10"),
  sourceReservationId: DotyposReservationIdSchema.make("pass-day"),
  booking: passDay,
  serviceDay: between(6, 18),
};

const plan = (others: readonly TableBooking[], window: OccupancyWindow) => {
  const tables = [table(blocked, 2), table(free, 2)];
  const bookings = [passDay, ...others];
  return planPassDayMove({
    sources: [source],
    bookings,
    tables,
    candidates: tables.slice(0, 1).map((blockedTable) => ({
      table: blockedTable,
      seatCapacity: 2,
    })),
    window,
    occupancy: getTableBookingOccupancyById(bookings, window),
    seats: 1,
    requireEmpty: false,
  });
};

test("moves a pass day that takes the seat an overlapping booking needs", () => {
  expect(plan([booking(6, 12)], between(10, 14))?.targetTableId).toBe(free);
});

test("leaves a pass day whose move wouldn't free a seat when the table is fullest", () => {
  expect(plan([booking(19, 23, 2)], between(10, 23))).toBeUndefined();
});
