import "server-only";

import {
  type MobileCompatibilityFloors,
  mobileAppVersionHeader,
  mobileUpgradeRequiredForHeader,
} from "@deskohub/workspace-customer-api/mobile-version";
import { env } from "@/env";

/** Floors in this deployment. Both default to zero in the environment schema. */
export const mobileCompatibilityFloors: MobileCompatibilityFloors = {
  minSupportedVersionCode: env.MOBILE_MIN_SUPPORTED_VERSION_CODE,
  minSupportedJsApiVersion: env.MOBILE_MIN_SUPPORTED_JS_API_VERSION,
};

/** Public config read by the Android app before making customer API requests. */
export const mobileConfigResponse = () =>
  Response.json(
    { mobile: mobileCompatibilityFloors },
    { headers: { "Cache-Control": "no-store" } }
  );

/** Upgrade gate for Android app requests. Legacy and browser requests pass through. */
export const mobileCompatibilityResponse = (request: Request) => {
  const required = mobileUpgradeRequiredForHeader(
    request.headers.get(mobileAppVersionHeader),
    mobileCompatibilityFloors
  );
  return required === undefined
    ? undefined
    : Response.json(required, {
        status: 426,
        headers: { "Cache-Control": "no-store" },
      });
};
