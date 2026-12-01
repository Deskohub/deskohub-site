import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { Effect, Layer, Schema } from "effect";
import { ReservationWriteInvalidation } from "../../dotypos-reservation-write-invalidation";
import { readEnvSchema } from "../../env/env-schema-config";
import { dotyposEnvSchema } from "../../env/workspace-env.schema";
import { shareAcrossRequests } from "../../share-across-requests";

export const WorkspaceDotyposRuntimeConfigLayer = Layer.effect(
  DotyposRuntimeConfig,
  Effect.flatMap(readEnvSchema(dotyposEnvSchema), (env) =>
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
