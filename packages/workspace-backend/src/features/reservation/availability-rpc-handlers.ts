import { DotyposService } from "@deskohub/dotypos";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import {
  ReservationAvailabilityQueryRejected,
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { readFaqOccupancyStats } from "../faq/backend/faq-occupancy";
import { readOfficeReservationSeatCapacity } from "../office/backend/office-reservation-capacity";
import { TeamTableInventory } from "../team-table/backend/team-table-inventory";
import { AvailabilityClaims } from "./backend/availability-claims";
import { AdvisoryAvailabilityInventory } from "./backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "./backend/google-calendar-workspace-limitations.service";
import { resolveAvailabilityReplacement } from "./backend/replacement-availability";
import { toReservationRecord } from "./backend/reservation-record";
import {
  AvailabilityGates,
  AvailabilityQueryInvalid,
  type IWorkspaceAvailabilityService,
  TeamTableAvailabilityClosed,
  WorkspaceAvailabilityLive,
  type WorkspaceAvailabilityOccupancyExclusion,
  WorkspaceAvailabilityService,
} from "./backend/workspace-availability.service";

type AvailabilityQueryContext = {
  readonly replacementToken?: string;
  readonly requireReplacementLookup?: true;
  readonly coworkPasses: boolean;
  readonly teamTable: boolean;
};

/**
 * Logs a failed read's tag, never its cause, which can carry provider
 * payloads, before the caller sees it as unavailable.
 */
const unavailableAfterLogging =
  (rpc: string) =>
  <A, E extends { readonly _tag: string }, R>(read: Effect.Effect<A, E, R>) =>
    read.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Reservation availability read failed", {
          rpc,
          errorTag: error._tag,
        })
      ),
      Effect.mapError(() => new ReservationAvailabilityUnavailable())
    );

const calendarLimitations = (calendar: typeof ContainerGoogleCalendar) =>
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(Layer.merge(ContainerCalendarResources, calendar))
  );

const limitations = calendarLimitations(ContainerGoogleCalendar);

const availabilityRuntime = (calendar: typeof limitations) => {
  const inventoryProviders = Layer.merge(ContainerDotypos, calendar);

  const availabilityDependencies = Layer.mergeAll(
    AdvisoryAvailabilityInventory.Provider.pipe(
      Layer.provide(inventoryProviders)
    ),
    AvailabilityClaims.Default,
    TeamTableInventory.Default
  );

  return ({
    coworkPasses,
    teamTable,
  }: Pick<AvailabilityQueryContext, "coworkPasses" | "teamTable">) => {
    const gates = Layer.succeed(AvailabilityGates, {
      coworkPasses: Effect.succeed(coworkPasses),
      teamTable: Effect.succeed(teamTable),
    });
    return WorkspaceAvailabilityLive.pipe(
      Layer.provide(Layer.merge(availabilityDependencies, gates)),
      Layer.provideMerge(inventoryProviders)
    );
  };
};

const reservationAvailabilityRuntime = availabilityRuntime(limitations);
export const checkoutReservationAvailabilityRuntime = availabilityRuntime(
  calendarLimitations(ContainerCheckoutGoogleCalendar)
);

const queryAvailability = <A, E>(
  kind: WorkspaceReservationKind,
  input: AvailabilityQueryContext,
  run: (
    service: IWorkspaceAvailabilityService,
    exclusion: WorkspaceAvailabilityOccupancyExclusion | undefined
  ) => Effect.Effect<A, E>
) => {
  const availability = reservationAvailabilityRuntime(input);
  return Effect.gen(function* () {
    const service = yield* WorkspaceAvailabilityService;
    const replacement = input.replacementToken
      ? resolveAvailabilityReplacement(kind, input.replacementToken)
      : Effect.undefined;
    const exclusion = yield* input.requireReplacementLookup
      ? replacement.pipe(
          Effect.mapError(
            () =>
              new ReservationAvailabilityQueryRejected({
                reason: "replacement-lookup-unavailable",
              })
          )
        )
      : replacement.pipe(Effect.orElseSucceed(() => undefined));
    return yield* run(service, exclusion);
  }).pipe(
    Effect.provide(availability),
    Effect.mapError((error) => {
      if (error instanceof ReservationAvailabilityQueryRejected) return error;
      if (error instanceof AvailabilityQueryInvalid) {
        return new ReservationAvailabilityQueryRejected({ reason: "invalid" });
      }
      if (error instanceof TeamTableAvailabilityClosed) {
        return new ReservationAvailabilityQueryRejected({
          reason: "team-table-closed",
        });
      }
      return new ReservationAvailabilityUnavailable();
    })
  );
};

export const ReservationAvailabilityRpcHandlers =
  ReservationAvailabilityRpcs.toLayer(
    ReservationAvailabilityRpcs.of({
      "ReservationAvailability.query": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getAvailability({ query: input.query, occupancyExclusion })
        ),
      "ReservationAvailability.meetingStartTimes": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getMeetingRoomStartTimes({
              query: input.query,
              occupancyExclusion,
            })
        ),
      "ReservationAvailability.tableSlots": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getTableSlots({ query: input.query, occupancyExclusion })
        ),
      "ReservationAvailability.meetingDates": (input) =>
        queryAvailability(
          "meeting-room",
          input,
          (service, occupancyExclusion) =>
            service.getMeetingRoomUnavailableDates({
              query: input.query,
              occupancyExclusion,
            })
        ),
      "ReservationAvailability.tables": () =>
        Effect.flatMap(DotyposService, (service) => service.getTables()).pipe(
          Effect.provide(ContainerDotypos),
          Effect.mapError(() => new ReservationAvailabilityUnavailable())
        ),
      "ReservationAvailability.activeReservations": ({ startsAt, endsAt }) =>
        Effect.flatMap(DotyposService, (service) =>
          service.listActiveReservationsOverlapping({
            startDate: new Date(startsAt),
            endDate: new Date(endsAt),
          })
        ).pipe(
          Effect.map((records) => records.map(toReservationRecord)),
          Effect.provide(ContainerDotypos),
          Effect.mapError(() => new ReservationAvailabilityUnavailable())
        ),
      "ReservationAvailability.calendarLimitations": (input) =>
        Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
          calendar.listLimitations(input)
        ).pipe(
          Effect.provide(limitations),
          Effect.mapError(() => new ReservationAvailabilityUnavailable())
        ),
      "ReservationAvailability.officeSeatCapacity": () =>
        readOfficeReservationSeatCapacity().pipe(
          Effect.provide(ContainerDotypos),
          unavailableAfterLogging("ReservationAvailability.officeSeatCapacity")
        ),
      "ReservationAvailability.faqOccupancy": () =>
        readFaqOccupancyStats().pipe(
          Effect.provide(ContainerDotypos),
          unavailableAfterLogging("ReservationAvailability.faqOccupancy")
        ),
    })
  );
