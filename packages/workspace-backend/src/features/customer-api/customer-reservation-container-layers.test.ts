import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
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
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import { WithdrawalReleaseGate } from "../withdrawal/backend/withdrawal-release-gate";
import { CustomerReservationLayers } from "./customer-reservation-layers";

forbidCheckoutNetwork();

describe("CustomerReservationContainerLayers", () => {
  test("loads without provider configuration and builds nothing on import", async () => {
    const { CustomerReservationContainerLayers } = await import(
      "./customer-reservation-container-layers"
    );

    expect(Layer.isLayer(CustomerReservationContainerLayers)).toBe(true);
  });

  test("builds shared withdrawal service and host release gate on an installed preview without real provider credentials", async () => {
    const { CustomerReservationContainerLayers } = await import(
      "./customer-reservation-container-layers"
    );
    const runtime = runtimeFor(1888, "api");
    const harness = makePreviewHarness("customer-api-1888");
    const database = await makeRecordingWorkspaceDatabase(() => []);
    const lock = Layer.succeed(
      WorkspaceDatabaseAdvisoryLock,
      WorkspaceDatabaseAdvisoryLock.make({
        client: database.db.$client,
        maxConnections: 2,
      })
    );
    const reviews = Layer.mock(ReviewAccounts)({
      isReviewAccount: () => Effect.succeed(false),
    });
    const host = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
        dotypos: harness.dotypos,
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          online_withdrawal: true,
        }),
      })
    );

    const open = await Effect.runPromise(
      Effect.gen(function* () {
        const layers = yield* CustomerReservationLayers;
        return yield* Effect.gen(function* () {
          const isOpen = yield* WithdrawalReleaseGate.isOpen;
          const withdrawals = yield* WithdrawalService;
          yield* withdrawals.settleRecorded({
            contract: { kind: "reservation", id: "synthetic-none" },
            receiptEmail: testEmailAddress("customer-api-withdrawal"),
            submittedAt: Temporal.Instant.from("2026-06-02T08:00:00Z"),
          });
          return isOpen;
        }).pipe(
          Effect.provide(
            layers.withdrawals.pipe(
              Layer.provide(CustomerAuthentication.NoSession)
            )
          )
        );
      }).pipe(
        Effect.provide(
          CustomerReservationContainerLayers.pipe(
            Layer.provide(
              Layer.mergeAll(
                database.layer,
                lock,
                reviews,
                StandaloneBackendHost
              )
            ),
            Layer.provideMerge(host)
          )
        )
      )
    );

    expect(open).toBe(true);
    expect(harness.builds.dotypos).toBeGreaterThanOrEqual(1);
    expect(
      database.statements.some((statement) =>
        statement.sql.includes('from "contract_withdrawals"')
      )
    ).toBe(true);
  });
});
