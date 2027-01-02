import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { Effect, Layer, Schema } from "effect";
import { ContainerDotypos } from "../../container-dotypos";
import { ReservationWriteInvalidation } from "../../dotypos-reservation-write-invalidation";
import { readEnvSchema } from "../../env/env-schema-config";
import { dotyposEnvSchema } from "../../env/workspace-env.schema";
import { previewHostConfiguration } from "../../preview-host-configuration";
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

const ordinaryWorkspaceDotyposLayer = shareAcrossRequests(
  ReservationWriteInvalidation.pipe(
    Layer.provide(DotyposService.Live),
    Layer.provide(WorkspaceDotyposRuntimeConfigLayer)
  )
);

/**
 * One Dotypos adapter, and its token cache, for the whole process unless an
 * installed preview host is marked by `PreviewExternalProviders` or
 * `PreviewTaskPublication`, in which case it delegates to `ContainerDotypos`
 * without process-wide sharing.
 */
export const WorkspaceDotyposLayer = Layer.unwrap(
  Effect.context<never>().pipe(
    Effect.map((services) =>
      previewHostConfiguration(services) !== undefined
        ? ContainerDotypos
        : ordinaryWorkspaceDotyposLayer
    )
  )
);
