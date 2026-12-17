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

const providerInventory = ContainerBrowsingInventory.pipe(
  Layer.provide(
    Layer.merge(
      ContainerDotypos,
      containerCalendarLimitations(ContainerGoogleCalendar)
    )
  )
);

/** Resolve the current configuration on each read, even when closures are cached. */
const readInventory = <A, E>(
  operation: string,
  read: (
    inventory: AdvisoryAvailabilityInventory["Service"]
  ) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Layer.build(providerInventory).pipe(
      Effect.mapError(
        (cause) =>
          new SharedSnapshotLoadFailure({
            service: "availability-inventory",
            operation,
            cause,
          })
      ),
      Effect.flatMap((built) =>
        read(Context.get(built, AdvisoryAvailabilityInventory))
      )
    )
  );

/**
 * The advisory inventory, with live Dotypos reads and short-lived closures.
 * A provider that isn't configured fails only the read, as unavailable.
 */
export const ContainerAvailabilityInventory = Layer.succeed(
  AdvisoryAvailabilityInventory,
  {
    tables: readInventory("getTables", (inventory) => inventory.tables),
    listActiveReservationsOverlapping: (interval) =>
      readInventory("listActiveReservationsOverlapping", (inventory) =>
        inventory.listActiveReservationsOverlapping(interval)
      ),
    listLimitations: (query) =>
      readInventory("listLimitations", (inventory) =>
        inventory.listLimitations(query)
      ),
  }
);
