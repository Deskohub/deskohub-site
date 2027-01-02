import { expect, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AdminReservationsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { dotyposEnvironment } from "../../shared/backend/config/dotypos.config.test-utils";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  allPreviewMarkerCases,
  forgedProviders,
  forgedPublication,
  untypedPublication,
  validTaskPublicationFor,
} from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { StandaloneHostFeatureFlagSources } from "../feature-flags/backend/standalone-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import { WithdrawalUnavailableError } from "../withdrawal/backend/withdrawal-recording";
import {
  AdminReservationsRpcHandlers,
  adminReservationsRpcHandlersOver,
} from "./admin-reservations-rpc-handlers";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import {
  historyReservationRow,
  makeRecordingTransport,
  usablePostHogSettings,
  withForbiddenGlobalFetch,
} from "./posthog-history.test-utils";
import { postHogHistoryConfig } from "./posthog-history-config";
import { PostHogHistoryRuntimeConfig } from "./posthog-reservation-history";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "./reservation-access-administration.service";
import {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "./reservation-administration.service";

const actionLog = inMemoryAdministrationActionLog();

const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

type Scenario = {
  readonly host?: Layer.Layer<never>;
  readonly caller?: "administrator" | "customer";
  readonly failing?: "dotypos" | "export-source" | "defect";
  readonly refusing?: boolean;
  readonly withdrawal?: "missing" | "unavailable";
};

const run = (
  scenario: Scenario,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: unknown[] = [];
  const log = capturedCloudLog();
  const reads = Layer.mock(AdministrationReservationReads)({
    listReservations: (input) => {
      calls.push({ list: input });
      return scenario.failing === "defect"
        ? Effect.die(crash())
        : Effect.succeed({
            items: [],
            page: 1,
            pageCount: 1,
            total: 0,
            dateFilterUnavailable: false,
            dateSortUnavailable: true,
          });
    },
    countReservationsNeedingAttention: () => Effect.succeed(5),
    countReservationsNeedingRefund: () =>
      scenario.failing === "dotypos"
        ? Effect.die(
            new DotyposUnavailable({
              operation: "listReservations",
              reason: "server",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed(3),
    loadReservation: (id) => {
      calls.push({ load: id });
      return Effect.succeed(null);
    },
    findReservationId: (identifier) => {
      calls.push({ find: identifier });
      return Effect.succeed(reservationId);
    },
    exportReservations: (input) => {
      calls.push({ export: input });
      return scenario.failing === "export-source"
        ? Effect.fail(
            new AdministrationListSourceUnavailableError({
              source: "booking-details",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed([]);
    },
  });
  const writes = {
    administration: Layer.mock(ReservationAdministrationService)({
      cancel: (input) => {
        calls.push({ cancel: input });
        return scenario.refusing
          ? Effect.fail(
              new ReservationAdministrationError({
                code: "not_cancellable",
                reason: "pending_payment",
                message: "Synthetic refusal",
                cause: databaseFailure(),
              })
            )
          : Effect.succeed({
              outcome: "cancelled" as const,
              email: "sent" as const,
              invoice: null,
            });
      },
      restore: (input) => {
        calls.push({ restore: input });
        return scenario.refusing
          ? Effect.fail(
              new ReservationAdministrationError({
                code: "not_restorable",
                reason: "refund_acknowledgement_required",
                refundedPayment: {
                  amount: { value: 12_100, exponent: 2, currency: "CZK" },
                  coverage: "full",
                },
                message: "Synthetic refusal",
              })
            )
          : Effect.die(crash());
      },
    }),
    access: Layer.mock(ReservationAccessAdministration)({
      mutate: (input) => {
        calls.push({ mutate: input });
        return Effect.fail(
          new ReservationAccessAdministrationError({
            reason: "invalid_state",
            message: "Synthetic refusal",
          })
        );
      },
    }),
    withdrawals: Layer.mock(WithdrawalService)({
      settleNow: (contract) => {
        calls.push({ settle: contract });
        return scenario.withdrawal === "unavailable"
          ? Effect.fail(
              new WithdrawalUnavailableError({ message: "Synthetic outage" })
            )
          : Effect.succeed(Option.none());
      },
    }),
  };
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("reservations-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminReservationsRpcHandlersOver(reads, writes).pipe(
      Layer.provide(StandaloneHostFeatureFlagSources),
      Layer.provide(scenario.host ?? Layer.empty)
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(scenario.caller !== "customer"),
          }),
          actionLog.layer
        )
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

const makeClient = () =>
  RpcTest.makeClient(AdminReservationsRpcs, { flatten: true });

const successOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result;

test("lists reservations with the requested criteria and flags", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.listReservations", {
      page: 2,
      status: "needs_attention",
      includePassDays: true,
    })
  );
  expect(successOf(result)).toMatchObject({
    total: 0,
    dateSortUnavailable: true,
  });
  expect(calls).toEqual([
    { list: { page: 2, status: "needs_attention", includePassDays: true } },
  ]);
});

test("the paired API includes pass days in both lists and exports only while its release is open", async () => {
  const cases = [true, false, undefined] as const;
  const responses = await Promise.all(
    cases.map(async (released, index) => {
      const runtime = runtimeFor(1878 + index, "api");
      const host = Layer.merge(
        validTaskPublicationFor(runtime, "api"),
        observingConfig({
          ...runtimeSettingsFor(runtime),
          POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
            cowork_passes: released,
          }),
        }).layer
      );
      const answer = await run({ host }, (client) =>
        Effect.gen(function* () {
          yield* client("AdminReservations.listReservations", {
            page: 2,
            status: "needs_attention",
          });
          yield* client("AdminReservations.exportReservations", {
            status: "needs_attention",
          });
          yield* client("AdminReservations.listReservations", {
            includePassDays: !released,
          });
          yield* client("AdminReservations.exportReservations", {
            includePassDays: !released,
          });
        })
      );
      expect(Result.isSuccess(answer.result)).toBe(true);
      return answer.calls;
    })
  );
  expect(responses).toEqual(
    cases.map((released) => {
      const flag = released ? { includePassDays: true } : {};
      return [
        { list: { page: 2, status: "needs_attention", ...flag } },
        { export: { status: "needs_attention", ...flag } },
        { list: flag },
        { export: flag },
      ];
    })
  );
});

test("answers an unknown reservation as null", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(successOf(result)).toBeNull();
  expect(calls).toEqual([{ load: reservationId }]);
});

test("finds a reservation by an administrator's identifier", async () => {
  const { result } = await run({}, (client) =>
    client("AdminReservations.findReservationId", { identifier: "ABC123" })
  );
  expect(successOf(result)).toBe(reservationId);
});

test("counts the reservations in each work queue", async () => {
  const attention = await run({}, (client) =>
    client("AdminReservations.countReservationsNeedingAttention", undefined)
  );
  expect(successOf(attention.result)).toBe(5);
  const refunds = await run({}, (client) =>
    client("AdminReservations.countReservationsNeedingRefund", undefined)
  );
  expect(successOf(refunds.result)).toBe(3);
});

test("reads Dotypos failures and defects as unavailable", async () => {
  for (const [failing, rpc, causes, call] of [
    [
      "dotypos",
      "AdminReservations.countReservationsNeedingRefund",
      ["Die", "DotyposUnavailable", ...databaseFailureCauses],
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.countReservationsNeedingRefund", undefined),
    ],
    [
      "defect",
      "AdminReservations.listReservations",
      crashCauses,
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.listReservations", {}),
    ],
  ] as const) {
    const { result, lines } = await run({ failing }, call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminReservationsUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminReservationsUnavailable",
      causes,
    });
  }
});

test("tells an incomplete export apart from an unavailable one", async () => {
  const { result, lines } = await run({ failing: "export-source" }, (client) =>
    client("AdminReservations.exportReservations", {})
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminReservationExportUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminReservations.exportReservations",
    answer: "AdminReservationExportUnavailable",
    causes: [
      "AdministrationListSourceUnavailableError",
      ...databaseFailureCauses,
    ],
  });
});

test("refuses a caller without an administrator grant", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toEqual([]);
});

const historyEnvironment = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.map(
      PostHogHistoryRuntimeConfig,
      (config) => config.environment
    ).pipe(
      Effect.provide(
        postHogHistoryConfig.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
        )
      )
    )
  );

test("queries PostHog history under the stage the container serves", async () => {
  expect(
    await historyEnvironment({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      POSTHOG_API_KEY: "synthetic-key",
    })
  ).toBe("production");
  expect(await historyEnvironment({ VERCEL_ENV: "preview" })).toBe("preview");
  expect(await historyEnvironment({})).toBe("development");
});

test("cancels as the gated administrator and returns the collected cache tags", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: true,
    })
  );
  expect(successOf(result)).toEqual({
    result: { outcome: "cancelled", email: "sent", invoice: null },
    invalidated: [],
  });
  expect(calls).toMatchObject([
    {
      cancel: {
        reservationId,
        sendCancellationEmail: true,
        actor: { administrator: { accountId: "synthetic-actor" } },
      },
    },
  ]);
});

test("keeps a refusal's code, reason and refunded payment across the wire", async () => {
  const cancelled = await run({ refusing: true }, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: false,
    })
  );
  expect(cancelled.result).toMatchObject({
    failure: {
      _tag: "AdminReservationMutationRefused",
      code: "not_cancellable",
      reason: "pending_payment",
    },
  });
  // The refusal hides a failed read, which only the log can tell.
  expectFailureLogged(cancelled.lines, {
    rpc: "AdminReservations.cancelReservation",
    answer: "AdminReservationMutationRefused",
    causes: ["ReservationAdministrationError", ...databaseFailureCauses],
    severity: "WARNING",
  });
  const restored = await run({ refusing: true }, (client) =>
    client("AdminReservations.restoreReservation", {
      reservationId,
      acknowledgeRefundedPayment: false,
      sendRestorationEmail: false,
    })
  );
  expect(restored.result).toMatchObject({
    failure: {
      _tag: "AdminReservationMutationRefused",
      reason: "refund_acknowledgement_required",
      refundedPayment: { coverage: "full" },
    },
  });
  expect(restored.lines).toEqual([]);
});

test("reads a restore defect as unavailable", async () => {
  const { result, lines } = await run({}, (client) =>
    client("AdminReservations.restoreReservation", {
      reservationId,
      acknowledgeRefundedPayment: true,
      sendRestorationEmail: false,
    })
  );
  expect(result).toMatchObject({
    failure: { _tag: "AdminReservationsUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminReservations.restoreReservation",
    answer: "AdminReservationsUnavailable",
    causes: crashCauses,
  });
});

test("records the withdrawal settlement and tells a missing withdrawal apart", async () => {
  actionLog.reset();
  const missing = await run({ withdrawal: "missing" }, (client) =>
    client("AdminReservations.settleWithdrawal", { reservationId })
  );
  expect(missing.result).toMatchObject({
    failure: { _tag: "AdminReservationWithdrawalNotFound" },
  });
  expect(missing.calls).toEqual([
    { settle: { kind: "reservation", id: reservationId } },
  ]);
  // The gate records it once; the handler no longer records it again.
  expect(actionLog.actions()).toEqual([
    expect.objectContaining({
      operation: "administration.retryReservationWithdrawal",
      changedRecordId: reservationId,
      end: { outcome: "failed", failure: "AdminReservationWithdrawalNotFound" },
    }),
  ]);
  const unavailable = await run({ withdrawal: "unavailable" }, (client) =>
    client("AdminReservations.settleWithdrawal", { reservationId })
  );
  expect(unavailable.result).toMatchObject({
    failure: { _tag: "AdminReservationsUnavailable" },
  });
  expectFailureLogged(unavailable.lines, {
    rpc: "AdminReservations.settleWithdrawal",
    answer: "AdminReservationsUnavailable",
    causes: ["WithdrawalUnavailableError"],
  });
});

test("recovers access with the mutation for the named reservation", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.mutateAccess", {
      reservationId,
      mutation: { kind: "retry-failed" },
    })
  );
  expect(result).toMatchObject({
    failure: { _tag: "AdminReservationAccessRefused", reason: "invalid_state" },
  });
  expect(calls).toEqual([{ mutate: { kind: "retry-failed", reservationId } }]);
});

test("refuses a reservation write from a customer", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: true,
    })
  );
  expect(result).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(calls).toEqual([]);
});

type RealCaller = "administrator" | "customer" | "anonymous";

const runRealGetReservation = async (options: {
  readonly caller?: RealCaller;
  readonly hostServices?: Layer.Layer<never>;
  readonly settings?: Settings;
  readonly transport: Layer.Layer<never>;
}) => {
  const caller = options.caller ?? "administrator";
  const database = await makeRecordingWorkspaceDatabase((text) => {
    if (text.includes('"account_role_grants"')) {
      return caller === "administrator" ? [["synthetic-actor"]] : [];
    }
    if (
      text.includes('"workspace_reservations"') &&
      text.includes('"checkout_session_key"')
    ) {
      return [historyReservationRow(reservationId)];
    }
    return [];
  });
  const config = options.settings ? observingConfig(options.settings) : null;
  const log = capturedCloudLog();
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () =>
      caller === "anonymous"
        ? null
        : {
            user: {
              id: customerAccountIdSchema.make("synthetic-actor"),
              email: testEmailAddress("reservations-rpc-actor"),
              emailVerified: true,
              name: "Synthetic administrator",
              createdAt: new Date(0),
              updatedAt: new Date(0),
              deletionRequestedAt: null,
            },
          },
  });
  const host = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    StandaloneBackendHost,
    config ? config.layer : Layer.empty,
    options.hostServices ?? Layer.empty,
    options.transport
  );
  const layer = Layer.mergeAll(
    AdminReservationsRpcHandlers.pipe(Layer.provide(host)),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  const result = await Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) =>
        Effect.result(
          client("AdminReservations.getReservation", { reservationId })
        )
      ),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  );
  return {
    result,
    observedConfigKeys: config ? [...config.observedConfigKeys] : [],
    lines: log.lines,
  };
};

test("postHogHistoryConfig skips PostHog credentials on every installed preview marker while preserving ordinary reads", async () => {
  const runtime = runtimeFor(1878, "api");
  const markers = allPreviewMarkerCases(runtime);

  await withAmbientEnv(usablePostHogSettings, async () => {
    // Warm an ordinary config read first in the same process.
    const ordinaryBefore = await Effect.service(
      PostHogHistoryRuntimeConfig
    ).pipe(Effect.provide(postHogHistoryConfig), Effect.runPromise);
    expect(ordinaryBefore).toMatchObject({
      apiKey: "synthetic-posthog-key",
      environment: "production",
      host: "https://eu.posthog.test",
      projectId: "42",
      serviceName: "deskohub-workspace",
    });

    for (const marker of markers) {
      const observed = observingConfig({
        ...usablePostHogSettings,
        ...runtimeSettingsFor(runtime),
      });
      const explicitConfig = await Effect.service(
        PostHogHistoryRuntimeConfig
      ).pipe(
        Effect.provide(
          postHogHistoryConfig.pipe(
            Layer.provide(Layer.merge(marker.layer, observed.layer))
          )
        ),
        Effect.runPromise
      );
      expect(explicitConfig.apiKey, marker.name).toBeUndefined();
      expect(explicitConfig.host, marker.name).toBeUndefined();
      expect(explicitConfig.projectId, marker.name).toBeUndefined();
      expect(
        [...observed.observedConfigKeys].filter((key) =>
          key.includes("POSTHOG")
        ),
        marker.name
      ).toEqual([]);

      // Also without an explicit ConfigProvider layer (ambient process.env usable).
      const ambientConfig = await Effect.service(
        PostHogHistoryRuntimeConfig
      ).pipe(
        Effect.provide(postHogHistoryConfig.pipe(Layer.provide(marker.layer))),
        Effect.runPromise
      );
      expect(ambientConfig.apiKey, `${marker.name} (ambient)`).toBeUndefined();
      expect(ambientConfig.host, `${marker.name} (ambient)`).toBeUndefined();
      expect(
        ambientConfig.projectId,
        `${marker.name} (ambient)`
      ).toBeUndefined();
    }
  });
});

test("AdminReservations.getReservation enforces unavailable PostHog history and zero credential reads on installed previews while preserving ordinary behavior and authority", async () => {
  const runtime = runtimeFor(1878, "api");
  const transport = makeRecordingTransport();
  const ambientSettings: Settings = {
    ...dotyposEnvironment,
    ...usablePostHogSettings,
    NEXI_API_ORIGIN: "https://nexi.invalid",
    NEXI_API_KEY: "synthetic-nexi-key",
  };

  await withForbiddenGlobalFetch(async () => {
    await withAmbientEnv(ambientSettings, async () => {
      // Warm an ordinary AdminReservations.getReservation first in the same process.
      const ordinary = await runRealGetReservation({
        settings: ambientSettings,
        transport: transport.layer,
      });
      expect(Result.isSuccess(ordinary.result)).toBe(true);
      expect(
        Result.isSuccess(ordinary.result) &&
          ordinary.result.success?.timeline.map((item) => item.title)
      ).toContain("Payment started");
      expect(transport.postHogRequests).toHaveLength(1);
      expect(transport.postHogRequests[0]?.authorization).toBe(
        "Bearer synthetic-posthog-key"
      );

      const requestsAfterOrdinary = transport.requests.length;
      const apiProviders = previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        dotypos: makePreviewHarness("rpc-preview").dotypos,
        checkoutPayment: "mock",
      });
      const fullPreview = Layer.merge(
        apiProviders,
        validTaskPublicationFor(runtime, "api")
      );

      for (const [label, marker] of [
        ["PreviewExternalProviders alone", apiProviders],
        ["full installed preview", fullPreview],
      ] as const) {
        const installed = await runRealGetReservation({
          settings: {
            ...ambientSettings,
            ...runtimeSettingsFor(runtime),
          },
          hostServices: marker,
          transport: transport.layer,
        });
        expect(Result.isSuccess(installed.result), label).toBe(true);
        const detail = Result.isSuccess(installed.result)
          ? installed.result.success
          : null;
        expect(detail, label).not.toBeNull();
        expect(
          detail?.timeline.map((item) => item.title),
          label
        ).not.toContain("Payment started");
        expect(
          installed.observedConfigKeys.filter((key) => key.includes("POSTHOG")),
          label
        ).toEqual([]);
        expect(transport.requests.length, label).toBe(requestsAfterOrdinary);
      }

      // PreviewTaskPublication-only and malformed PreviewExternalProviders fail closed
      // without reading PostHog credentials or touching the transport.
      for (const marker of [
        validTaskPublicationFor(runtime, "api"),
        previewTaskPublication(undefined),
        untypedPublication({ binding: bindingFor(runtime), role: "api" }),
        forgedPublication(undefined),
        previewExternalProviders(undefined),
        forgedProviders(undefined),
      ]) {
        const failed = await runRealGetReservation({
          settings: {
            ...ambientSettings,
            ...runtimeSettingsFor(runtime),
          },
          hostServices: marker,
          transport: transport.layer,
        });
        expect(failed.result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "AdminReservationsUnavailable" },
        });
        expect(
          failed.observedConfigKeys.filter((key) => key.includes("POSTHOG"))
        ).toEqual([]);
        expect(transport.requests.length).toBe(requestsAfterOrdinary);
      }

      // Misconfigured production stage on an installed preview fails closed
      // without reading PostHog credentials or touching the transport.
      const misconfiguredStage = await runRealGetReservation({
        settings: {
          ...runtimeSettingsFor(runtime),
          ...ambientSettings,
        },
        hostServices: fullPreview,
        transport: transport.layer,
      });
      expect(misconfiguredStage.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AdminReservationsUnavailable" },
      });
      expect(
        misconfiguredStage.observedConfigKeys.filter((key) =>
          key.includes("POSTHOG")
        )
      ).toEqual([]);
      expect(transport.requests.length).toBe(requestsAfterOrdinary);

      // Ambient-only installed preview (no explicit ConfigProvider layer) also
      // never falls back to ambient PostHog credentials or contacts PostHog.
      const ambientOnlyPreview = await runRealGetReservation({
        hostServices: fullPreview,
        transport: transport.layer,
      });
      expect(ambientOnlyPreview.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AdminReservationsUnavailable" },
      });
      expect(transport.requests.length).toBe(requestsAfterOrdinary);

      // Authority is preserved on installed previews (no runtime permission expansion).
      const customer = await runRealGetReservation({
        caller: "customer",
        settings: {
          ...ambientSettings,
          ...runtimeSettingsFor(runtime),
        },
        hostServices: fullPreview,
        transport: transport.layer,
      });
      expect(customer.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CallerForbidden" },
      });
      expect(customer.observedConfigKeys).toEqual([]);
      expect(transport.requests.length).toBe(requestsAfterOrdinary);

      const anonymous = await runRealGetReservation({
        caller: "anonymous",
        settings: {
          ...ambientSettings,
          ...runtimeSettingsFor(runtime),
        },
        hostServices: fullPreview,
        transport: transport.layer,
      });
      expect(anonymous.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CallerUnauthenticated" },
      });
      expect(anonymous.observedConfigKeys).toEqual([]);
      expect(transport.requests.length).toBe(requestsAfterOrdinary);

      // Ordinary host without PostHog credentials succeeds with durable timeline and zero PostHog fetches.
      const unconfigured = await runRealGetReservation({
        settings: {
          ...dotyposEnvironment,
          NEXI_API_ORIGIN: "https://nexi.invalid",
          NEXI_API_KEY: "synthetic-nexi-key",
        },
        transport: transport.layer,
      });
      expect(Result.isSuccess(unconfigured.result)).toBe(true);
      expect(
        Result.isSuccess(unconfigured.result) &&
          unconfigured.result.success?.timeline.map((item) => item.title)
      ).not.toContain("Payment started");
      expect(transport.postHogRequests).toHaveLength(1);

      // Ordinary host with PostHog credentials still fetches after installed preview runs.
      const ordinaryAfter = await runRealGetReservation({
        settings: ambientSettings,
        transport: transport.layer,
      });
      expect(Result.isSuccess(ordinaryAfter.result)).toBe(true);
      expect(
        Result.isSuccess(ordinaryAfter.result) &&
          ordinaryAfter.result.success?.timeline.map((item) => item.title)
      ).toContain("Payment started");
      expect(transport.postHogRequests).toHaveLength(2);
    });
  });
});
