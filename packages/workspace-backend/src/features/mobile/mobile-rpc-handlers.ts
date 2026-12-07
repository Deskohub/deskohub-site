import { MobileUpdatePublishToken } from "@deskohub/workspace-domain/features/mobile/mobile-update-publish-token";
import {
  type MobileManifestRequest,
  type MobilePublishRequest,
  MobileRpcs,
  MobileUnavailable,
  MobileUpdateRejected,
} from "@deskohub/workspace-rpc/mobile";
import { Config, Effect, type Layer, Option, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  findAndroidRelease,
  findLatestAndroidRelease,
  findMobileReleaseVersions,
} from "./android-release-lookup";
import { respondToManifestRequest } from "./manifest-response";
import type { MobileUpdateFailure } from "./mobile-update-failure";
import { MobileUpdatePublications } from "./mobile-update-publications.service";
import { publishMobileUpdate } from "./publish-mobile-update";

const secret = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map((value) =>
      Option.getOrUndefined(Option.map(value, Redacted.value))
    ),
    Effect.orDie
  );

const reject = ({ statusCode, publicMessage, code }: MobileUpdateFailure) =>
  new MobileUpdateRejected({ statusCode, publicMessage, code });

/**
 * The rejection crosses the RPC boundary without its cause, so a server-side
 * failure is logged here, where the cause is still known.
 */
const logServerFailure = ({ statusCode, code, cause }: MobileUpdateFailure) =>
  statusCode >= 500
    ? Effect.logError("Mobile update request failed", {
        statusCode,
        ...(code !== undefined && { code }),
        ...(cause !== undefined && { cause }),
      })
    : Effect.void;

/** The mobile RPC handlers over the given publication store. */
export const mobileRpcHandlersOver = <R>(
  publications: Layer.Layer<MobileUpdatePublications, never, R>
) =>
  MobileRpcs.toLayer({
    "Mobile.latestAndroidRelease": () =>
      findLatestAndroidRelease().pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.map(Option.getOrNull),
        Effect.mapError(() => new MobileUnavailable())
      ),
    "Mobile.androidReleaseVersions": () =>
      findMobileReleaseVersions().pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.mapError(() => new MobileUnavailable())
      ),
    "Mobile.androidRelease": ({ versionName }) =>
      findAndroidRelease(versionName).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.map(Option.getOrNull),
        Effect.mapError(() => new MobileUnavailable())
      ),
    "Mobile.manifest": Effect.fn("Mobile.manifest")(
      function* ({
        headers,
        platform,
        runtimeVersion,
      }: typeof MobileManifestRequest.Type) {
        const url = new URL("https://workspace.invalid");
        if (platform !== null) url.searchParams.set("platform", platform);
        if (runtimeVersion !== null) {
          url.searchParams.set("runtime-version", runtimeVersion);
        }
        const request = new Request(url, { headers });
        const privateKey = yield* secret("MOBILE_UPDATES_SIGNING_PRIVATE_KEY");
        const response = yield* respondToManifestRequest(request, privateKey);
        const body = yield* Effect.promise(() => response.text());
        return { body, headers: [...response.headers] };
      },
      (effect) =>
        effect.pipe(
          Effect.provide(publications),
          Effect.tapError(logServerFailure),
          Effect.mapError(reject)
        )
    ),
    "Mobile.publish": Effect.fn("Mobile.publish")(
      function* ({ authorization, body }: typeof MobilePublishRequest.Type) {
        const request = new Request("https://workspace.invalid", {
          method: "POST",
          headers: authorization === null ? {} : { authorization },
          body,
        });
        const token = yield* secret("MOBILE_UPDATES_PUBLISH_TOKEN");
        const result = yield* publishMobileUpdate(
          request,
          Schema.is(MobileUpdatePublishToken)(token) ? token : undefined
        );
        return { result, invalidated: [] };
      },
      (effect) =>
        effect.pipe(
          Effect.provide(publications),
          Effect.tapError(logServerFailure),
          Effect.mapError(reject)
        )
    ),
  });

export const MobileRpcHandlers = mobileRpcHandlersOver(
  MobileUpdatePublications.Default
);
