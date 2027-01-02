import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Effect, Layer, Result } from "effect";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { reservationAccessAdministration } from "./admin-reservation-writes";
import { ReservationAccessAdministration } from "./reservation-access-administration.service";

const operator = async (role: "tasks-worker" | "api") => {
  const runtime = runtimeFor(1878, role);
  const database = await makeRecordingWorkspaceDatabase();
  const harness = makePreviewHarness("entry");
  const host = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    previewExternalProviders({
      role,
      binding: bindingFor(runtime),
      dotypos: harness.dotypos,
    }),
    configured({
      ...runtimeSettingsFor(runtime),
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "synthetic-entry",
      WORKSPACE_PUBLIC_ORIGIN: "https://preview-staff.invalid",
      CHECKOUT_PAY_STATE_KEYS: `v1:${randomBytes(32).toString("base64url")}`,
      ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC_V1",
      ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC_V1: `v1:${randomBytes(32).toString("base64url")}`,
    })
  );
  const result = await ReservationAccessAdministration.pipe(
    Effect.provide(
      reservationAccessAdministration.pipe(
        Layer.provide(StandaloneBackendHost),
        Layer.provide(host)
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  return Result.isSuccess(result) ? "available" : result.failure._tag;
};

test("only the installed API can recover door access on behalf of staff", async () => {
  expect(await operator("api")).toBe("available");
  expect(await operator("tasks-worker")).toBe("ConfigError");
});
