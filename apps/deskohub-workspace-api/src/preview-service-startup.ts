import {
  type PreviewStartupInput,
  snapshotPreviewStartup,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import type {
  PreviewRole,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  previewEnvironmentRoutes,
  previewHealthRoutes,
} from "./preview-environment-routes";
import { previewTaskWorker } from "./preview-task-worker";

type PreviewTaskConsumers = Parameters<typeof previewTaskWorker>[2];

export type PreviewServiceStartupInput<
  E = never,
  R = never,
> = PreviewStartupInput &
  (
    | {
        readonly role: "api";
        readonly apiRoutes: (
          path: typeof previewRpcPath
        ) => Layer.Layer<never, E, R>;
      }
    | {
        readonly role: "tasks-worker";
        readonly transport: PreviewCacheTaskTransport;
        readonly consumers: PreviewTaskConsumers;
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

/**
 * The router one runtime of a PR's preview environment serves, before any
 * server is mounted. Offline: it reads `input` once, when called, and
 * nothing from the process, a request or the network. The decoded binding
 * names the only target and deployment this runtime may serve; env and the
 * database URL can only disqualify it.
 *
 * - `api` serves `previewEnvironmentRoutes` with `apiRoutes`.
 * - `tasks-worker` serves `previewTaskWorker` with `transport` and
 *   `consumers`, pinned to the binding's deployment.
 * - `scheduler-worker` serves health only.
 *
 * Any invalid binding, role, env, database URL or dependency answers
 * `GET /healthz` and `GET /health` with an empty private 503, never builds
 * `apiRoutes` and never binds a consumer.
 */
export const previewServiceStartup = <E, R>(
  input: PreviewServiceStartupInput<E, R>
): Layer.Layer<never, E, R | HttpRouter.HttpRouter> => {
  try {
    if (!Object.hasOwn(input, "role")) return previewHealthRoutes(false);
    const { role } = input;
    if (typeof role !== "string" || !Object.hasOwn(roleDependencies, role))
      return previewHealthRoutes(false);
    const declared = roleDependencies[role];
    if (
      Reflect.ownKeys(input).length !== 4 + declared.length ||
      !declared.every((key) => Object.hasOwn(input, key))
    )
      return previewHealthRoutes(false);
    const snapshot = snapshotPreviewStartup(input);
    if (!snapshot) return previewHealthRoutes(false);
    const { expected, env, databaseUrl } = snapshot;
    switch (role) {
      case "api": {
        const { apiRoutes } = input;
        return typeof apiRoutes === "function"
          ? previewEnvironmentRoutes(
              { expected, role, env, databaseUrl },
              apiRoutes
            )
          : previewHealthRoutes(false);
      }
      case "tasks-worker":
        return previewTaskWorker(snapshot, input.transport, input.consumers);
      case "scheduler-worker":
        return previewEnvironmentRoutes(
          { expected, role, env, databaseUrl },
          noApiRoutes
        );
    }
  } catch {
    return previewHealthRoutes(false);
  }
};
