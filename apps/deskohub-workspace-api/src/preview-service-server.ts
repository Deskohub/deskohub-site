import { createServer } from "node:http";
import type { PreviewTaskPublicationInput } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import type { previewRpcPath } from "@deskohub/workspace-cloud-run/preview-generation";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Effect, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import { workspaceHttpRouterOptions } from "./http-server";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import { previewHealthRoutes } from "./preview-environment-routes";
import {
  type PreviewServiceHostInput,
  previewServiceHost,
} from "./preview-service-host";
import type { previewTaskWorker } from "./preview-task-worker";

type PreviewTaskConsumers = Parameters<typeof previewTaskWorker>[2];

export type PreviewServiceServerPublication = Pick<
  PreviewTaskPublicationInput,
  "access" | "transport"
>;

// The server supplies the role, env and database. Let startup own the
// application-only dependencies and their deployment checks.
type PreviewApplicationOptions = Pick<
  Extract<PreviewServiceHostInput, { role: "api" }>,
  "external" | "featureFlags"
> & {
  readonly publication?: PreviewServiceServerPublication | undefined;
};

export type PreviewServiceServerDependencies<E = never, R = never> =
  | (PreviewApplicationOptions & {
      readonly apiRoutes: (
        path: typeof previewRpcPath
      ) => Layer.Layer<never, E, R | HttpRouter.HttpRouter>;
      readonly consumers?: never;
      readonly transport?: never;
    })
  | (PreviewApplicationOptions & {
      readonly consumers: PreviewTaskConsumers;
      readonly transport: PreviewCacheTaskTransport;
      readonly apiRoutes?: never;
    })
  | {
      readonly apiRoutes?: never;
      readonly consumers?: never;
      readonly transport?: never;
      readonly publication?: never;
      readonly external?: never;
      readonly featureFlags?: never;
    };

// A publisher is optional, but a broken publisher must not turn into a
// healthy container with publication silently disabled.
const publisher = (input: PreviewServiceServerPublication) => {
  const fields = ownDataFields(input);
  const access = fields && ownDataFields(fields.access);
  if (
    !fields ||
    Object.keys(fields).length !== 2 ||
    typeof fields.transport !== "function" ||
    !access ||
    Object.keys(access).length !== 2 ||
    !Effect.isEffect(access.get) ||
    typeof access.invalidate !== "function"
  )
    return undefined;
  return {
    access: access as PreviewServiceServerPublication["access"],
    transport: fields.transport,
  };
};

/**
 * Derive both the role and database from one copy of the declared revision.
 * Keep dependencies separate from env. The host checks the record and all
 * env values and the worker checks the complete set of consumer functions.
 */
export const previewServiceServerRoutes = <E = never, R = never>(
  env: Readonly<Record<string, string | undefined>>,
  dependencies: PreviewServiceServerDependencies<E, R>
): Layer.Layer<never, E, R | HttpRouter.HttpRouter> => {
  try {
    const revision = ownDataFields(env);
    const fields = ownDataFields(dependencies);
    if (
      !revision ||
      !fields ||
      typeof revision.DATABASE_URL !== "string" ||
      !revision.DATABASE_URL
    )
      return previewHealthRoutes(false);
    const runtime = {
      env: revision,
      databaseUrl: Redacted.make(revision.DATABASE_URL),
    };
    const role = revision.WORKSPACE_SERVICE_ROLE;
    if (role === "scheduler-worker")
      return Object.keys(fields).length === 0
        ? previewServiceHost({ ...runtime, role })
        : previewHealthRoutes(false);

    const {
      publication: supplied,
      external,
      featureFlags,
      ...providers
    } = fields;
    const host = {
      ...runtime,
      ...(Object.hasOwn(fields, "external") && { external }),
      ...(Object.hasOwn(fields, "featureFlags") && { featureFlags }),
    };
    const publication =
      supplied === undefined ? undefined : publisher(supplied);
    if (supplied !== undefined && !publication)
      return previewHealthRoutes(false);

    if (
      role === "api" &&
      Object.keys(providers).length === 1 &&
      typeof providers.apiRoutes === "function"
    ) {
      return previewServiceHost<E, R | HttpRouter.HttpRouter>(
        { ...host, role, apiRoutes: providers.apiRoutes },
        publication
      );
    }
    if (role === "tasks-worker" && Object.keys(providers).length === 2) {
      // Snapshot nested records before the worker reads any fields. The
      // callback transport has exactly three functions, no configurable URL.
      const transport = ownDataFields(providers.transport);
      const consumers = ownDataFields(providers.consumers);
      if (transport && Object.keys(transport).length === 3 && consumers) {
        return previewServiceHost(
          {
            ...host,
            role,
            transport: transport as PreviewCacheTaskTransport,
            consumers: consumers as PreviewTaskConsumers,
          },
          publication
        );
      }
    }
  } catch {
    // Invalid descriptors cannot select another role or an ambient provider.
  }
  return previewHealthRoutes(false);
};

/**
 * Unmounted scoped Effect HTTP serving layer for one preview revision, bound
 * exclusively to IPv4 loopback `127.0.0.1` on an ephemeral port (`0`).
 * Closing its scope shuts down the underlying Node HTTP server cleanly.
 */
export const previewServiceServer = <E = never, R = never>(
  env: Readonly<Record<string, string | undefined>>,
  dependencies: PreviewServiceServerDependencies<E, R>
) =>
  HttpRouter.serve(
    previewServiceServerRoutes(env, dependencies),
    workspaceHttpRouterOptions
  ).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(createServer, {
        host: "127.0.0.1",
        port: 0,
      })
    )
  );
