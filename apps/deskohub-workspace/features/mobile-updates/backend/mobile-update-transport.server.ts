import "server-only";

import { respondToManifestRequest } from "@deskohub/workspace-backend/features/mobile/manifest-response";
import { MobileUpdateFailure } from "@deskohub/workspace-backend/features/mobile/mobile-update-failure";
import { MobileUpdatePublications } from "@deskohub/workspace-backend/features/mobile/mobile-update-publications.service";
import { publishMobileUpdate } from "@deskohub/workspace-backend/features/mobile/publish-mobile-update";
import { MobileUpdateRejected } from "@deskohub/workspace-rpc/mobile";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { env } from "@/env";
import { WorkspaceRouteFailure } from "@/shared/backend/workspace-route";
import { withMobileTransport } from "@/shared/rpc/mobile-transport.server";

const mapUpdateFailure = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError((failure) => {
      if (failure instanceof WorkspaceRouteFailure) return failure;
      if (
        failure instanceof MobileUpdateFailure ||
        failure instanceof MobileUpdateRejected
      ) {
        return new WorkspaceRouteFailure({
          statusCode: failure.statusCode,
          publicMessage: failure.publicMessage,
          code: failure.code,
          cause:
            failure instanceof MobileUpdateFailure ? failure.cause : undefined,
        });
      }
      return WorkspaceRouteFailure.unavailable(
        "Mobile updates are unavailable",
        "mobile_updates_unavailable"
      )(failure);
    })
  );

const localPublications = MobileUpdatePublications.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

const manifestHeaders = [
  "accept",
  "expo-protocol-version",
  "expo-platform",
  "expo-runtime-version",
  "expo-current-update-id",
  "expo-expect-signature",
] as const;

export const readMobileManifest = (request: Request) =>
  mapUpdateFailure(
    withMobileTransport(
      respondToManifestRequest(
        request,
        env.MOBILE_UPDATES_SIGNING_PRIVATE_KEY
      ).pipe(Effect.provide(localPublications)),
      Effect.fnUntraced(function* (client) {
        const headers = Object.fromEntries(
          [...request.headers].filter(([name]) =>
            manifestHeaders.some((allowed) => name === allowed)
          )
        );
        const query = new URL(request.url).searchParams;
        const reply = yield* client.mobileManifest({
          headers,
          platform: query.get("platform"),
          runtimeVersion: query.get("runtime-version"),
        });
        return new Response(reply.body, {
          headers: new Headers(
            reply.headers.map(([name, value]) => [name, value])
          ),
        });
      })
    )
  );

export const recordMobileUpdate = (request: Request) =>
  mapUpdateFailure(
    withMobileTransport(
      publishMobileUpdate(request, env.MOBILE_UPDATES_PUBLISH_TOKEN).pipe(
        Effect.provide(localPublications)
      ),
      (client) =>
        Effect.tryPromise(() => request.text()).pipe(
          Effect.mapError(
            () =>
              new WorkspaceRouteFailure({
                statusCode: 400,
                publicMessage: "The body is not a mobile update publication",
              })
          ),
          Effect.flatMap((body) =>
            client
              .publishMobileUpdate({
                body,
                authorization: request.headers.get("authorization"),
              })
              .pipe(Effect.map(({ result }) => result))
          )
        )
    )
  ).pipe(
    Effect.map((status) =>
      Response.json({ status }, { status: status === "published" ? 201 : 200 })
    )
  );
