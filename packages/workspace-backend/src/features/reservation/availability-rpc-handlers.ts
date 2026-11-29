import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
  dotyposApiTimeoutDefaultMilliseconds,
} from "@deskohub/dotypos";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import {
  ReservationAvailabilityQueryRejected,
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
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

const dotyposRuntime = Layer.effect(
  DotyposRuntimeConfig,
  Effect.gen(function* () {
    const config = yield* Config.all({
      apiUrl: Config.String("DOTYPOS_API_URL"),
      apiTimeout: Config.Number("DOTYPOS_API_TIMEOUT").pipe(
        Config.withDefault(dotyposApiTimeoutDefaultMilliseconds)
      ),
      branchId: Config.String("DOTYPOS_BRANCH_ID"),
      clientId: Config.String("DOTYPOS_CLIENT_ID"),
      clientSecret: Config.Redacted("DOTYPOS_CLIENT_SECRET"),
      cloudId: Config.String("DOTYPOS_CLOUD_ID"),
      employeeId: Config.String("DOTYPOS_EMPLOYEE_ID"),
      refreshToken: Config.Redacted("DOTYPOS_REFRESH_TOKEN"),
    });
    return yield* Schema.decodeEffect(DotyposRuntimeConfigSchema)({
      ...config,
      clientSecret: Redacted.value(config.clientSecret),
      refreshToken: Redacted.value(config.refreshToken),
      reservationTableIds: [],
    });
  })
);

const dotypos = DotyposService.Live.pipe(Layer.provide(dotyposRuntime));

const limitations = GoogleCalendarWorkspaceLimitationsService.Default.pipe(
  Layer.provide(
    Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
  )
);

const inventoryProviders = Layer.merge(dotypos, limitations);

const availabilityDependencies = Layer.mergeAll(
  AdvisoryAvailabilityInventory.Provider.pipe(
    Layer.provide(inventoryProviders)
  ),
  AvailabilityClaims.Default,
  TeamTableInventory.Default
);

type AvailabilityQueryContext = {
  readonly replacementToken?: string;
  readonly requireReplacementLookup?: true;
  readonly coworkPasses: boolean;
  readonly teamTable: boolean;
};

const queryAvailability = <A, E>(
  kind: WorkspaceReservationKind,
  input: AvailabilityQueryContext,
  run: (
    service: IWorkspaceAvailabilityService,
    exclusion: WorkspaceAvailabilityOccupancyExclusion | undefined
  ) => Effect.Effect<A, E>
) => {
  const gates = Layer.succeed(AvailabilityGates, {
    coworkPasses: Effect.succeed(input.coworkPasses),
    teamTable: Effect.succeed(input.teamTable),
  });
  const availability = WorkspaceAvailabilityLive.pipe(
    Layer.provide(Layer.merge(availabilityDependencies, gates)),
    Layer.provideMerge(inventoryProviders)
  );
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
          Effect.provide(dotypos),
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
          Effect.provide(dotypos),
          Effect.mapError(() => new ReservationAvailabilityUnavailable())
        ),
      "ReservationAvailability.calendarLimitations": (input) =>
        Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
          calendar.listLimitations(input)
        ).pipe(
          Effect.provide(limitations),
          Effect.mapError(() => new ReservationAvailabilityUnavailable())
        ),
    })
  );
