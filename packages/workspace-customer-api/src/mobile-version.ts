import { Schema } from "effect";

/** Version metadata sent by installed Android clients on customer API calls. */
export const mobileAppVersionHeader = "x-deskohub-app-version";

const nonNegativeInteger = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0)
).check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

/** Version floors a Workspace deployment may require from its Android app. */
export const MobileCompatibilityFloors = Schema.Struct({
  minSupportedVersionCode: nonNegativeInteger,
  minSupportedJsApiVersion: nonNegativeInteger,
});

export type MobileCompatibilityFloors = typeof MobileCompatibilityFloors.Type;

/** The app version and JavaScript API level encoded in the request header. */
export const MobileAppVersion = Schema.Struct({
  versionCode: nonNegativeInteger,
  jsApiVersion: nonNegativeInteger,
});

export type MobileAppVersion = typeof MobileAppVersion.Type;

export const MobileAppVersionHeaderValue = Schema.String.check(
  Schema.isPattern(/^[0-9]+\/[0-9]+$/)
);

/**
 * A required upgrade. Native runtime changes take precedence when both
 * minimums are unmet, because JavaScript updates cannot change the runtime.
 */
export const MobileUpgradeRequired = Schema.TaggedStruct("UpgradeRequired", {
  minSupportedVersionCode: nonNegativeInteger,
  minSupportedJsApiVersion: nonNegativeInteger,
  reason: Schema.Literals(["native", "js"]),
});

export type MobileUpgradeRequired = typeof MobileUpgradeRequired.Type;

export const MobileConfig = Schema.Struct({
  mobile: MobileCompatibilityFloors,
});

/** Parse a valid version header. Missing and malformed values remain legacy-compatible. */
export const parseMobileAppVersionHeader = (
  value: string | null
): MobileAppVersion | undefined => {
  if (value === null || !Schema.is(MobileAppVersionHeaderValue)(value)) {
    return undefined;
  }

  const [versionCode, jsApiVersion] = value.split("/");
  const parsed = {
    versionCode: Number(versionCode),
    jsApiVersion: Number(jsApiVersion),
  };
  if (
    !Number.isSafeInteger(parsed.versionCode) ||
    !Number.isSafeInteger(parsed.jsApiVersion)
  ) {
    return undefined;
  }
  return Schema.is(MobileAppVersion)(parsed) ? parsed : undefined;
};

/** Return the unmet floor, if a valid version header is below a configured floor. */
export const mobileUpgradeRequiredForHeader = (
  value: string | null,
  floors: MobileCompatibilityFloors
): MobileUpgradeRequired | undefined => {
  const app = parseMobileAppVersionHeader(value);
  if (app === undefined) return undefined;

  let reason: MobileUpgradeRequired["reason"] | undefined;
  if (app.versionCode < floors.minSupportedVersionCode) {
    reason = "native";
  } else if (app.jsApiVersion < floors.minSupportedJsApiVersion) {
    reason = "js";
  }
  return reason === undefined
    ? undefined
    : { _tag: "UpgradeRequired", ...floors, reason };
};
