import { describe, expect, test } from "bun:test";
import { CloudinaryConfigError } from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type AnonymousCaller,
  AvatarRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../shared/backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import { installedPreviewStatement } from "../../shared/preview-host-markers.test-utils";
import { makeRecordingCloudinary } from "../../shared/preview-media.test-utils";
import {
  bindingFor,
  configured,
  observingConfig,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import {
  capturedCloudLog,
  expectNothingPersonal,
} from "../../shared/testing/cloud-log-fixtures";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "./auth/rpc-session";
import { AvatarRpcHandlers } from "./avatar-rpc-handlers";

forbidCheckoutNetwork();

const accountId = "account-avatar-preview";
const customerId = DotyposCustomerIdSchema.make("60411");
const accountEmail = testEmailAddress("avatar-preview");
const sessionCookie = "__Secure-better-auth.session_token=ada";
const createdAt = new Date("2026-01-01T00:00:00Z");
const stagingToken = "0b6c3f7e-2a59-4c1e-9d6b-1f0a4e3c2b10";

const ordinaryCloudinarySettings: Settings = {
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-ordinary-cloud",
  CLOUDINARY_API_KEY: "synthetic-ordinary-api-key",
  CLOUDINARY_API_SECRET: "synthetic-ordinary-api-secret",
};

const ordinaryDotyposSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
};

const avatarReleaseOverrides = (open: boolean): Settings => ({
  POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify(
    open ? { account_avatars: true } : {}
  ),
});

const makeSyntheticAvatarCloudinary = (label: string) => {
  const store = makeRecordingCloudinary("avatars", label);
  const { service } = store;
  let builds = 0;
  let releases = 0;
  const layer = Layer.effect(
    CloudinaryService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds += 1;
        return service;
      }),
      () =>
        Effect.sync(() => {
          releases += 1;
        })
    )
  );

  return {
    ...store,
    layer,
    get builds() {
      return builds;
    },
    get releases() {
      return releases;
    },
  };
};

const avatarClient = RpcTest.makeClient(AvatarRpcs);
type AvatarClient = Effect.Success<typeof avatarClient>;

const allAvatarCalls: readonly (readonly [
  string,
  (client: AvatarClient) => Effect.Effect<unknown, unknown>,
])[] = [
  ["Avatar.prepareUpload", (client) => client["Avatar.prepareUpload"]({})],
  [
    "Avatar.commitUpload",
    (client) => client["Avatar.commitUpload"]({ token: stagingToken }),
  ],
  ["Avatar.remove", (client) => client["Avatar.remove"]({})],
];

const runAvatarRpc = async <A, E>(options: {
  readonly host: Layer.Layer<never>;
  readonly featureFlags?: ReturnType<typeof onlyReleased>;
  readonly signedIn?: boolean;
  readonly linked?: boolean;
  readonly review?: boolean;
  readonly deletionRequested?: boolean;
  readonly analyticsConsent?: AnonymousCaller["analyticsConsent"];
  readonly call: (client: AvatarClient) => Effect.Effect<A, E>;
}) => {
  const linked = options.linked !== false;
  const review = options.review === true;
  const deletionRequestedAt = options.deletionRequested ? createdAt : null;

  const database = await makeRecordingWorkspaceDatabase((sql) => {
    const selected = sql.slice(0, sql.indexOf(" from "));
    const from = sql.slice(sql.indexOf(" from "));
    if (from.startsWith(' from "customer_accounts"')) {
      if (from.includes('"review"')) return review ? [[accountId]] : [];
      return selected.includes('"dotypos_customer_id"') && linked
        ? [[customerId]]
        : [];
    }
    if (from.startsWith(' from "auth"."user"')) {
      return [[accountEmail, deletionRequestedAt]];
    }
    return [];
  });
  const lock = makeRecordingAdvisoryLock();
  const log = capturedCloudLog();
  let sessionReads = 0;

  const sessionAuthority = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => {
      sessionReads += 1;
      return {
        user: {
          id: accountId,
          email: accountEmail,
          emailVerified: true,
          name: "Synthetic Customer",
          createdAt,
          updatedAt: createdAt,
          deletionRequestedAt,
        },
      };
    },
  });

  const callerServices = Layer.mergeAll(
    database.layer,
    lock.layer,
    sessionAuthority,
    ReviewAccounts.Default.pipe(Layer.provide(database.layer)),
    options.featureFlags ?? StandaloneFeatureFlagSourcesLayer
  );

  const result = await Effect.runPromise(
    avatarClient.pipe(
      Effect.flatMap(options.call),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AvatarRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            ...(options.signedIn !== false && { cookie: sessionCookie }),
            ...(options.analyticsConsent !== undefined && {
              analyticsConsent: options.analyticsConsent,
            }),
          })
        ).pipe(
          Layer.provide(callerServices),
          Layer.provideMerge(
            Layer.mergeAll(
              workspaceHost("installed-preview"),
              options.host,
              log.layer
            )
          )
        )
      )
    )
  );

  return {
    result,
    database,
    lock,
    log,
    sessionReads,
  };
};

const previewRuntimeWithCommit = (
  prNumber: number,
  commitHex: string
): Runtime => {
  const url = `postgresql://synthetic:synthetic@ep-synthetic-proof-${prNumber}.eu-central-1.aws.neon.tech/neondb?sslmode=require`;
  const databaseEndpoint = previewDatabaseEndpoint(url);
  if (!databaseEndpoint) throw new Error("Missing test endpoint");
  const expected = {
    prNumber,
    headRef: `test/pr-${prNumber}`,
    commitSha: commitHex.repeat(40),
    deploymentId: `dpl_Synthetic${prNumber}`,
    neonBranchId: `br-synthetic-${prNumber}`,
    databaseEndpoint,
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing test identity");
  const { desired, workerOrigin } = identity;
  const service = desired.resources.services.api;
  const env = {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    WORKSPACE_SERVICE_ROLE: "api" as const,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_TASKS_AUDIENCE: "https://ignored.example.test",
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: "ignored",
  };
  return {
    input: { role: "api", expected, env, databaseUrl: Redacted.make(url) },
    resources: desired.resources,
    generation: identity.generation,
    workerOrigin,
  };
};

describe("installed preview avatar RPCs", () => {
  test("executes prepareUpload, commitUpload and remove through the verified preview API media layer under WORKSPACE_PREVIEW_COMMIT_SHA without ambient fallback", async () => {
    const runtime = previewRuntimeWithCommit(1878, "b");
    const commitSha = runtime.input.expected.commitSha;
    const expectedNamespace = `avatars/preview/${commitSha}`;
    const expectedStagingFolder = `${expectedNamespace}-staging/${accountId}`;
    const harness = makePreviewHarness("valid-avatar-api");
    const media = makeSyntheticAvatarCloudinary("preview-1878");
    const observed = observingConfig({
      ...runtimeSettingsFor(runtime),
      ...avatarReleaseOverrides(true),
    });

    const host = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        dotypos: harness.dotypos,
        cloudinary: media.layer,
      }),
      installedPreviewStatement(bindingFor(runtime)),
      observed.layer
    );

    const poisonedAmbient: Settings = {
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      WORKSPACE_REVISION_SHA: "f".repeat(40),
      WORKSPACE_PREVIEW_COMMIT_SHA: "e".repeat(40),
      ...ordinaryCloudinarySettings,
      ...ordinaryDotyposSettings,
    };

    await withAmbientEnv(poisonedAmbient, async () => {
      const prepared = await runAvatarRpc({
        host,
        call: (client) => client["Avatar.prepareUpload"]({}),
      });
      expect(prepared.result._tag).toBe("Success");
      if (prepared.result._tag !== "Success") throw new Error("unreachable");
      const ticket = prepared.result.success;
      expect(ticket.url).toBe(
        "https://cloudinary.invalid/preview-1878/image/upload"
      );
      expect(ticket.fields).toMatchObject({
        folder: expectedStagingFolder,
        public_id: ticket.token,
        transformation: "c_limit,w_512,h_512",
        format: "webp",
        allowed_formats: "webp",
      });
      expect(prepared.sessionReads).toBeGreaterThan(1);
      expect(prepared.lock.entered).toHaveLength(2);
      expect(
        prepared.log.lines.filter((line) => line.includes('"severity":"ERROR"'))
      ).toEqual([]);

      media.stage(`${expectedStagingFolder}/${ticket.token}`, 11);

      const committed = await runAvatarRpc({
        host,
        call: (client) =>
          client["Avatar.commitUpload"]({ token: ticket.token }),
      });
      expect(committed.result).toMatchObject({
        _tag: "Success",
        success: {
          result: {
            status: "uploaded",
            avatar: { version: 12 },
          },
          invalidated: [],
        },
      });
      expect(committed.lock.entered).toHaveLength(2);

      const removed = await runAvatarRpc({
        host,
        call: (client) => client["Avatar.remove"]({}),
      });
      expect(removed.result).toEqual(
        Result.succeed({
          result: { status: "removed" },
          invalidated: [],
        })
      );
      expect(removed.lock.entered).toHaveLength(2);

      expect(media.operations).toEqual([
        `sign:preview-1878:${expectedStagingFolder}/${ticket.token}`,
        `get:preview-1878:${expectedStagingFolder}/${ticket.token}`,
        `rename:preview-1878:${expectedStagingFolder}/${ticket.token}->${expectedNamespace}/${accountId}`,
        `destroy:preview-1878:${expectedNamespace}/${accountId}`,
        `delete-prefix:preview-1878:${expectedStagingFolder}/`,
      ]);
      expect(media.builds).toBe(3);
      expect(media.releases).toBe(3);
      expect(observed.observedConfigKeys.has("CLOUDINARY_API_KEY")).toBe(false);
      expect(observed.observedConfigKeys.has("CLOUDINARY_API_SECRET")).toBe(
        false
      );
      expect(
        observed.observedConfigKeys.has("NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME")
      ).toBe(false);
    });
  });

  test("keeps two installed preview APIs isolated by media layer and commit namespace for the same account", async () => {
    const runtimeA = previewRuntimeWithCommit(1881, "1");
    const runtimeB = previewRuntimeWithCommit(1882, "2");
    const harnessA = makePreviewHarness("preview-a");
    const harnessB = makePreviewHarness("preview-b");
    const mediaA = makeSyntheticAvatarCloudinary("media-a");
    const mediaB = makeSyntheticAvatarCloudinary("media-b");

    const hostA = Layer.mergeAll(
      installedPreviewStatement(bindingFor(runtimeA)),
      previewExternalProviders({
        binding: bindingFor(runtimeA),
        role: "api",
        dotypos: harnessA.dotypos,
        cloudinary: mediaA.layer,
      }),
      configured({
        ...runtimeSettingsFor(runtimeA),
        ...avatarReleaseOverrides(true),
      })
    );
    const hostB = Layer.mergeAll(
      installedPreviewStatement(bindingFor(runtimeB)),
      previewExternalProviders({
        binding: bindingFor(runtimeB),
        role: "api",
        dotypos: harnessB.dotypos,
        cloudinary: mediaB.layer,
      }),
      configured({
        ...runtimeSettingsFor(runtimeB),
        ...avatarReleaseOverrides(true),
      })
    );

    const [preparedA, preparedB] = await Promise.all([
      runAvatarRpc({
        host: hostA,
        call: (client) => client["Avatar.prepareUpload"]({}),
      }),
      runAvatarRpc({
        host: hostB,
        call: (client) => client["Avatar.prepareUpload"]({}),
      }),
    ]);

    expect(preparedA.result).toMatchObject({
      _tag: "Success",
      success: {
        url: "https://cloudinary.invalid/media-a/image/upload",
        fields: {
          folder: `avatars/preview/${"1".repeat(40)}-staging/${accountId}`,
        },
      },
    });
    expect(preparedB.result).toMatchObject({
      _tag: "Success",
      success: {
        url: "https://cloudinary.invalid/media-b/image/upload",
        fields: {
          folder: `avatars/preview/${"2".repeat(40)}-staging/${accountId}`,
        },
      },
    });
    expect(mediaA.operations).toHaveLength(1);
    expect(mediaB.operations).toHaveLength(1);
  });

  test("preserves release gate, consent, review, deletion-pending, unlinked and signed-out refusals on a verified preview API", async () => {
    const runtime = previewRuntimeWithCommit(1883, "3");
    const harness = makePreviewHarness("preview-guards");
    const media = makeSyntheticAvatarCloudinary("guards");
    const dotypos = Layer.succeed(DotyposService, {
      ...harness.inMemory.service,
      findCustomer: () =>
        Effect.succeed({ _tag: "NotFound", matches: [] } as const),
    });
    const makeHost = (released: boolean) =>
      Layer.mergeAll(
        installedPreviewStatement(bindingFor(runtime)),
        previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
          dotypos,
          cloudinary: media.layer,
        }),
        configured({
          ...runtimeSettingsFor(runtime),
          ...avatarReleaseOverrides(released),
        })
      );

    // Withheld release refuses all three RPCs before touching media or locks,
    // even when ambient env enables the feature flag.
    await withAmbientEnv(avatarReleaseOverrides(true), async () => {
      for (const [method, call] of allAvatarCalls) {
        const withheld = await runAvatarRpc({
          host: makeHost(false),
          call,
        });
        expect(withheld.result, `withheld ${method}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "AvatarUnavailable", reason: "withheld" },
        });
        expect(withheld.lock.entered, `withheld lock ${method}`).toEqual([]);
        expect(
          withheld.log.lines.filter((line) =>
            line.includes('"severity":"ERROR"')
          ),
          `withheld log ${method}`
        ).toEqual([]);
      }
    });

    // Signed-out caller is refused at RequireCustomer before touching DB or media.
    const signedOut = await runAvatarRpc({
      host: makeHost(true),
      signedIn: false,
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(signedOut.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerUnauthenticated" },
    });
    expect(signedOut.database.statements).toEqual([]);

    // Review account is refused without media mutations.
    const review = await runAvatarRpc({
      host: makeHost(true),
      review: true,
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(review.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerForbidden" },
    });

    // Deletion-pending account is refused without media mutations.
    const deleting = await runAvatarRpc({
      host: makeHost(true),
      deletionRequested: true,
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(deleting.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerDeletionPending" },
    });

    // Unlinked account is refused as link-required without media mutations.
    const unlinked = await runAvatarRpc({
      host: makeHost(true),
      linked: false,
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(unlinked.result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "AccountAccessRefused",
        reason: "link-required",
        linkReason: "not-found",
      },
    });

    expect(media.operations).toEqual([]);

    // Consenting caller evaluates release gates with the preview DB and succeeds.
    const consenting = await runAvatarRpc({
      host: makeHost(true),
      analyticsConsent: { visitorId: "synthetic-visitor" },
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(consenting.result._tag).toBe("Success");
    expect(media.operations).toHaveLength(1);
  });

  test("fails closed across all avatar RPCs on broken, forged, worker, shadowed, unconfigured and incomplete preview hosts without building providers or reading ambient config", async () => {
    const validRuntime = previewRuntimeWithCommit(1884, "4");
    const workerRuntime = runtimeFor(1884, "tasks-worker");
    const schedulerRuntime = runtimeFor(1884, "scheduler-worker");
    const siblingRuntime = previewRuntimeWithCommit(1885, "5");
    const redeployedRuntime = previewRuntimeWithCommit(1884, "4");
    redeployedRuntime.input.expected.deploymentId = "dpl_Redeployed1884";
    redeployedRuntime.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID =
      "dpl_Redeployed1884";

    const validSettings: Settings = {
      ...runtimeSettingsFor(validRuntime),
      ...avatarReleaseOverrides(true),
      ...ordinaryCloudinarySettings,
      ...ordinaryDotyposSettings,
    };

    const workerHarness = makePreviewHarness("avatar-worker");
    const schedulerHarness = makePreviewHarness("avatar-scheduler");
    const unconfiguredHarness = makePreviewHarness("avatar-unconfigured");
    const shadowedHarness = makePreviewHarness("avatar-shadowed");
    const noCloudinaryHarness = makePreviewHarness("avatar-no-cloudinary");
    const incompleteCloudinaryHarness = makePreviewHarness(
      "avatar-incomplete-cloudinary"
    );
    const mismatchedHarness = makePreviewHarness("avatar-mismatched");

    const unconfiguredMedia = makeSyntheticAvatarCloudinary("unconfigured");
    const shadowedMedia = makeSyntheticAvatarCloudinary("shadowed");
    const noDotyposMedia = makeSyntheticAvatarCloudinary("no-dotypos");
    const mismatchedMedia = makeSyntheticAvatarCloudinary("mismatched");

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

    let getterReads = 0;
    const baseMedia = makeSyntheticAvatarCloudinary("incomplete-base").service;
    const missingDestroy = { ...baseMedia, destroyAsset: undefined };
    const getterMedia = Object.defineProperty({ ...baseMedia }, "uploadImage", {
      get() {
        getterReads += 1;
        return baseMedia.uploadImage;
      },
    });
    const proxiedMedia = new Proxy(baseMedia, {
      getOwnPropertyDescriptor: () => {
        getterReads += 1;
        throw new Error("Unexpected proxy descriptor read");
      },
    });

    const cases: readonly {
      readonly label: string;
      readonly verifiedApi?: boolean;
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
      {
        label: "previewTaskPublication(undefined) with explicit valid settings",
        host: Layer.merge(
          previewTaskPublication(undefined),
          configured(validSettings)
        ),
      },
      {
        label: "valid previewTaskPublication alone without providers",
        host: Layer.merge(validPublicationOnly, configured(validSettings)),
      },
      {
        label: "forged undefined PreviewExternalProviders",
        host: Layer.merge(forgedUndefinedProviders, configured(validSettings)),
      },
      {
        label: "forged object PreviewExternalProviders",
        host: Layer.merge(forgedObjectProviders, configured(validSettings)),
      },
      {
        label: "forged undefined PreviewTaskPublication",
        host: Layer.merge(
          forgedUndefinedPublication,
          configured(validSettings)
        ),
      },
      {
        label: "forged object PreviewTaskPublication",
        host: Layer.merge(forgedObjectPublication, configured(validSettings)),
      },
      {
        label: "tasks-worker with valid dotypos",
        host: Layer.merge(
          previewExternalProviders({
            binding: bindingFor(workerRuntime),
            role: "tasks-worker",
            dotypos: workerHarness.dotypos,
          }),
          configured({
            ...runtimeSettingsFor(workerRuntime),
            ...avatarReleaseOverrides(true),
            ...ordinaryCloudinarySettings,
          })
        ),
      },
      {
        label: "scheduler runtime presented to an API provider",
        host: Layer.merge(
          previewExternalProviders({
            binding: bindingFor(schedulerRuntime),
            role: "api",
            dotypos: schedulerHarness.dotypos,
          }),
          configured({
            ...runtimeSettingsFor(schedulerRuntime),
            ...avatarReleaseOverrides(true),
            ...ordinaryCloudinarySettings,
          })
        ),
      },
      {
        label:
          "valid api providers with absent ConfigProvider despite ambient env",
        host: previewExternalProviders({
          binding: bindingFor(validRuntime),
          role: "api",
          dotypos: unconfiguredHarness.dotypos,
          cloudinary: unconfiguredMedia.layer,
        }),
      },
      {
        label:
          "inner previewExternalProviders(undefined) shadowing outer valid api",
        host: Layer.mergeAll(
          previewExternalProviders({
            binding: bindingFor(validRuntime),
            role: "api",
            dotypos: shadowedHarness.dotypos,
            cloudinary: shadowedMedia.layer,
          }),
          previewExternalProviders(undefined),
          configured(validSettings)
        ),
      },
      {
        label: "valid api with cloudinary omitting dotypos",
        host: Layer.merge(
          previewExternalProviders({
            binding: bindingFor(validRuntime),
            role: "api",
            cloudinary: noDotyposMedia.layer,
          }),
          configured(validSettings)
        ),
      },
      ...(() => {
        const observed = observingConfig(validSettings);
        return [
          {
            label: "valid api with dotypos omitting cloudinary",
            verifiedApi: true,
            host: Layer.merge(
              previewExternalProviders({
                binding: bindingFor(validRuntime),
                role: "api",
                dotypos: noCloudinaryHarness.dotypos,
              }),
              observed.layer
            ),
            observedKeys: observed.observedConfigKeys,
          },
        ];
      })(),
      ...(
        [
          ["missing destroyAsset", missingDestroy],
          ["getter on uploadImage", getterMedia],
          ["proxied media service", proxiedMedia],
        ] as const
      ).map(([kind, brokenService]) => {
        const observed = observingConfig(validSettings);
        return {
          label: `valid api with incomplete cloudinary (${kind})`,
          verifiedApi: true,
          host: Layer.merge(
            previewExternalProviders({
              binding: bindingFor(validRuntime),
              role: "api",
              dotypos: incompleteCloudinaryHarness.dotypos,
              cloudinary: Reflect.apply(Layer.succeed, undefined, [
                CloudinaryService,
                brokenService,
              ]),
            }),
            observed.layer
          ),
          observedKeys: observed.observedConfigKeys,
        };
      }),
      ...(() => {
        const observed = observingConfig(validSettings);
        return [
          {
            label: "valid api with failing cloudinary layer",
            verifiedApi: true,
            host: Layer.merge(
              previewExternalProviders({
                binding: bindingFor(validRuntime),
                role: "api",
                dotypos: incompleteCloudinaryHarness.dotypos,
                cloudinary: Layer.effect(
                  CloudinaryService,
                  Effect.fail(
                    new CloudinaryConfigError({
                      message: "synthetic cloudinary build failure",
                    })
                  )
                ),
              }),
              observed.layer
            ),
            observedKeys: observed.observedConfigKeys,
          },
        ];
      })(),
      ...(
        [
          ["sibling PR settings", runtimeSettingsFor(siblingRuntime)],
          ["redeployed deployment id", runtimeSettingsFor(redeployedRuntime)],
          [
            "mismatched database endpoint",
            {
              ...runtimeSettingsFor(validRuntime),
              DATABASE_URL: runtimeSettingsFor(siblingRuntime).DATABASE_URL,
            },
          ],
          [
            "production deployment stage",
            {
              ...runtimeSettingsFor(validRuntime),
              WORKSPACE_DEPLOYMENT_STAGE: "production",
            },
          ],
        ] as const
      ).map(([kind, mismatchSettings]) => ({
        label: `valid api providers with ${kind}`,
        host: Layer.merge(
          previewExternalProviders({
            binding: bindingFor(validRuntime),
            role: "api",
            dotypos: mismatchedHarness.dotypos,
            cloudinary: mismatchedMedia.layer,
          }),
          configured({
            ...mismatchSettings,
            ...avatarReleaseOverrides(true),
            ...ordinaryCloudinarySettings,
          })
        ),
      })),
    ];

    await withAmbientEnv(validSettings, async () => {
      for (const entry of cases) {
        for (const [method, call] of allAvatarCalls) {
          const run = await runAvatarRpc({
            // Each case replaces a part of an otherwise complete installation.
            host: Layer.merge(
              installedPreviewStatement(bindingFor(validRuntime)),
              entry.host
            ),
            call,
          });
          expect(run.result, `${method}: ${entry.label}`).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "AccountAccessRefused",
              reason: "unavailable",
            },
          });
          // Only a verified API can authenticate the caller. A broken media
          // provider on that API must still refuse before checking account links.
          expect(
            run.sessionReads,
            `${method} session reads: ${entry.label}`
          ).toBe(entry.verifiedApi ? 1 : 0);
          expect(
            entry.verifiedApi
              ? run.database.statements.filter(
                  ({ sql }) => !sql.includes('"review"')
                )
              : run.database.statements,
            `${method} handler DB queries: ${entry.label}`
          ).toEqual([]);
          expect(run.lock.entered, `${method} locks: ${entry.label}`).toEqual(
            []
          );
          const errorLogs = run.log.lines.filter((line) =>
            line.includes('"severity":"ERROR"')
          );
          expect(
            errorLogs,
            `${method} error logs: ${entry.label}`
          ).toHaveLength(1);
          expectNothingPersonal(run.log.lines);
          if (entry.observedKeys) {
            expect(
              entry.observedKeys.has("CLOUDINARY_API_KEY"),
              `${method} no ambient cloudinary key: ${entry.label}`
            ).toBe(false);
            expect(
              entry.observedKeys.has("CLOUDINARY_API_SECRET"),
              `${method} no ambient cloudinary secret: ${entry.label}`
            ).toBe(false);
            expect(
              entry.observedKeys.has("NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME"),
              `${method} no ambient cloud name: ${entry.label}`
            ).toBe(false);
          }
        }
      }
    });

    expect(workerHarness.builds.dotypos).toBe(0);
    expect(schedulerHarness.builds.dotypos).toBe(0);
    expect(unconfiguredHarness.builds.dotypos).toBe(0);
    expect(shadowedHarness.builds.dotypos).toBe(0);
    expect(noCloudinaryHarness.builds.dotypos).toBe(0);
    expect(incompleteCloudinaryHarness.builds.dotypos).toBe(0);
    expect(mismatchedHarness.builds.dotypos).toBe(0);
    expect(unconfiguredMedia.builds).toBe(0);
    expect(shadowedMedia.builds).toBe(0);
    expect(noDotyposMedia.builds).toBe(0);
    expect(mismatchedMedia.builds).toBe(0);
    expect(getterReads).toBe(0);
  });
});

describe("ordinary configured avatar RPC hosts", () => {
  test.each([
    [
      "production stage",
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      `avatars/production-staging/${accountId}`,
    ],
    [
      "preview stage with WORKSPACE_PREVIEW_COMMIT_SHA",
      {
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_PREVIEW_COMMIT_SHA: "deadbeef",
      },
      `avatars/preview/deadbeef-staging/${accountId}`,
    ],
    [
      "preview stage with WORKSPACE_REVISION_SHA",
      {
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_REVISION_SHA: "cafebabe",
      },
      `avatars/preview/cafebabe-staging/${accountId}`,
    ],
  ] as const)(
    "preserves ordinary configured signing on %s",
    async (_label, stageSettings, expectedFolder) => {
      const host = Layer.merge(
        workspaceHost("ordinary"),
        configured({
          ...ordinaryCloudinarySettings,
          ...ordinaryDotyposSettings,
          ...stageSettings,
          ...avatarReleaseOverrides(true),
        })
      );

      const run = await runAvatarRpc({
        host,
        featureFlags: onlyReleased("account_avatars"),
        call: (client) => client["Avatar.prepareUpload"]({}),
      });
      expect(run.result).toMatchObject({
        _tag: "Success",
        success: {
          url: "https://api.cloudinary.com/v1_1/synthetic-ordinary-cloud/image/upload",
          fields: {
            folder: expectedFolder,
            api_key: "synthetic-ordinary-api-key",
          },
        },
      });
      expect(run.lock.entered).toHaveLength(2);
    }
  );

  test("fails closed with namespace unavailable on ordinary preview host without commit SHA", async () => {
    const host = Layer.merge(
      workspaceHost("ordinary"),
      configured({
        ...ordinaryCloudinarySettings,
        ...ordinaryDotyposSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        K_REVISION: "workspace-api-00001-abc",
        ...avatarReleaseOverrides(true),
      })
    );

    const run = await runAvatarRpc({
      host,
      featureFlags: onlyReleased("account_avatars"),
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(run.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AvatarUnavailable", reason: "namespace" },
    });
    // Account resolution enters the lock once; the guarded media mutation never runs.
    expect(run.lock.entered).toHaveLength(1);
  });

  test("preserves withheld release refusal on an ordinary configured host", async () => {
    const host = Layer.merge(
      workspaceHost("ordinary"),
      configured({
        ...ordinaryCloudinarySettings,
        ...ordinaryDotyposSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      })
    );

    const run = await runAvatarRpc({
      host,
      featureFlags: onlyReleased(),
      call: (client) => client["Avatar.prepareUpload"]({}),
    });
    expect(run.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AvatarUnavailable", reason: "withheld" },
    });
    expect(run.lock.entered).toEqual([]);
  });
});
