import type * as BookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { Effect } from "effect";

/** Each empty open-space table can also be booked in full. */
export const publicBookingSites = (booking: typeof BookingBackend) => {
  const capacities = [4, 8].values();
  return {
    ...booking,
    seedPreviewDotyposFixture: (
      input: Parameters<typeof booking.seedPreviewDotyposFixture>[0]
    ) => {
      const inventory = booking.seedPreviewDotyposFixture(input);
      const seats = capacities.next().value;
      if (!seats) throw new Error("Missing synthetic room size");
      return {
        ...inventory,
        service: {
          ...inventory.service,
          getTables: () =>
            inventory.service.getTables().pipe(
              Effect.map((tables) =>
                tables.map((table) => ({
                  ...table,
                  tags: [...(table.tags ?? []), "reservation:table"],
                  seats: String(seats),
                }))
              )
            ),
        },
      };
    },
  };
};
