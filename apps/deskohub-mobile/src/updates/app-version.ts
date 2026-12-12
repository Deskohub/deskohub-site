import {
  MobileConfig,
  MobileUpgradeRequired,
  mobileAppVersionHeader,
  mobileUpgradeRequiredForHeader,
} from "@deskohub/workspace-customer-api/mobile-version";
import { Effect } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { isForApiOrigin } from "../customer-api/session-cookie";

export const jsApiVersion = 1;
export type UpgradeRequired = typeof MobileUpgradeRequired.Type;
/** A late config response must never weaken a requirement that an API call observed. */
export function createRequirements() {
  let current: UpgradeRequired | undefined;
  const listeners = new Set<() => void>();
  const report = (next: UpgradeRequired) => {
    const merged: UpgradeRequired = {
      _tag: "UpgradeRequired",
      reason: current?.reason === "native" ? "native" : next.reason,
      minSupportedVersionCode: Math.max(
        current?.minSupportedVersionCode ?? 0,
        next.minSupportedVersionCode
      ),
      minSupportedJsApiVersion: Math.max(
        current?.minSupportedJsApiVersion ?? 0,
        next.minSupportedJsApiVersion
      ),
    };
    if (
      current?.reason === merged.reason &&
      current.minSupportedVersionCode === merged.minSupportedVersionCode &&
      current.minSupportedJsApiVersion === merged.minSupportedJsApiVersion
    )
      return;
    current = merged;
    for (const notify of listeners) notify();
  };
  return {
    get: () => current,
    report,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export const requirements = createRequirements();

export const versionedApi =
  (apiOrigin: string, versionCode: string, report = requirements.report) =>
  (client: HttpClient.HttpClient) =>
    client.pipe(
      HttpClient.mapRequest((request) =>
        isForApiOrigin(request, apiOrigin)
          ? HttpClientRequest.setHeader(
              request,
              mobileAppVersionHeader,
              `${versionCode}/${jsApiVersion}`
            )
          : request
      ),
      HttpClient.tap((response) =>
        response.status === 426 && isForApiOrigin(response.request, apiOrigin)
          ? HttpClientResponse.schemaBodyJson(MobileUpgradeRequired)(
              response
            ).pipe(
              Effect.tap((value) => Effect.sync(() => report(value))),
              Effect.ignore
            )
          : Effect.void
      )
    );

export const checkCompatibility = (url: string, versionCode: string) =>
  HttpClient.get(url, {
    headers: { [mobileAppVersionHeader]: `${versionCode}/${jsApiVersion}` },
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(MobileConfig)),
    Effect.tap(({ mobile }) =>
      Effect.sync(() => {
        const required = mobileUpgradeRequiredForHeader(
          `${versionCode}/${jsApiVersion}`,
          mobile
        );
        if (required) requirements.report(required);
      })
    ),
    Effect.timeout("5 seconds"),
    Effect.ignore
  );
