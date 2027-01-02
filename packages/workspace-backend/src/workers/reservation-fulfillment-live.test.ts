import { expect, expectTypeOf, test } from "bun:test";
import type { DotyposService } from "@deskohub/dotypos";
import type { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import type { IgloohomeService } from "@deskohub/igloohome";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Context, Effect, Exit, Layer, Logger } from "effect";
import type { WorkspaceDatabase } from "../db/database.service";
import { workspaceDatabaseLayer } from "../db/database-provider";
import { makeRecordingWorkspaceDatabase } from "../db/recording-database.test-utils";
import { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { StandaloneHostFeatureFlagSources } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import type { SeatingMapReleaseGate } from "../features/reservation/backend/seating-map-release-gate";
import type { ServerAnalytics } from "../shared/backend/analytics/server-analytics.service";
import { WorkerPaidFulfillmentTriggerLive } from "./paid-fulfillment-triggers";
import {
  WorkerReservationFulfillmentLive,
  type WorkerReservationFulfillmentOverServices,
} from "./reservation-fulfillment-live";

const productionPlaceholderConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  IGLOOHOME_API_URL: "https://igloohome.example.test",
  IGLOOHOME_AUTH_URL: "https://auth.igloohome.example.test",
  IGLOOHOME_CLIENT_ID: "client",
  IGLOOHOME_CLIENT_SECRET: "secret",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  DOTYPOS_BRANCH_ID: "branch",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "secret",
  DOTYPOS_CLOUD_ID: "cloud",
  DOTYPOS_EMPLOYEE_ID: "employee",
  DOTYPOS_REFRESH_TOKEN: "token",
} as const;

// All provider choices stay with the host. There is no default database,
// external provider, release gate or mail delivery in the reusable layer.
type FulfillmentHostServices =
  | WorkspaceDatabase
  | DotyposService
  | SeatingMapReleaseGate
  | IgloohomeService
  | ServerAnalytics
  | EmailConfigTag
  | EmailServiceTag;

test("the reusable fulfillment layer requires the host database, providers and gate", () => {
  expectTypeOf<
    Layer.Services<typeof WorkerReservationFulfillmentOverServices>
  >().toEqualTypeOf<FulfillmentHostServices>();
});

test("the Cloud Run trigger and its fulfillment service read the same worker database", async () => {
  const recording = await makeRecordingWorkspaceDatabase();
  const orderId = workspaceReservationIdSchema.make(
    "019c1000-0000-7000-8000-000000000022"
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const memo = yield* Layer.makeMemoMap;
        // Seed just this run with an empty database. A missing order stops
        // both lookups before any external provider is needed.
        yield* memo.getOrElseMemoize(workspaceDatabaseLayer, scope, () =>
          Layer.buildWithMemoMap(recording.layer, memo, scope)
        );
        const queue = yield* Layer.buildWithMemoMap(
          WorkerPaidFulfillmentTriggerLive,
          memo,
          scope
        );
        const worker = yield* Layer.buildWithMemoMap(
          WorkerReservationFulfillmentLive,
          memo,
          scope
        );
        const ledger = Context.get(queue, FulfillmentLedger);
        expect(Context.get(worker, FulfillmentLedger)).toBe(ledger);
        expect(yield* ledger.findPaidFulfillmentProgress(orderId)).toBeNull();
        expect(recording.statements).toHaveLength(1);
        yield* Context.get(worker, ReservationFulfillment).run(orderId);
        expect(recording.statements).toHaveLength(2);
        for (const statement of recording.statements) {
          expect(statement.params).toContain(orderId);
        }
      })
    ).pipe(
      Effect.provide(
        Layer.merge(
          Logger.layer([]),
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord(productionPlaceholderConfig)
          )
        ).pipe(Layer.merge(StandaloneHostFeatureFlagSources))
      )
    )
  );
});

test("WorkerReservationFulfillmentLive builds from production provider config and fails without required settings", async () => {
  const built = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        WorkerReservationFulfillmentLive.pipe(
          Layer.provide(StandaloneHostFeatureFlagSources)
        )
      )
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord(productionPlaceholderConfig)
        )
      )
    )
  );
  expect(Exit.isSuccess(built)).toBe(true);

  const { CHECKOUT_PAY_STATE_KEYS: _omittedKeys, ...withoutSealedKeys } =
    productionPlaceholderConfig;
  const missingSealedKeys = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        WorkerReservationFulfillmentLive.pipe(
          Layer.provide(StandaloneHostFeatureFlagSources)
        )
      )
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(withoutSealedKeys))
      )
    )
  );
  expect(Exit.isFailure(missingSealedKeys)).toBe(true);

  const {
    IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: _omittedDevice,
    ...withoutDeviceId
  } = productionPlaceholderConfig;
  const missingDeviceId = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        WorkerReservationFulfillmentLive.pipe(
          Layer.provide(StandaloneHostFeatureFlagSources)
        )
      )
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(withoutDeviceId))
      )
    )
  );
  expect(Exit.isFailure(missingDeviceId)).toBe(true);
});
