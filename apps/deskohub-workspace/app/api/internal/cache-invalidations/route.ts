import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Option, Schema } from "effect";
import { revalidatePath, revalidateTag } from "next/cache";
import { env } from "@/env";
import { workspaceDeploymentHosts } from "@/shared/backend/config/workspace-url.config";
import { requireGoogleInvoker } from "@/shared/backend/service-route";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);

export const POST = defineWorkspaceRoute(
  {
    operation: "cache.invalidations",
    caller: "service",
    cancellation: "continue-after-disconnect",
  },
  Effect.fn("cache.invalidateFrontend")(function* (request: Request) {
    const emails = new Set(
      env.WORKSPACE_CACHE_INVALIDATORS?.split(",")
        .map((email) => email.trim())
        .filter(Boolean)
    );
    const hosts = workspaceDeploymentHosts();
    const host =
      env.VERCEL_ENV === "production"
        ? hosts.productionUrl
        : (hosts.branchUrl ?? hosts.deploymentUrl);
    const origin =
      host === undefined
        ? undefined
        : URL.parse(host.includes("://") ? host : `https://${host}`)?.origin;
    yield* requireGoogleInvoker(
      request,
      origin !== undefined && emails.size > 0
        ? { emails, audience: origin }
        : undefined
    );

    const invalidBody = () =>
      new WorkspaceRouteFailure({
        statusCode: 400,
        publicMessage: "Invalid cache invalidation request",
      });
    const body = yield* Effect.tryPromise({
      try: (): Promise<unknown> => request.json(),
      catch: invalidBody,
    });
    const decoded = decodeRequest(body);
    if (Option.isNone(decoded)) {
      return yield* invalidBody();
    }

    for (const tag of decoded.value.tags ?? []) {
      revalidateTag(tag, { expire: 0 });
    }
    for (const path of decoded.value.paths ?? []) {
      revalidatePath(path);
    }
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store" },
    });
  })
);
