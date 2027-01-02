import { Context, Effect, Layer } from "effect";
import { AdvisoryAvailabilityInventory } from "../features/reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "./container-calendar";
import { ContainerDotypos } from "./container-dotypos";
import { SharedSnapshotLoadFailure } from "./snapshot-load-failure";

/** Workspace limitations read from the given Google Calendar. */
export const containerCalendarLimitations = (
  calendar: typeof ContainerGoogleCalendar
) =>
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(Layer.merge(ContainerCalendarResources, calendar))
  );

/** Shared by public availability queries and the Customer API. */
export const ContainerBrowsingInventory =
  AdvisoryAvailabilityInventory.Browsing.pipe(
    Layer.provide(ContainerCalendarResources)
  );

const inventoryProviders = Layer.merge(
  ContainerDotypos,
  containerCalendarLimitations(ContainerGoogleCalendar)
);

/**
 * Resolves the current configuration on each read, even when closures are
 * cached. A provider that isn't configured fails only the read, as
 * unavailable.
 */
const resolvingOnEachRead = <E>(
  inventoryLayer: Layer.Layer<AdvisoryAvailabilityInventory, E>
) => {
  const read = <A, ReadError>(
    operation: string,
    use: (
      inventory: AdvisoryAvailabilityInventory["Service"]
    ) => Effect.Effect<A, ReadError>
  ) =>
    Effect.scoped(
      Layer.build(inventoryLayer).pipe(
        Effect.mapError(
          (cause) =>
            new SharedSnapshotLoadFailure({
              service: "availability-inventory",
              operation,
              cause,
            })
        ),
        Effect.flatMap((built) =>
          use(Context.get(built, AdvisoryAvailabilityInventory))
        )
      )
    );
  return Layer.succeed(AdvisoryAvailabilityInventory, {
    tables: read("getTables", (inventory) => inventory.tables),
    listActiveReservationsOverlapping: (interval) =>
      read("listActiveReservationsOverlapping", (inventory) =>
        inventory.listActiveReservationsOverlapping(interval)
      ),
    listLimitations: (query) =>
      read("listLimitations", (inventory) => inventory.listLimitations(query)),
  });
};

/** The advisory inventory for browsing, which shares recent provider reads. */
export const ContainerAvailabilityInventory = resolvingOnEachRead(
  ContainerBrowsingInventory.pipe(Layer.provide(inventoryProviders))
);

/**
 * Reads every provider live. Listing offerings and resolving a selection
 * refuse seats above the tables' capacity, so an older table list would refuse
 * a booking that fits.
 */
export const ContainerBookingInventory = resolvingOnEachRead(
  AdvisoryAvailabilityInventory.Provider.pipe(Layer.provide(inventoryProviders))
);
