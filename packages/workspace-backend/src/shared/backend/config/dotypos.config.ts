import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { Config, Effect, Layer, Option, Record, Schema } from "effect";
import { ReservationWriteInvalidation } from "../../dotypos-reservation-write-invalidation";
import { dotyposEnvSchema } from "../../env/workspace-env.schema";
import { shareAcrossRequests } from "../../share-across-requests";

/**
 * The Dotypos variables as the environment sets them; an empty value counts
 * as unset, as it does for the Workspace environment.
 */
const dotyposEnv = Effect.all(
  Record.map(dotyposEnvSchema.fields, (_, name) =>
    Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined))
  )
).pipe(
  Effect.orDie,
  Effect.flatMap(Schema.decodeUnknownEffect(dotyposEnvSchema))
);

export const WorkspaceDotyposRuntimeConfigLayer = Layer.effect(
  DotyposRuntimeConfig,
  Effect.flatMap(dotyposEnv, (env) =>
    Schema.decodeUnknownEffect(DotyposRuntimeConfigSchema)({
      clientId: env.DOTYPOS_CLIENT_ID,
      clientSecret: env.DOTYPOS_CLIENT_SECRET,
      refreshToken: env.DOTYPOS_REFRESH_TOKEN,
      cloudId: env.DOTYPOS_CLOUD_ID,
      branchId: env.DOTYPOS_BRANCH_ID,
      employeeId: env.DOTYPOS_EMPLOYEE_ID,
      apiUrl: env.DOTYPOS_API_URL,
      apiTimeout: env.DOTYPOS_API_TIMEOUT,
      reservationTableIds: [],
    })
  )
);

/** One Dotypos adapter, and its token cache, for the whole process. */
export const WorkspaceDotyposLayer = shareAcrossRequests(
  ReservationWriteInvalidation.pipe(
    Layer.provide(DotyposService.Live),
    Layer.provide(WorkspaceDotyposRuntimeConfigLayer)
  )
);
