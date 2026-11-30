import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { withReservationWriteInvalidation } from "@deskohub/workspace-backend/shared/dotypos-reservation-write-invalidation";
import { shareAcrossRequests } from "@deskohub/workspace-backend/shared/share-across-requests";
import { Effect, Layer, Schema } from "effect";
import { env } from "@/env";
import { expireCacheTag } from "@/shared/backend/cache-invalidation";

export const WorkspaceDotyposRuntimeConfigLayer = Layer.effect(
  DotyposRuntimeConfig,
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
);

export const ReservationWritesExpireSharedReads =
  withReservationWriteInvalidation((tags) =>
    Effect.forEach(tags, expireCacheTag, { discard: true })
  );

/** One Dotypos adapter, and its token cache, for the whole process. */
export const WorkspaceDotyposLayer = shareAcrossRequests(
  ReservationWritesExpireSharedReads.pipe(
    Layer.provide(DotyposService.Live),
    Layer.provide(WorkspaceDotyposRuntimeConfigLayer)
  )
);
