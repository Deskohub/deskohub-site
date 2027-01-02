import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as m from "@deskohub/i18n/paraglide/messages";
import { resendSimulatorAddress, testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { savedConsentCookie } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import { authGatewayScreeningHeader } from "@deskohub/workspace-rpc";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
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
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../../shared/preview-runtime.test-utils";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { isSignInCodeReleased } from "./auth-release-headers";
import { type MagicLinkSendFunction, makeWorkspaceAuth } from "./auth-server";
import { makeContainerSignIn } from "./container-auth";
import {
  detachedRunEffect,
  detachedRunEffectOrElse,
  OuterIdentity,
  OuterRequest,
  recordSpans,
} from "./container-auth.test-utils";
import { containerSendMagicLink } from "./container-magic-link";
import { forwardBetterAuth } from "./forward-better-auth";
import { LoginLifecycleRecords } from "./login-lifecycle-records.service";
import {
  magicLinkDevelopmentLogCode,
  magicLinkPreviewE2ELogCode,
} from "./magic-link-policy";
import { capturePreviewAuthDelivery } from "./preview-auth-delivery";
import type { RunAuthEffect } from "./run-auth-effect";

const makeContainerSendMagicLink = (
  stage: Parameters<typeof makeContainerSignIn>[0]
) =>
  makeContainerSignIn(stage).pipe(Effect.map((signIn) => signIn.sendMagicLink));

const validRuntime = runtimeFor(1878, "api");
const workerRuntime = runtimeFor(1878, "tasks-worker");
const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
const siblingRuntime = runtimeFor(1879, "api");
const redeployedRuntime = runtimeFor(1878, "api");
redeployedRuntime.input.expected.deploymentId = "dpl_Redeployed1878";
redeployedRuntime.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID =
  "dpl_Redeployed1878";

const publicOrigin = "https://workspace.invalid";
const nonTestRecipient = resendSimulatorAddress("delivered", "ada");
const syntheticE2ERecipient = testEmailAddress("delivered+run1878-signin");
const verifyUrl = `${publicOrigin}/api/auth/magic-link/verify?token=synthetic-bearer-token&callbackURL=%2Faccount`;

interface CapturedLogEntry {
  readonly message: string;
  readonly level: string;
  readonly serializedAnnotations: string;
  readonly context: Context.Context<never>;
}

const decodeSignInResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      signInCode: Schema.optional(Schema.Boolean),
    })
  )
);

const recordLogs = () => {
  const entries: CapturedLogEntry[] = [];
  const logger = Logger.make((options) => {
    const message = JSON.stringify(options.message) ?? "";
    const logAnnotations = options.fiber.getRef(
      References.CurrentLogAnnotations
    );
    entries.push({
      message,
      level: options.logLevel,
      serializedAnnotations: JSON.stringify(logAnnotations) ?? "",
      context: options.fiber.context,
    });
  });
  return {
    entries,
    layer: Logger.layer([logger]),
    serialized: () =>
      entries
        .map(
          (entry) =>
            `${entry.level} ${entry.message} ${entry.serializedAnnotations}`
        )
        .join("\n"),
  };
};

const makeAuthWithSendMagicLink = (sendMagicLink: MagicLinkSendFunction) =>
  makeWorkspaceAuth({
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      rateLimit: [],
      passkey: [],
      oauthClient: [],
      oauthResource: [],
      oauthClientResource: [],
      oauthRefreshToken: [],
      oauthAccessToken: [],
      oauthConsent: [],
      oauthClientAssertion: [],
    }),
    secrets: [{ version: 1, value: "synthetic-better-auth-secret-32-bytes!!" }],
    allowedHosts: ["workspace.invalid"],
    publicOrigin,
    nativeAppLinkOrigin: publicOrigin,
    passkeyRelyingParty: {
      rpID: "workspace.invalid",
      origins: [publicOrigin],
    },
    customerMcpResource: `${publicOrigin}/api/mcp`,
    httpsOnly: true,
    reviewAccountCredentials: [],
    sendMagicLink,
    runEffect: detachedRunEffect,
    runEffectOrElse: detachedRunEffectOrElse,
    verifySignIn: (headers) =>
      headers?.get(authGatewayScreeningHeader) === "pass"
        ? Effect.void
        : Effect.fail("screening refused" as const),
    passkeysEnabled: () => Effect.succeed(false),
    signInCodeEnabled: (headers) =>
      Effect.succeed(isSignInCodeReleased(headers)),
    services: Layer.mergeAll(
      makeRecordingAdvisoryLock().layer,
      Layer.mock(AccountRoleGrants)({}),
      Layer.mock(LoginLifecycleRecords)({}),
      Layer.mock(ReviewAccounts)({})
    ),
    mirrorAnalyticsConsent: () => Effect.void,
    deleteAccount: () => Effect.void,
  });

describe("installed preview container sign-in email isolation", () => {
  const requests: {
    readonly authorization: string | null;
    readonly body: string;
  }[] = [];
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  const consoleLines: string[] = [];
  let consoleLogSpy: ReturnType<typeof spyOn<typeof console, "log">>;

  beforeEach(() => {
    requests.length = 0;
    consoleLines.length = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...args: Parameters<typeof fetch>) => {
          const req = new Request(...args);
          requests.push({
            authorization: req.headers.get("authorization"),
            body: await req.text(),
          });
          return Response.json({ id: "synthetic-email" });
        },
        { preconnect: globalThis.fetch.preconnect }
      )
    );
    consoleLogSpy = spyOn(console, "log").mockImplementation(
      (...args: unknown[]) => {
        consoleLines.push(args.map((arg) => String(arg)).join(" "));
      }
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  test("verified installed preview API without EMAIL_API_KEY reads its own config, never falls back to ambient EMAIL_API_KEY, and preserves authorized synthetic preview delivery", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    database.setRows([[[true, "cs-CZ"]]]);
    const harness = makePreviewHarness("verified-preview-no-key");
    const observed = observingConfig(runtimeSettingsFor(validRuntime));
    const logs = recordLogs();
    const spans = recordSpans();
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      dotypos: harness.dotypos,
    });

    const sendMagicLink = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.withSpan("container-boot"),
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            providers,
            observed.layer,
            logs.layer,
            spans.layer
          )
        )
      )
    );
    spans.recorded.length = 0;

    await withAmbientEnv(
      { EMAIL_API_KEY: "synthetic-ambient-resend-key" },
      async () => {
        const nonTestResult = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            sendMagicLink({
              email: nonTestRecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
            })
          )
        );
        expect(nonTestResult.email === undefined).toBe(true);

        const syntheticResult = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            sendMagicLink({
              email: syntheticE2ERecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
              code: "482913",
            })
          )
        );
        expect(syntheticResult.email).toBeDefined();
        expect(syntheticResult.email?.recipient === syntheticE2ERecipient).toBe(
          true
        );
        expect(syntheticResult.email?.text.includes(verifyUrl)).toBe(true);
        expect(
          syntheticResult.email?.text.includes(
            m.accountMagicLinkEmailBody({}, { locale: "cs-CZ" })
          )
        ).toBe(true);
        const codes =
          syntheticResult.email?.text.match(/^[ \t]*\d{6}[ \t]*$/gm);
        expect(codes?.length).toBe(1);
        expect(codes?.[0] === "482913").toBe(true);
      }
    );

    expect(observed.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(requests.length).toBe(0);
    expect(harness.builds.dotypos).toBe(0);
    expect(consoleLines.length).toBe(0);

    const serializedLogs = logs.serialized();
    expect(
      serializedLogs.includes("account.magic-link.delivery-accepted")
    ).toBe(true);
    expect(serializedLogs.includes(nonTestRecipient)).toBe(false);
    expect(serializedLogs.includes(syntheticE2ERecipient)).toBe(false);
    expect(serializedLogs.includes("synthetic-bearer-token")).toBe(false);
    expect(serializedLogs.includes("482913")).toBe(false);
    expect(serializedLogs.includes("synthetic-ambient-resend-key")).toBe(false);

    expect(
      spans.recorded.filter(
        (span) => span.name === "account.magic-link.deliver"
      )
    ).toContainEqual({
      name: "account.magic-link.deliver",
      hasParent: false,
    });
  });

  test("verified installed preview API with its own synthetic EMAIL_API_KEY uses only its own key for non-test recipients and keeps synthetic E2E recipients on Console", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    const harness = makePreviewHarness("verified-preview-with-key");
    const observed = observingConfig({
      ...runtimeSettingsFor(validRuntime),
      EMAIL_API_KEY: "synthetic-preview-own-key",
    });
    const logs = recordLogs();
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      dotypos: harness.dotypos,
    });

    const sendMagicLink = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provide(
          Layer.mergeAll(database.layer, providers, observed.layer, logs.layer)
        )
      )
    );

    await withAmbientEnv(
      { EMAIL_API_KEY: "synthetic-ambient-wrong-key" },
      async () => {
        const nonTest = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            sendMagicLink({
              email: nonTestRecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
            })
          )
        );
        expect(nonTest.email === undefined).toBe(true);

        const synthetic = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            sendMagicLink({
              email: syntheticE2ERecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
            })
          )
        );
        expect(synthetic.email?.recipient === syntheticE2ERecipient).toBe(true);
        expect(synthetic.email?.text.includes(verifyUrl)).toBe(true);
      }
    );

    expect(observed.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(requests.length).toBe(1);
    expect(
      requests[0]?.authorization === "Bearer synthetic-preview-own-key"
    ).toBe(true);
    expect(harness.builds.dotypos).toBe(0);
    expect(logs.serialized().includes("synthetic-preview-own-key")).toBe(false);
    expect(logs.serialized().includes("synthetic-ambient-wrong-key")).toBe(
      false
    );
  });

  test.each([true, false])(
    "captures only narrow container host context (preview=%s) without retaining outer request, identity, or parent span",
    async (preview) => {
      const database = await makeRecordingWorkspaceDatabase();
      const spans = recordSpans();
      const logs = recordLogs();
      const harness = makePreviewHarness(`narrow-host-${preview}`);
      const configProvider = ConfigProvider.fromEnvRecord(
        preview ? runtimeSettingsFor(validRuntime) : {}
      );
      const previewProvidersLayer = previewExternalProviders({
        binding: bindingFor(validRuntime),
        role: "api",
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

      const containerLayer = preview
        ? Layer.mergeAll(
            database.layer,
            spans.layer,
            logs.layer,
            previewProvidersLayer,
            previewPublicationLayer
          )
        : Layer.mergeAll(database.layer, spans.layer, logs.layer);

      const sendMagicLink = await Effect.runPromise(
        Effect.gen(function* () {
          capturedProviders = Option.getOrUndefined(
            yield* Effect.serviceOption(PreviewExternalProviders)
          );
          capturedPublication = Option.getOrUndefined(
            yield* Effect.serviceOption(PreviewTaskPublication)
          );
          return yield* makeContainerSendMagicLink(
            preview ? "preview" : "production"
          );
        }).pipe(
          Effect.withSpan("container-boot"),
          Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
          Effect.provideService(OuterRequest, "outer-request"),
          Effect.provideService(OuterIdentity, "outer-identity"),
          Effect.provideService(References.MinimumLogLevel, "Info"),
          Effect.provide(containerLayer)
        )
      );

      spans.recorded.length = 0;

      await withAmbientEnv(
        { EMAIL_API_KEY: "synthetic-ambient-resend-key" },
        async () => {
          await sendMagicLink({
            email: nonTestRecipient,
            url: verifyUrl,
            token: "synthetic-bearer-token",
          });
        }
      );

      expect(requests.length).toBe(0);
      const accepted = logs.entries.find((entry) =>
        entry.message.includes("Magic-link email accepted for delivery.")
      );
      expect(accepted).toBeDefined();
      if (!accepted) throw new Error("expected accepted delivery log");

      expect(
        Option.isNone(Context.getOption(accepted.context, OuterRequest))
      ).toBe(true);
      expect(
        Option.isNone(Context.getOption(accepted.context, OuterIdentity))
      ).toBe(true);
      expect(
        Context.get(accepted.context, ConfigProvider.ConfigProvider) ===
          configProvider
      ).toBe(true);
      expect(Context.get(accepted.context, References.MinimumLogLevel)).toBe(
        "Info"
      );
      expect(
        Option.getOrUndefined(
          Context.getOption(accepted.context, PreviewExternalProviders)
        ) === capturedProviders
      ).toBe(true);
      expect(
        Option.getOrUndefined(
          Context.getOption(accepted.context, PreviewTaskPublication)
        ) === capturedPublication
      ).toBe(true);

      // Root span runs on captured tracer with no inherited container-boot parent.
      expect(spans.recorded[0]).toEqual({
        name: "account.magic-link.deliver",
        hasParent: false,
      });
      expect(
        spans.recorded.some(
          (span) =>
            span.name ===
              "CustomerLocalePreference.lookupMagicLinkDeliveryLocale" &&
            span.hasParent
        )
      ).toBe(true);
      expect(
        spans.recorded.some(
          (span) => span.name === "email.send" && span.hasParent
        )
      ).toBe(true);
    }
  );

  test("preserves captured MinimumLogLevel filtering on detached sign-in delivery", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    const logs = recordLogs();
    const harness = makePreviewHarness("min-log-level");

    const sendMagicLink = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provideService(References.MinimumLogLevel, "Warn"),
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            logs.layer,
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: harness.dotypos,
            }),
            configured(runtimeSettingsFor(validRuntime))
          )
        )
      )
    );

    await sendMagicLink({
      email: nonTestRecipient,
      url: verifyUrl,
      token: "synthetic-bearer-token",
    });

    // Accepted delivery logs at Info and must be filtered under MinimumLogLevel Warn.
    expect(logs.entries.length).toBe(0);
  });

  test("refuses both sign-in callbacks on every partial or invalid marked preview host without querying DB, reading EMAIL_API_KEY, calling Resend, or emitting authorized lines", async () => {
    const explicitValidWithKey: Settings = {
      ...runtimeSettingsFor(validRuntime),
      EMAIL_API_KEY: "synthetic-explicit-resend-key",
    };

    const workerHarness = makePreviewHarness("sign-in-worker");
    const schedulerHarness = makePreviewHarness("sign-in-scheduler");
    const unconfiguredHarness = makePreviewHarness("sign-in-unconfigured");
    const shadowedHarness = makePreviewHarness("sign-in-shadowed");
    const mismatchedHarness = makePreviewHarness("sign-in-mismatched");
    const wrongStageHarness = makePreviewHarness("sign-in-wrong-stage");

    const forgedUndefinedProviders: Layer.Layer<PreviewExternalProviders> =
      Reflect.apply(Layer.succeed, undefined, [
        PreviewExternalProviders,
        undefined,
      ]);
    const forgedObjectProviders: Layer.Layer<PreviewExternalProviders> =
      Reflect.apply(Layer.succeed, undefined, [PreviewExternalProviders, {}]);
    const forgedUndefinedPublication: Layer.Layer<PreviewTaskPublication> =
      Reflect.apply(Layer.succeed, undefined, [
        PreviewTaskPublication,
        undefined,
      ]);
    const forgedObjectPublication: Layer.Layer<PreviewTaskPublication> =
      Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, {}]);
    const validPublicationOnly = previewTaskPublication({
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

    const cases: readonly {
      readonly label: string;
      readonly stage?: "preview" | "production" | "development";
      readonly host: Layer.Layer<never>;
      readonly observedKeys?: ReadonlySet<string>;
    }[] = [
      {
        label: "previewExternalProviders(undefined) alone with ambient env",
        host: previewExternalProviders(undefined),
      },
      {
        label: "previewTaskPublication(undefined) alone with ambient env",
        host: previewTaskPublication(undefined),
      },
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "previewTaskPublication(undefined) with explicit settings",
            host: Layer.merge(previewTaskPublication(undefined), obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label:
              "valid previewTaskPublication alone without PreviewExternalProviders",
            host: Layer.merge(validPublicationOnly, obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "forged undefined PreviewExternalProviders",
            host: Layer.merge(forgedUndefinedProviders, obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "forged object PreviewExternalProviders",
            host: Layer.merge(forgedObjectProviders, obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "forged undefined PreviewTaskPublication",
            host: Layer.merge(forgedUndefinedPublication, obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "forged object PreviewTaskPublication",
            host: Layer.merge(forgedObjectPublication, obs.layer),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig({
          ...runtimeSettingsFor(workerRuntime),
          EMAIL_API_KEY: "synthetic-worker-key",
        });
        return [
          {
            label: "tasks-worker with valid dotypos",
            host: Layer.merge(
              previewExternalProviders({
                binding: bindingFor(workerRuntime),
                role: "tasks-worker",
                dotypos: workerHarness.dotypos,
              }),
              obs.layer
            ),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig({
          ...runtimeSettingsFor(schedulerRuntime),
          EMAIL_API_KEY: "synthetic-scheduler-key",
        });
        return [
          {
            label: "scheduler-worker runtime presented as api",
            host: Layer.merge(
              previewExternalProviders({
                binding: bindingFor(schedulerRuntime),
                role: "api",
                dotypos: schedulerHarness.dotypos,
              }),
              obs.layer
            ),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label: "partial api binding omitting dotypos",
            host: Layer.merge(
              previewExternalProviders({
                binding: bindingFor(validRuntime),
                role: "api",
              }),
              obs.layer
            ),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      {
        label:
          "valid PreviewExternalProviders with absent ConfigProvider despite matching ambient env",
        host: previewExternalProviders({
          binding: bindingFor(validRuntime),
          role: "api",
          dotypos: unconfiguredHarness.dotypos,
        }),
      },
      ...(() => {
        const obs = observingConfig(explicitValidWithKey);
        return [
          {
            label:
              "inner previewExternalProviders(undefined) shadowing outer valid api",
            host: Layer.mergeAll(
              previewExternalProviders({
                binding: bindingFor(validRuntime),
                role: "api",
                dotypos: shadowedHarness.dotypos,
              }),
              previewExternalProviders(undefined),
              obs.layer
            ),
            observedKeys: obs.observedConfigKeys,
          },
        ];
      })(),
      ...(
        [
          ["sibling PR settings", runtimeSettingsFor(siblingRuntime)],
          ["redeployed deployment id", runtimeSettingsFor(redeployedRuntime)],
          [
            "wrong database url",
            {
              ...runtimeSettingsFor(validRuntime),
              DATABASE_URL: runtimeSettingsFor(siblingRuntime).DATABASE_URL,
            },
          ],
          [
            "production deployment stage in preview binding",
            {
              ...runtimeSettingsFor(validRuntime),
              WORKSPACE_DEPLOYMENT_STAGE: "production",
            },
          ],
        ] as const
      ).map(([reason, mismatchedSettings]) => {
        const obs = observingConfig({
          ...mismatchedSettings,
          EMAIL_API_KEY: "synthetic-mismatched-key",
        });
        return {
          label: `mismatched runtime (${reason})`,
          host: Layer.merge(
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: mismatchedHarness.dotypos,
            }),
            obs.layer
          ),
          observedKeys: obs.observedConfigKeys,
        };
      }),
      ...(["production", "development"] as const).map((wrongStage) => {
        const obs = observingConfig(explicitValidWithKey);
        return {
          label: `verified preview API with mismatched stage=${wrongStage}`,
          stage: wrongStage,
          host: Layer.merge(
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: wrongStageHarness.dotypos,
            }),
            obs.layer
          ),
          observedKeys: obs.observedConfigKeys,
        };
      }),
    ];

    await withAmbientEnv(
      {
        ...runtimeSettingsFor(validRuntime),
        EMAIL_API_KEY: "synthetic-ambient-resend-key",
      },
      async () => {
        for (const entry of cases) {
          requests.length = 0;
          consoleLines.length = 0;
          const database = await makeRecordingWorkspaceDatabase();
          const logs = recordLogs();
          const spans = recordSpans();

          const { sendMagicLink, mirrorAnalyticsConsent } =
            await Effect.runPromise(
              makeContainerSignIn(entry.stage ?? "preview").pipe(
                Effect.provide(
                  Layer.mergeAll(
                    database.layer,
                    logs.layer,
                    spans.layer,
                    entry.host
                  )
                )
              )
            );
          spans.recorded.length = 0;

          const mirrored = await Effect.runPromise(
            Effect.exit(
              mirrorAnalyticsConsent({
                accountId: customerAccountIdSchema.make(
                  "preview-sign-in-refused"
                ),
                cookieHeader: savedConsentCookie({
                  categories: ["necessary", "analytics"],
                  lastConsentTimestamp: "2026-11-02T09:30:00.000Z",
                  languageCode: "en-US",
                }),
                locale: "cs-CZ",
              })
            )
          );
          expect(mirrored._tag, entry.label).toBe("Failure");
          expect(database.statements.length, entry.label).toBe(0);

          for (const recipient of [nonTestRecipient, syntheticE2ERecipient]) {
            const delivered = await capturePreviewAuthDelivery(() =>
              Promise.resolve(
                sendMagicLink({
                  email: recipient,
                  url: verifyUrl,
                  token: "synthetic-bearer-token",
                  code: "482913",
                })
              )
            );
            expect(delivered.email === undefined, entry.label).toBe(true);
          }

          expect(database.statements.length, entry.label).toBe(0);
          expect(requests.length, entry.label).toBe(0);
          expect(consoleLines.length, entry.label).toBe(0);
          if (entry.observedKeys) {
            expect(entry.observedKeys.has("EMAIL_API_KEY"), entry.label).toBe(
              false
            );
          }

          const failureWarnings = logs.entries.filter(
            (log) =>
              log.level === "Warn" &&
              log.message.includes("Magic-link email delivery failed.") &&
              log.message.includes("account.magic-link.delivery-failed")
          );
          expect(failureWarnings.length, entry.label).toBe(2);
          const serialized = logs.serialized();
          expect(serialized.includes(nonTestRecipient), entry.label).toBe(
            false
          );
          expect(serialized.includes(syntheticE2ERecipient), entry.label).toBe(
            false
          );
          expect(
            serialized.includes("synthetic-bearer-token"),
            entry.label
          ).toBe(false);
          expect(serialized.includes("482913"), entry.label).toBe(false);
          expect(
            serialized.includes("synthetic-ambient-resend-key"),
            entry.label
          ).toBe(false);
          expect(spans.recorded, entry.label).toContainEqual({
            name: "account.magic-link.deliver",
            hasParent: false,
          });
        }
      }
    );

    expect(workerHarness.builds.dotypos).toBe(0);
    expect(schedulerHarness.builds.dotypos).toBe(0);
    expect(unconfiguredHarness.builds.dotypos).toBe(0);
    expect(shadowedHarness.builds.dotypos).toBe(0);
    expect(mismatchedHarness.builds.dotypos).toBe(0);
    expect(wrongStageHarness.builds.dotypos).toBe(0);
  });

  test("preserves Better Auth POST /api/auth/sign-in/magic-link release gates, saved locale, forwardBetterAuth preview capture, locale read-failure skip, and log redaction", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    database.setRows([[[true, "cs-CZ"]], []]);
    const harness = makePreviewHarness("better-auth-flow");
    const observed = observingConfig(runtimeSettingsFor(validRuntime));
    const logs = recordLogs();
    const spans = recordSpans();

    const sendMagicLink = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            logs.layer,
            spans.layer,
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: harness.dotypos,
            }),
            observed.layer
          )
        )
      )
    );
    const auth = makeAuthWithSendMagicLink(sendMagicLink);
    spans.recorded.length = 0;

    const sendViaGateway = (
      email: string,
      locale: string,
      signInCodeOpen: boolean
    ) =>
      Effect.runPromise(
        forwardBetterAuth(
          {
            surface: "better-auth",
            method: "POST",
            pathAndQuery: "/api/auth/sign-in/magic-link",
            headers: [
              ["content-type", "application/json"],
              ["origin", publicOrigin],
              [authGatewayScreeningHeader, "pass"],
            ],
            body: new TextEncoder().encode(
              JSON.stringify({ email, metadata: { locale } })
            ),
          },
          {
            publicOrigin,
            clientAddress: Option.some("192.0.2.55"),
            userAgent: Option.some("Synthetic browser"),
            releaseHeaders: () =>
              Effect.succeed(
                signInCodeOpen
                  ? [["x-deskohub-sign-in-code-release", "open"] as const]
                  : []
              ),
            handler: auth.handler,
          }
        )
      );

    await withAmbientEnv(
      { EMAIL_API_KEY: "synthetic-ambient-resend-key" },
      async () => {
        // 1. Release gate open + saved cs-CZ locale overrides request en-US locale.
        const withCode = await sendViaGateway(
          syntheticE2ERecipient,
          "en-US",
          true
        );
        expect(withCode.status).toBe(200);
        const withCodeBody = decodeSignInResponse(
          new TextDecoder().decode(withCode.body)
        );
        expect(withCodeBody.signInCode).toBe(true);
        expect(
          withCode.previewSignInEmail?.recipient === syntheticE2ERecipient
        ).toBe(true);
        expect(
          withCode.previewSignInEmail?.text.includes(
            m.accountMagicLinkEmailBody({}, { locale: "cs-CZ" })
          )
        ).toBe(true);
        const codeMatches =
          withCode.previewSignInEmail?.text.match(/^[ \t]*\d{6}[ \t]*$/gm);
        expect(codeMatches?.length).toBe(1);
        const issuedCode = codeMatches?.[0]?.trim() ?? "";

        // 2. Release gate closed + pre-account uses request de-DE locale, no code.
        const otherSynthetic = testEmailAddress("delivered+run1878-nocode");
        const withoutCode = await sendViaGateway(
          otherSynthetic,
          "de-DE",
          false
        );
        expect(withoutCode.status).toBe(200);
        const withoutCodeBody = decodeSignInResponse(
          new TextDecoder().decode(withoutCode.body)
        );
        expect(withoutCodeBody.signInCode).toBe(false);
        expect(
          withoutCode.previewSignInEmail?.recipient === otherSynthetic
        ).toBe(true);
        expect(
          withoutCode.previewSignInEmail?.text.includes(
            m.accountMagicLinkEmailBody({}, { locale: "de-DE" })
          )
        ).toBe(true);
        expect(
          withoutCode.previewSignInEmail?.text.match(
            /^[ \t]*\d{6}[ \t]*$/gm
          ) === null
        ).toBe(true);

        // 3. Database locale read failure skips delivery and logs fixed warning code.
        database.failNextQueriesWith(
          new Error("synthetic locale query failure"),
          1
        );
        const readFailSynthetic = testEmailAddress(
          "delivered+run1878-readfail"
        );
        const readFailed = await sendViaGateway(
          readFailSynthetic,
          "en-US",
          false
        );
        expect(readFailed.status).toBe(200);
        expect(readFailed.previewSignInEmail === undefined).toBe(true);

        const serializedLogs = logs.serialized();
        expect(serializedLogs.includes(syntheticE2ERecipient)).toBe(false);
        expect(serializedLogs.includes(otherSynthetic)).toBe(false);
        expect(serializedLogs.includes(readFailSynthetic)).toBe(false);
        expect(serializedLogs.includes(issuedCode)).toBe(false);
        expect(serializedLogs.includes("/api/auth/magic-link/verify")).toBe(
          false
        );
        expect(serializedLogs.includes("synthetic-ambient-resend-key")).toBe(
          false
        );
        expect(
          logs.entries.some(
            (entry) =>
              entry.level === "Warn" &&
              entry.message.includes("unreadable language preference")
          )
        ).toBe(true);
      }
    );

    expect(observed.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(requests.length).toBe(0);
    expect(harness.builds.dotypos).toBe(0);
    expect(spans.recorded).toContainEqual({
      name: "account.magic-link.deliver",
      hasParent: false,
    });
  });

  test("coexisting installed preview API and ordinary production and development containers keep isolated databases, stages, and email configs", async () => {
    const previewDatabase = await makeRecordingWorkspaceDatabase();
    previewDatabase.setRows([[[true, "cs-CZ"]]]);
    const previewHarness = makePreviewHarness("coexisting-preview-email");
    const previewObserved = observingConfig(runtimeSettingsFor(validRuntime));

    const prodDatabase = await makeRecordingWorkspaceDatabase();
    prodDatabase.setRows([[[true, "de-DE"]]]);
    const prodObserved = observingConfig({
      EMAIL_API_KEY: "synthetic-ordinary-prod-key",
    });

    const devDatabase = await makeRecordingWorkspaceDatabase();
    const devObserved = observingConfig({});

    const previewSend = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provide(
          Layer.mergeAll(
            previewDatabase.layer,
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: previewHarness.dotypos,
            }),
            previewObserved.layer
          )
        )
      )
    );

    const prodSend = await Effect.runPromise(
      makeContainerSendMagicLink("production").pipe(
        Effect.provide(Layer.mergeAll(prodDatabase.layer, prodObserved.layer))
      )
    );

    const devSend = await Effect.runPromise(
      makeContainerSendMagicLink("development").pipe(
        Effect.provide(Layer.mergeAll(devDatabase.layer, devObserved.layer))
      )
    );

    await withAmbientEnv(
      { EMAIL_API_KEY: "synthetic-ambient-override-key" },
      async () => {
        const previewCaptured = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            previewSend({
              email: syntheticE2ERecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
            })
          )
        );
        expect(previewCaptured.email?.recipient === syntheticE2ERecipient).toBe(
          true
        );
        expect(
          previewCaptured.email?.text.includes(
            m.accountMagicLinkEmailBody({}, { locale: "cs-CZ" })
          )
        ).toBe(true);

        await prodSend({
          email: nonTestRecipient,
          url: verifyUrl,
          token: "synthetic-bearer-token",
        });

        await devSend({
          email: nonTestRecipient,
          url: verifyUrl,
          token: "synthetic-bearer-token",
          code: "482913",
        });
      }
    );

    // Only the ordinary production container sent through Resend, using its own captured key.
    expect(requests.length).toBe(1);
    expect(
      requests[0]?.authorization === "Bearer synthetic-ordinary-prod-key"
    ).toBe(true);
    expect(requests[0]?.body.includes('lang=\\"de-DE\\"')).toBe(true);

    // Ordinary development container stayed on Console (ignored ambient key) and emitted the authorized dev line.
    const devLines = consoleLines.filter((line) =>
      line.includes(magicLinkDevelopmentLogCode)
    );
    expect(devLines.length).toBe(1);
    expect(
      consoleLines.some((line) => line.includes(magicLinkPreviewE2ELogCode))
    ).toBe(false);

    expect(previewObserved.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(prodObserved.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(devObserved.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(previewHarness.builds.dotypos).toBe(0);
  });

  test("two coexisting installed preview APIs keep isolated configs, databases, and delivery paths under concurrent sends", async () => {
    const dbA = await makeRecordingWorkspaceDatabase();
    dbA.setRows([[[true, "cs-CZ"]]]);
    const harnessA = makePreviewHarness("concurrent-preview-a");
    const observedA = observingConfig(runtimeSettingsFor(validRuntime));

    const dbB = await makeRecordingWorkspaceDatabase();
    dbB.setRows([[[true, "sk-SK"]]]);
    const harnessB = makePreviewHarness("concurrent-preview-b");
    const observedB = observingConfig({
      ...runtimeSettingsFor(siblingRuntime),
      EMAIL_API_KEY: "synthetic-pr-1879-key",
    });

    const sendA = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provide(
          Layer.mergeAll(
            dbA.layer,
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: harnessA.dotypos,
            }),
            observedA.layer
          )
        )
      )
    );
    const sendB = await Effect.runPromise(
      makeContainerSendMagicLink("preview").pipe(
        Effect.provide(
          Layer.mergeAll(
            dbB.layer,
            previewExternalProviders({
              binding: bindingFor(siblingRuntime),
              role: "api",
              dotypos: harnessB.dotypos,
            }),
            observedB.layer
          )
        )
      )
    );

    await withAmbientEnv(
      { EMAIL_API_KEY: "synthetic-ambient-override-key" },
      async () => {
        const [capturedA, capturedB] = await Promise.all([
          capturePreviewAuthDelivery(() =>
            Promise.resolve(
              sendA({
                email: syntheticE2ERecipient,
                url: verifyUrl,
                token: "synthetic-bearer-token",
              })
            )
          ),
          capturePreviewAuthDelivery(() =>
            Promise.resolve(
              sendB({
                email: nonTestRecipient,
                url: verifyUrl,
                token: "synthetic-bearer-token",
              })
            )
          ),
        ]);
        expect(capturedA.email?.recipient === syntheticE2ERecipient).toBe(true);
        expect(
          capturedA.email?.text.includes(
            m.accountMagicLinkEmailBody({}, { locale: "cs-CZ" })
          )
        ).toBe(true);
        expect(capturedB.email === undefined).toBe(true);
      }
    );

    expect(requests.length).toBe(1);
    expect(requests[0]?.authorization === "Bearer synthetic-pr-1879-key").toBe(
      true
    );
    expect(requests[0]?.body.includes('lang=\\"sk-SK\\"')).toBe(true);
    expect(observedA.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(observedB.observedConfigKeys.has("EMAIL_API_KEY")).toBe(true);
    expect(harnessA.builds.dotypos).toBe(0);
    expect(harnessB.builds.dotypos).toBe(0);
  });

  test("direct containerSendMagicLink without captured host also refuses marked partial/invalid preview hosts", async () => {
    const database = await makeRecordingWorkspaceDatabase();
    const logs = recordLogs();
    const directRunner: RunAuthEffect = (operation) => (effect) =>
      Effect.runPromise(
        effect.pipe(
          Effect.withSpan(operation),
          Effect.provide(
            Layer.mergeAll(logs.layer, previewExternalProviders(undefined))
          )
        )
      );

    await withAmbientEnv(
      {
        ...runtimeSettingsFor(validRuntime),
        EMAIL_API_KEY: "synthetic-ambient-resend-key",
      },
      async () => {
        const delivered = await capturePreviewAuthDelivery(() =>
          Promise.resolve(
            containerSendMagicLink(
              Layer.succeed(
                WorkspaceDatabase,
                WorkspaceDatabase.make(database.db)
              ),
              directRunner,
              "preview"
            )({
              email: nonTestRecipient,
              url: verifyUrl,
              token: "synthetic-bearer-token",
            })
          )
        );
        expect(delivered.email === undefined).toBe(true);
      }
    );

    expect(database.statements.length).toBe(0);
    expect(requests.length).toBe(0);
    expect(consoleLines.length).toBe(0);
    expect(
      logs.entries.some(
        (entry) =>
          entry.level === "Warn" &&
          entry.message.includes("account.magic-link.delivery-failed")
      )
    ).toBe(true);
  });
});
