import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
  dotyposApiTimeoutDefaultMilliseconds,
} from "@deskohub/dotypos";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { withReservationWriteInvalidation } from "./dotypos-reservation-write-invalidation";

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

export const ContainerDotypos = withReservationWriteInvalidation(
  () => Effect.void
).pipe(Layer.provide(DotyposService.Live), Layer.provide(dotyposRuntime));
