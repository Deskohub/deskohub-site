import { types } from "node:util";
import {
  disabledPreviewTaskPublication,
  type PreviewTaskPublicationInput,
  previewTaskPublication,
} from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import {
  type PreviewExternalLayers,
  previewExternalLayers,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  type WorkspaceHost,
  workspaceHost,
} from "@deskohub/workspace-backend/shared/workspace-host";
import {
  decodePreviewApplicationSettings,
  isPreviewApplicationSetting,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import {
  encodePreviewEnvironmentBinding,
  type PreviewStartupInput,
  snapshotPreviewStartup,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { verifyPreviewRuntime } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import type {
  PreviewRole,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { ConfigProvider, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  previewEnvironmentRoutes,
  previewHealthRoutes,
} from "./preview-environment-routes";
import {
  type PreviewFeatureFlagsInput,
  serializePreviewFeatureFlags,
} from "./preview-feature-flags";
import { previewTaskWorker } from "./preview-task-worker";

type PreviewTaskConsumers = Parameters<typeof previewTaskWorker>[2];

export type PreviewServiceStartupInput<
  E = never,
  R = never,
> = PreviewStartupInput &
  (
    | {
        readonly role: "api";
        readonly external?: PreviewExternalLayers;
        readonly apiRoutes: (
          path: typeof previewRpcPath
        ) => Layer.Layer<never, E, R>;
        readonly featureFlags?: PreviewFeatureFlagsInput;
      }
    | {
        readonly role: "tasks-worker";
        readonly external?: PreviewExternalLayers;
        readonly transport: PreviewCacheTaskTransport;
        readonly consumers: PreviewTaskConsumers;
        readonly featureFlags?: PreviewFeatureFlagsInput;
      }
    | { readonly role: "scheduler-worker" }
  );

/** The dependencies each role takes, and nothing else. */
const roleDependencies: Readonly<Record<PreviewRole, readonly string[]>> = {
  api: ["apiRoutes"],
  "tasks-worker": ["consumers", "transport"],
  "scheduler-worker": [],
};

const noApiRoutes = () => Layer.empty;

/** Fixed synthetic fixture device identifier projected for preview runtimes. */
const previewFixtureDeviceId = "fixture-ek1";

/**
 * The router one runtime of a PR's preview environment serves, before any
 * server is mounted. Offline: it reads `input` once, when called, and
 * nothing from the process, a request or the network. The decoded binding
 * names the only target and deployment this runtime may serve; env and the
 * database URL can only disqualify it.
 *
 * The API and tasks worker accept optional per-host Dotypos and Calendar
 * layers. Only the API may opt into mock checkout. Each provider is checked
 * against this runtime on first use.
 *
 * - `api` serves `previewEnvironmentRoutes` with `apiRoutes`, requiring valid
 *   per-PR `WORKSPACE_PREVIEW_APPLICATION_SETTINGS` and accepting an optional
 *   trusted `featureFlags` profile bound to the same canonical deployment
 *   record.
 * - `tasks-worker` serves `previewTaskWorker` with `transport` and
 *   `consumers`, pinned to the binding's deployment, requiring valid per-PR
 *   `WORKSPACE_PREVIEW_APPLICATION_SETTINGS` and accepting an optional
 *   trusted `featureFlags` profile bound to the same canonical deployment
 *   record.
 * - `scheduler-worker` serves health only and fails closed if mounted with
 *   application settings, standalone secret variables, task publication, or
 *   `featureFlags`.
 *
 * Any invalid binding, role, env, database URL, application settings,
 * standalone secret override, feature flag profile, proxy, or dependency
 * answers `GET /healthz` and `GET /health` with an empty private 503, never
 * builds `apiRoutes` and never binds a consumer.
 */
export const previewServiceStartup = <E = never, R = never>(
  input: PreviewServiceStartupInput<E, R>,
  publication?: Pick<PreviewTaskPublicationInput, "access" | "transport">
): Layer.Layer<never, E, Exclude<R, WorkspaceHost> | HttpRouter.HttpRouter> => {
  try {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      types.isProxy(input)
    )
      return previewHealthRoutes(false);
    if (!Object.hasOwn(input, "role")) return previewHealthRoutes(false);
    const { role } = input;
    if (typeof role !== "string" || !Object.hasOwn(roleDependencies, role))
      return previewHealthRoutes(false);
    const declared = roleDependencies[role];
    const external = Object.getOwnPropertyDescriptor(input, "external");
    const providers =
      role !== "scheduler-worker" &&
      external?.enumerable &&
      Object.hasOwn(external, "value")
        ? previewExternalLayers(external.value, role)
        : undefined;
    if (external && !providers) {
      return previewHealthRoutes(false);
    }
    const hasFeatureFlags =
      role !== "scheduler-worker" && Object.hasOwn(input, "featureFlags");
    if (
      Reflect.ownKeys(input).length !==
        4 + declared.length + (external ? 1 : 0) + (hasFeatureFlags ? 1 : 0) ||
      !declared.every((key) => Object.hasOwn(input, key)) ||
      (!hasFeatureFlags && "featureFlags" in input)
    )
      return previewHealthRoutes(false);
    const envDescriptor = Object.getOwnPropertyDescriptor(input, "env");
    if (
      envDescriptor &&
      Object.hasOwn(envDescriptor, "value") &&
      types.isProxy(envDescriptor.value)
    )
      return previewHealthRoutes(false);
    const featureFlagsDescriptor = hasFeatureFlags
      ? Object.getOwnPropertyDescriptor(input, "featureFlags")
      : undefined;
    if (
      hasFeatureFlags &&
      (!featureFlagsDescriptor?.enumerable ||
        !Object.hasOwn(featureFlagsDescriptor, "value"))
    )
      return previewHealthRoutes(false);
    const snapshot = snapshotPreviewStartup(input);
    if (!snapshot) return previewHealthRoutes(false);
    const { expected, env, databaseUrl } = snapshot;
    const runtime = verifyPreviewRuntime({ expected, role, env, databaseUrl });
    if (!runtime) return previewHealthRoutes(false);
    const connection = Redacted.value(databaseUrl);
    if (env.DATABASE_URL !== undefined && env.DATABASE_URL !== connection)
      return previewHealthRoutes(false);
    if (Object.keys(env).some(isPreviewApplicationSetting))
      return previewHealthRoutes(false);
    // Shadow any enclosing publisher, including when publication is disabled.
    // Re-encode the snapshot so no caller can change the supplied bytes
    // between startup and the first publish.
    const binding = encodePreviewEnvironmentBinding({
      expected,
      deployment: snapshot.deployment,
    });
    if (!binding) return previewHealthRoutes(false);
    if (role === "scheduler-worker") {
      if (
        publication !== undefined ||
        Object.hasOwn(env, previewApplicationSettingsVariable)
      ) {
        return previewHealthRoutes(false);
      }
      return previewEnvironmentRoutes(
        { expected, role, env, databaseUrl },
        noApiRoutes
      );
    }
    const featureFlagOverrides = hasFeatureFlags
      ? serializePreviewFeatureFlags(featureFlagsDescriptor?.value, binding)
      : undefined;
    if (hasFeatureFlags && featureFlagOverrides === undefined)
      return previewHealthRoutes(false);
    if (!Object.hasOwn(env, previewApplicationSettingsVariable))
      return previewHealthRoutes(false);
    const rawSettings = env[previewApplicationSettingsVariable];
    if (typeof rawSettings !== "string") return previewHealthRoutes(false);
    const applicationSettings = decodePreviewApplicationSettings(
      rawSettings,
      runtime.resources.environment_id
    );
    if (!applicationSettings) return previewHealthRoutes(false);
    const { [previewApplicationSettingsVariable]: _rawSettings, ...restEnv } =
      env;
    const runtimeEnv = Object.freeze(restEnv);
    const configured = <T, Services>(
      routes: Layer.Layer<never, T, Services>
    ) => {
      // Only the checked container identity, its own connection, its verified
      // deployment origin, the fixed synthetic fixture device identifier, its
      // decoded per-PR application settings, and any explicitly validated
      // per-installation feature flag map may reach the application. Do not
      // forward raw payloads or operator/provider env overrides, and do not
      // inherit credentials or settings from the process, another Layer or the
      // client making the request.
      const envRecord: Record<string, string> = {
        ...runtime.declared,
        DATABASE_URL: connection,
        WORKSPACE_PUBLIC_ORIGIN: snapshot.deployment.origin,
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: previewFixtureDeviceId,
        ...applicationSettings,
      };
      if (featureFlagOverrides !== undefined) {
        envRecord.POSTHOG_FEATURE_FLAG_OVERRIDES = featureFlagOverrides;
      }
      const local = ConfigProvider.layer(
        ConfigProvider.fromEnvRecord(envRecord)
      );
      const publishing =
        publication === undefined
          ? disabledPreviewTaskPublication({ binding, role })
          : previewTaskPublication(
              Object.hasOwn(publication, "access") &&
                Object.hasOwn(publication, "transport")
                ? {
                    binding,
                    role,
                    access: publication.access,
                    transport: publication.transport,
                  }
                : undefined
            );
      // An omitted provider stays disabled, including inside the nested
      // HTTP handlers. Only the verified record selects the target.
      const externalProviders = previewExternalProviders({
        ...providers,
        binding,
        role,
      });
      const context = Layer.mergeAll(local, publishing, externalProviders);
      return routes.pipe(
        Layer.provide(context),
        HttpRouter.provideRequest(context)
      );
    };
    switch (role) {
      case "api": {
        const { apiRoutes } = input;
        return typeof apiRoutes === "function"
          ? configured(
              previewEnvironmentRoutes(
                { expected, role, env: runtimeEnv, databaseUrl },
                (path) =>
                  apiRoutes(path).pipe(
                    Layer.provide(workspaceHost("installed-preview"))
                  )
              )
            )
          : previewHealthRoutes(false);
      }
      case "tasks-worker":
        return configured(
          previewTaskWorker(
            Object.freeze({ ...snapshot, env: runtimeEnv }),
            input.transport,
            input.consumers
          )
        );
    }
  } catch {
    return previewHealthRoutes(false);
  }
};
