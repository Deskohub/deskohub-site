import { describe, expect, test } from "bun:test";
import { CloudinaryPublicIdSchema } from "@deskohub/cloudinary";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { APIError } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Tracer,
} from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "../../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../../shared/backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../../shared/preview-external-providers";
import { makePreviewHarness } from "../../../shared/preview-external-providers.test-utils";
import { makeRecordingCloudinary } from "../../../shared/preview-media.test-utils";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../../shared/preview-runtime.test-utils";
import { checkRefusedInvoiceHosts } from "../../accounting/installed-invoice-host.test-utils";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import {
  forbidCheckoutNetwork,
  withNexiCredentials,
} from "../../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";

import { CustomerAccountDeletionService } from "../backend/customer-account-deletion";

import { makeWorkspaceAuth } from "./auth-server";
import { makeContainerDeleteAccount } from "./container-auth";
import { LoginLifecycleRecords } from "./login-lifecycle-records.service";
import type { RunAuthEffect, RunAuthEffectOrElse } from "./run-auth-effect";

forbidCheckoutNetwork();

class OuterRequest extends Context.Service<OuterRequest, string>()(
  "test/ContainerAuthOuterRequest"
) {}

class OuterIdentity extends Context.Service<OuterIdentity, string>()(
  "test/ContainerAuthOuterIdentity"
) {}

const accountId = customerAccountIdSchema.make("container-auth-delete-account");
const accountEmail = testEmailAddress("container-auth-delete");
const sealedKey = `k1:${Buffer.alloc(32, 9).toString("base64url")}`;
const validRuntime = runtimeFor(1878, "api");
const validSettings: Settings = {
  ...runtimeSettingsFor(validRuntime),
  CHECKOUT_PAY_STATE_KEYS: sealedKey,
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
  CLOUDINARY_API_KEY: "synthetic-key",
  CLOUDINARY_API_SECRET: "synthetic-secret",
};

const syntheticDotyposSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
};

/** Mirrors ContainerAuthLive's detached Effect.runPromise runner. */
const detachedRunEffect: RunAuthEffect = (operation) => (effect) =>
  Effect.runPromise(effect.pipe(Effect.withSpan(operation)));

const detachedRunEffectOrElse: RunAuthEffectOrElse =
  (operation, { orElse }) =>
  (effect) =>
    Effect.runPromise(
      effect.pipe(
        Effect.catchCause((cause) => Effect.succeed(orElse(cause))),
        Effect.withSpan(operation)
      )
    );

const recordSpans = () => {
  const recorded: Array<{
    readonly name: string;
    readonly hasParent: boolean;
  }> = [];
  const tracer = Tracer.make({
    span(options) {
      recorded.push({
        name: options.name,
        hasParent: Option.isSome(options.parent),
      });
      return new Tracer.NativeSpan(options);
    },
  });
  return { recorded, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

const makeAuthWithDeleteAccount = (
  deleteAccount: (accountId: CustomerAccountId) => Effect.Effect<void, unknown>
) =>
  makeWorkspaceAuth({
    database: memoryAdapter({}),
    secrets: [{ version: 1, value: "synthetic-better-auth-secret-32-bytes!!" }],
    allowedHosts: ["workspace.invalid"],
    publicOrigin: "https://workspace.invalid",
    nativeAppLinkOrigin: "https://workspace.invalid",
    passkeyRelyingParty: {
      rpID: "workspace.invalid",
      origins: ["https://workspace.invalid"],
    },
    customerMcpResource: "https://workspace.invalid/api/mcp",
    httpsOnly: true,
    reviewAccountCredentials: [],
    sendMagicLink: () => Promise.resolve(),
    runEffect: detachedRunEffect,
    runEffectOrElse: detachedRunEffectOrElse,
    verifySignIn: () => Effect.void,
    passkeysEnabled: () => Effect.succeed(false),
    signInCodeEnabled: () => Effect.succeed(false),
    services: Layer.mergeAll(
      makeRecordingAdvisoryLock().layer,
      Layer.mock(AccountRoleGrants)({}),
      Layer.mock(LoginLifecycleRecords)({}),
      Layer.mock(ReviewAccounts)({})
    ),
    mirrorAnalyticsConsent: () => Effect.void,
    deleteAccount,
  });

const syntheticUser = (id: string) => ({
  id,
  email: accountEmail,
  emailVerified: true,
  name: "Synthetic Customer",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
});

describe("ContainerAuthLive deletion hook context isolation", () => {
  test.each([true, false])(
    "preserves narrow container config, preview services, logging, tracer, database, and lock across detached beforeDelete (preview=%s) without retaining request, identity, or parent span",
    async (preview) => {
      const database = await makeRecordingWorkspaceDatabase();
      const lock = makeRecordingAdvisoryLock();
      const spans = recordSpans();
      const loggedMessages: string[] = [];
      const captureLogger = Logger.make((options) => {
        loggedMessages.push(String(options.message));
      });
      const configProvider = ConfigProvider.fromUnknown({
        SYNTHETIC_HOST_TAG: preview ? "installed-preview" : "ordinary-host",
      });
      const harness = makePreviewHarness("auth-hook-context");
      const previewProvidersLayer = previewExternalProviders({
        binding: bindingFor(validRuntime),
        role: "api",
        checkoutPayment: "mock",
        dotypos: harness.dotypos,
      });
      const previewPublicationLayer = previewTaskPublication({
        binding: bindingFor(validRuntime),
        role: "api",
        access: {
          get: Effect.die("Unexpected publication"),
          invalidate: () => Effect.die("Unexpected invalidation"),
        },
        transport: Object.assign(
          () => Promise.reject(new Error("transport must stay unused")),
          { preconnect: globalThis.fetch.preconnect }
        ),
      });

      let capturedProviders:
        | Context.Service.Shape<typeof PreviewExternalProviders>
        | undefined;
      let capturedPublication:
        | Context.Service.Shape<typeof PreviewTaskPublication>
        | undefined;
      let observedInHook:
        | {
            readonly accountId: CustomerAccountId;
            readonly sameConfig: boolean;
            readonly hostTag: string;
            readonly ambientLeak: Option.Option<string>;
            readonly hasOuterRequest: boolean;
            readonly hasOuterIdentity: boolean;
            readonly sameDatabase: boolean;
            readonly sameLock: boolean;
            readonly minimumLogLevel: string;
            readonly sameProviders: boolean;
            readonly hasProviders: boolean;
            readonly samePublication: boolean;
            readonly hasPublication: boolean;
          }
        | undefined;

      const probeDeletion = Layer.effect(
        CustomerAccountDeletionService,
        Effect.gen(function* () {
          const observedDatabase = yield* WorkspaceDatabase;
          const observedLock = yield* WorkspaceDatabaseAdvisoryLock;
          return {
            requestDeletion: (id: CustomerAccountId) =>
              Effect.gen(function* () {
                const currentConfig = yield* ConfigProvider.ConfigProvider;
                const hostTag = yield* Config.String("SYNTHETIC_HOST_TAG");
                const ambientLeak = yield* Config.option(
                  Config.String("AMBIENT_ONLY_SECRET")
                );
                const activeProviders = yield* Effect.serviceOption(
                  PreviewExternalProviders
                );
                const activePublication = yield* Effect.serviceOption(
                  PreviewTaskPublication
                );
                yield* Effect.logWarning("probe-warning");
                yield* Effect.logInfo("probe-info-filtered");
                observedInHook = {
                  accountId: id,
                  sameConfig: currentConfig === configProvider,
                  hostTag,
                  ambientLeak,
                  hasOuterRequest: Option.isSome(
                    yield* Effect.serviceOption(OuterRequest)
                  ),
                  hasOuterIdentity: Option.isSome(
                    yield* Effect.serviceOption(OuterIdentity)
                  ),
                  sameDatabase: observedDatabase.db === database.db,
                  sameLock:
                    observedLock ===
                    Context.get(
                      yield* Layer.build(lock.layer).pipe(Effect.scoped),
                      WorkspaceDatabaseAdvisoryLock
                    ),
                  minimumLogLevel: yield* References.MinimumLogLevel,
                  hasProviders: Option.isSome(activeProviders),
                  sameProviders:
                    Option.getOrUndefined(activeProviders) ===
                    capturedProviders,
                  hasPublication: Option.isSome(activePublication),
                  samePublication:
                    Option.getOrUndefined(activePublication) ===
                    capturedPublication,
                };
              }).pipe(Effect.withSpan("probe.requestDeletion"), Effect.orDie),
          };
        })
      );

      const containerLayer = preview
        ? Layer.mergeAll(
            database.layer,
            lock.layer,
            spans.layer,
            Logger.layer([captureLogger]),
            previewProvidersLayer,
            previewPublicationLayer
          )
        : Layer.mergeAll(
            database.layer,
            lock.layer,
            spans.layer,
            Logger.layer([captureLogger])
          );

      const deleteAccount = await Effect.runPromise(
        Effect.gen(function* () {
          capturedProviders = Option.getOrUndefined(
            yield* Effect.serviceOption(PreviewExternalProviders)
          );
          capturedPublication = Option.getOrUndefined(
            yield* Effect.serviceOption(PreviewTaskPublication)
          );
          return yield* makeContainerDeleteAccount(probeDeletion);
        }).pipe(
          Effect.withSpan("container-boot"),
          Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
          Effect.provideService(OuterRequest, "outer-request"),
          Effect.provideService(OuterIdentity, "outer-identity"),
          Effect.provideService(References.MinimumLogLevel, "Warn"),
          Effect.provide(containerLayer)
        )
      );

      const auth = makeAuthWithDeleteAccount(deleteAccount);
      const beforeDelete = auth.options.user?.deleteUser?.beforeDelete;
      expect(beforeDelete).toBeDefined();

      // Clear boot spans so we only inspect spans created by the detached deletion call.
      spans.recorded.length = 0;

      await withAmbientEnv(
        {
          SYNTHETIC_HOST_TAG: "ambient-process-override",
          AMBIENT_ONLY_SECRET: "must-not-be-read",
        },
        async () => {
          await beforeDelete?.(syntheticUser(accountId));
        }
      );

      expect(observedInHook).toEqual({
        accountId,
        sameConfig: true,
        hostTag: preview ? "installed-preview" : "ordinary-host",
        ambientLeak: Option.none(),
        hasOuterRequest: false,
        hasOuterIdentity: false,
        sameDatabase: true,
        sameLock: true,
        minimumLogLevel: "Warn",
        hasProviders: preview,
        sameProviders: true,
        hasPublication: preview,
        samePublication: true,
      });

      // The deletion hook's root span ran on the captured container tracer with no inherited parent span.
      expect(spans.recorded).toEqual([
        { name: "account.deletion.provider-expiration", hasParent: false },
        { name: "probe.requestDeletion", hasParent: true },
      ]);
      // MinimumLogLevel Warning kept Warning and filtered Info through the captured logger.
      expect(loggedMessages).toEqual(["probe-warning"]);
    }
  );

  test("detached beforeDelete rejects every refused marked preview installation even with ambient env and logs failure via captured logger", async () => {
    await checkRefusedInvoiceHosts(
      {
        CHECKOUT_PAY_STATE_KEYS: sealedKey,
        NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
        CLOUDINARY_API_KEY: "synthetic-key",
        CLOUDINARY_API_SECRET: "synthetic-secret",
        ...syntheticDotyposSettings,
        ...withNexiCredentials({}),
      },
      async ({ label, host }) => {
        const database = await makeRecordingWorkspaceDatabase();
        const lock = makeRecordingAdvisoryLock();
        const spans = recordSpans();
        const loggedCodes: string[] = [];
        const captureLogger = Logger.make((options) => {
          const message = String(options.message);
          if (message.includes("Workspace account deletion hook failed")) {
            loggedCodes.push("account.deletion.provider-expiration");
          }
        });

        const deleteAccount = await Effect.runPromise(
          makeContainerDeleteAccount().pipe(
            Effect.provide(
              Layer.mergeAll(
                database.layer,
                lock.layer,
                spans.layer,
                Logger.layer([captureLogger]),
                host
              )
            )
          )
        );

        const auth = makeAuthWithDeleteAccount(deleteAccount);
        const beforeDelete = auth.options.user?.deleteUser?.beforeDelete;
        await expect(
          beforeDelete?.(syntheticUser(accountId))
        ).rejects.toThrow();

        expect(database.statements, label).toEqual([]);
        expect(lock.entered, label).toEqual([]);
        expect(loggedCodes, label).toEqual([
          "account.deletion.provider-expiration",
        ]);
        expect(spans.recorded, label).toContainEqual({
          name: "account.deletion.provider-expiration",
          hasParent: false,
        });
      }
    );
  });

  test("detached beforeDelete on a verified installed mock API completes zero-card deletion without reading Nexi config and translates review-account refusal", async () => {
    const harness = makePreviewHarness("auth-installed-zero-card");
    const observed = observingConfig(withNexiCredentials(validSettings));
    const { destroyed, layer: cloudinary } = makeRecordingCloudinary();
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      checkoutPayment: "mock",
      dotypos: harness.dotypos,
      cloudinary,
    });

    const database = await makeRecordingWorkspaceDatabase((sql) => {
      if (sql.includes('"customer_accounts"') && sql.includes('"review"')) {
        return [];
      }
      if (sql.includes('from "auth"."user"')) {
        return [[accountEmail, null]];
      }
      return [];
    });
    const lock = makeRecordingAdvisoryLock();

    const deleteAccount = await Effect.runPromise(
      makeContainerDeleteAccount().pipe(
        Effect.provide(
          Layer.mergeAll(database.layer, lock.layer, providers, observed.layer)
        )
      )
    );

    const auth = makeAuthWithDeleteAccount(deleteAccount);
    await withAmbientEnv(
      withNexiCredentials({
        ...validSettings,
        ...syntheticDotyposSettings,
      }),
      async () => {
        await auth.options.user?.deleteUser?.beforeDelete?.(
          syntheticUser(accountId)
        );
      }
    );

    expect(
      [...observed.observedConfigKeys].filter((key) => key.startsWith("NEXI_"))
    ).toEqual([]);
    expect(lock.entered).toEqual([["customer-account", accountId]]);
    expect(destroyed).toEqual([
      CloudinaryPublicIdSchema.make(
        `avatars/preview/${validRuntime.input.expected.commitSha}/${accountId}`
      ),
    ]);
    expect(
      database.statements.some((s) =>
        s.sql.includes('insert into "customer_accounts"')
      )
    ).toBe(true);

    // Review account refusal still translates to REVIEW_ACCOUNT_DELETION_REFUSED through Better Auth's beforeDelete.
    const reviewDatabase = await makeRecordingWorkspaceDatabase((sql) => {
      if (sql.includes('"customer_accounts"') && sql.includes('"review"')) {
        return [[accountId]];
      }
      return [];
    });
    const reviewLock = makeRecordingAdvisoryLock();
    const reviewDeleteAccount = await Effect.runPromise(
      makeContainerDeleteAccount().pipe(
        Effect.provide(
          Layer.mergeAll(
            reviewDatabase.layer,
            reviewLock.layer,
            providers,
            configured(validSettings)
          )
        )
      )
    );
    const reviewAuth = makeAuthWithDeleteAccount(reviewDeleteAccount);

    let thrown: unknown;
    try {
      await reviewAuth.options.user?.deleteUser?.beforeDelete?.(
        syntheticUser(accountId)
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(APIError);
    if (thrown instanceof APIError) {
      expect(thrown.body?.code).toBe("REVIEW_ACCOUNT_DELETION_REFUSED");
    }
    expect(reviewLock.entered).toEqual([]);
  });

  test("detached beforeDelete on a verified installed mock API fails on missing media without ambient fallback", async () => {
    const harness = makePreviewHarness("auth-missing-media");
    const database = await makeRecordingWorkspaceDatabase();
    const lock = makeRecordingAdvisoryLock();
    const settingsWithoutMedia: Settings = {
      ...runtimeSettingsFor(validRuntime),
      CHECKOUT_PAY_STATE_KEYS: sealedKey,
    };
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      checkoutPayment: "mock",
      dotypos: harness.dotypos,
    });

    const deleteAccount = await Effect.runPromise(
      makeContainerDeleteAccount().pipe(
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            lock.layer,
            providers,
            configured(settingsWithoutMedia)
          )
        )
      )
    );

    const auth = makeAuthWithDeleteAccount(deleteAccount);
    await withAmbientEnv(
      withNexiCredentials({
        ...validSettings,
        ...syntheticDotyposSettings,
      }),
      async () => {
        await expect(
          auth.options.user?.deleteUser?.beforeDelete?.(
            syntheticUser(accountId)
          )
        ).rejects.toThrow();
      }
    );
    expect(database.statements).toEqual([]);
    expect(lock.entered).toEqual([]);
  });

  test("coexisting installed preview and reused ordinary containers keep their own detached deletion contexts without ambient fallback", async () => {
    const previewRuntime = runtimeFor(1878, "api");
    const previewHarness = makePreviewHarness("coexisting-preview");
    const previewDatabase = await makeRecordingWorkspaceDatabase((sql) => {
      if (sql.includes('"customer_accounts"') && sql.includes('"review"')) {
        return [];
      }
      if (sql.includes('from "auth"."user"')) {
        return [[accountEmail, null]];
      }
      return [];
    });
    const previewLock = makeRecordingAdvisoryLock();
    const { layer: previewCloudinary } = makeRecordingCloudinary();

    const ordinaryDatabase = await makeRecordingWorkspaceDatabase();
    const ordinaryLock = makeRecordingAdvisoryLock();
    const ordinaryObserved = observingConfig({
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PREVIEW_COMMIT_SHA: "b".repeat(40),
      CHECKOUT_PAY_STATE_KEYS: sealedKey,
      NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
      CLOUDINARY_API_KEY: "synthetic-key",
      CLOUDINARY_API_SECRET: "synthetic-secret",
      ...syntheticDotyposSettings,
      // Deliberately omit NEXI_* from the ordinary container's captured config.
    });

    const previewDeleteAccount = await Effect.runPromise(
      makeContainerDeleteAccount().pipe(
        Effect.provide(
          Layer.mergeAll(
            previewDatabase.layer,
            previewLock.layer,
            previewExternalProviders({
              binding: bindingFor(previewRuntime),
              role: "api",
              checkoutPayment: "mock",
              dotypos: previewHarness.dotypos,
              cloudinary: previewCloudinary,
            }),
            configured({
              ...runtimeSettingsFor(previewRuntime),
              CHECKOUT_PAY_STATE_KEYS: sealedKey,
            })
          )
        )
      )
    );

    const ordinaryDeleteAccount = await Effect.runPromise(
      makeContainerDeleteAccount().pipe(
        Effect.provide(
          Layer.mergeAll(
            ordinaryDatabase.layer,
            ordinaryLock.layer,
            ordinaryObserved.layer
          )
        )
      )
    );

    const previewAuth = makeAuthWithDeleteAccount(previewDeleteAccount);
    const ordinaryAuth = makeAuthWithDeleteAccount(ordinaryDeleteAccount);

    // Ambient process env supplies real Nexi credentials, which must not leak into either container.
    await withAmbientEnv(
      withNexiCredentials({
        ...validSettings,
        ...syntheticDotyposSettings,
      }),
      async () => {
        await previewAuth.options.user?.deleteUser?.beforeDelete?.(
          syntheticUser(accountId)
        );
        await expect(
          ordinaryAuth.options.user?.deleteUser?.beforeDelete?.(
            syntheticUser(accountId)
          )
        ).rejects.toThrow();
      }
    );

    // Preview container completed zero-card deletion on its own database and preview Dotypos.
    expect(previewLock.entered).toEqual([["customer-account", accountId]]);
    expect(previewHarness.builds.dotypos).toBe(1);
    expect(
      previewDatabase.statements.some((s) =>
        s.sql.includes('insert into "customer_accounts"')
      )
    ).toBe(true);

    // Ordinary container stayed on its captured config (missing Nexi) and never read ambient Nexi or touched its DB.
    expect(ordinaryObserved.observedConfigKeys.has("NEXI_API_ORIGIN")).toBe(
      true
    );
    expect(ordinaryDatabase.statements).toEqual([]);
    expect(ordinaryLock.entered).toEqual([]);
  });
});
