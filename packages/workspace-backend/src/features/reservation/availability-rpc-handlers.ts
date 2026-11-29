import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
  dotyposApiTimeoutDefaultMilliseconds,
} from "@deskohub/dotypos";
import {
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { GoogleCalendarWorkspaceLimitationsService } from "./backend/google-calendar-workspace-limitations.service";

import { toReservationRecord } from "./backend/reservation-record";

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

export const ReservationAvailabilityRpcHandlers =
  ReservationAvailabilityRpcs.toLayer(
    ReservationAvailabilityRpcs.of({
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
