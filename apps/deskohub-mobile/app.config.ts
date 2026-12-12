import type { ConfigContext, ExpoConfig } from "expo/config";

// app.json holds the static config, and its `expo.version` is the app's one
// version source. Android orders installs by an integer version code, so each
// version maps to one code: major * 1_000_000 + minor * 1_000 + patch. With
// minor and patch below 1000 and major below 2100, a later version always gets
// a larger code, and the largest stays under Android's 2_100_000_000 limit.
//
// This file imports no local modules: Expo transpiles only app.config.ts
// itself, and Node versions without type stripping can't load a TypeScript
// import from it.
//
// The update manifest lives on the Workspace the app talks to, so
// `EXPO_PUBLIC_API_ORIGIN` points a build's updates at a preview too.
// `updatesManifestUrl` repeats the origin rules of `src/auth/api-origin.ts`
// for that reason; app.config.test.ts keeps the two in step. The manifest URL
// feeds the fingerprint runtime version, so publish an update with the same
// `EXPO_PUBLIC_API_ORIGIN` the build used.

export type AppVersion = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
};

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const majorLimit = 2100;
const componentLimit = 1000;

export const parseAppVersion = (version: string): AppVersion => {
  const match = versionPattern.exec(version);
  if (match === null) {
    throw new Error(
      `App version ${JSON.stringify(version)} must be MAJOR.MINOR.PATCH without a prefix, pre-release or build suffix.`
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    major >= majorLimit ||
    minor >= componentLimit ||
    patch >= componentLimit
  ) {
    throw new Error(
      `App version ${version} must keep MAJOR below ${majorLimit} and MINOR and PATCH below ${componentLimit} to fit the Android version code.`
    );
  }
  return { major, minor, patch };
};

export const androidVersionCode = (version: string | undefined): number => {
  if (version === undefined) {
    throw new Error(
      "The Expo config has no version to derive the Android version code from."
    );
  }
  const { major, minor, patch } = parseAppVersion(version);
  const code = major * 1_000_000 + minor * 1000 + patch;
  if (code === 0) {
    throw new Error("App version 0.0.0 has no positive Android version code.");
  }
  return code;
};

const productionApiOrigin = "https://workspace.deskohub.cz";
const plainHttpHosts = new Set(["localhost", "127.0.0.1", "10.0.2.2"]);

export const updatesManifestUrl = (configured: string | undefined): string => {
  const candidate = configured?.trim() || productionApiOrigin;
  const url = URL.parse(candidate);
  const allowed =
    url !== null &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && plainHttpHosts.has(url.hostname)));
  if (!allowed) {
    throw new Error(
      `EXPO_PUBLIC_API_ORIGIN must be an absolute https URL (plain http only for a local host), got ${JSON.stringify(candidate)}.`
    );
  }
  return `${url.origin}/api/mobile/updates/manifest`;
};

// A build that embeds the code-signing certificate accepts only signed
// manifests. A development client built that way asks Metro for a signed
// development manifest, which Metro serves only with the private key, so the
// certificate goes only into builds that install updates. They set
// `MOBILE_UPDATES_CODE_SIGNING=required`: the production profile in eas.json
// does for every APK build, and the release workflow's ota-update job does for
// the update publish. The signing fields feed the fingerprint runtime version,
// so a publish without the setting targets no installed release.
type UpdatesCodeSigning = Pick<
  NonNullable<ExpoConfig["updates"]>,
  "codeSigningCertificate" | "codeSigningMetadata"
>;

const updatesCodeSigning = (
  setting: string | undefined
): UpdatesCodeSigning => {
  if (setting === undefined || setting === "") return {};
  if (setting !== "required") {
    throw new Error(
      `MOBILE_UPDATES_CODE_SIGNING must be "required" or unset, got ${JSON.stringify(setting)}.`
    );
  }
  return {
    codeSigningCertificate: "./code-signing/code-signing-certificate.pem",
    codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
  };
};

// app.json links the production host's /app/ paths to the app, and
// `siteLinkFilter` links the website pages the app has a screen for:
// reservation access pages and account sections, each bare and under every
// site locale tag. `src/routing/app-link.ts` maps them to app routes, and
// app.config.test.ts keeps this list, the site's locales and that mapping in
// step. The other site pages stay in the browser: see the deskohub-mobile
// skill's web-app reference before claiming one.
//
// A development build pointed at a preview (`EXPO_PUBLIC_API_ORIGIN`) also
// claims that host's /app/ paths and site pages, so a sign-in email from the
// preview opens the app. That filter isn't verified: a tester approves the
// host on the device. A production build never gets it.
const productionHost = new URL(productionApiOrigin).hostname;

const siteLocaleTags = [
  "en-US",
  "cs-CZ",
  "de-DE",
  "uk-UA",
  "sk-SK",
  "vi-VN",
  "hi-IN",
] as const;
const siteAccountPaths = [
  "/account/reservations",
  "/account/referrals",
  "/account/profile",
  "/account/security",
  "/account/assistants",
  "/account/billing",
  "/account/danger",
] as const;
const siteAccessPathPrefix = "/reservation/access/";

type AndroidIntentFilter = NonNullable<
  NonNullable<ExpoConfig["android"]>["intentFilters"]
>[number];

const siteLinkFilter = (
  host: string,
  autoVerify: boolean
): AndroidIntentFilter => ({
  action: "VIEW",
  autoVerify,
  data: ["", ...siteLocaleTags.map((tag) => `/${tag}`)].flatMap((locale) => [
    { scheme: "https", host, pathPrefix: `${locale}${siteAccessPathPrefix}` },
    ...siteAccountPaths.map((path) => ({
      scheme: "https",
      host,
      path: `${locale}${path}`,
    })),
  ]),
  category: ["BROWSABLE", "DEFAULT"],
});

const developmentAppLinkFilters = (
  env: Readonly<Record<string, string | undefined>>
): AndroidIntentFilter[] => {
  const configured = env.EXPO_PUBLIC_API_ORIGIN?.trim();
  if (!configured || env.EAS_BUILD_PROFILE === "production") return [];
  const url = URL.parse(configured);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.hostname === productionHost
  ) {
    return [];
  }
  return [
    {
      action: "VIEW",
      autoVerify: false,
      data: [{ scheme: "https", host: url.hostname, pathPrefix: "/app/" }],
      category: ["BROWSABLE", "DEFAULT"],
    },
    siteLinkFilter(url.hostname, false),
  ];
};

export default (
  { config }: ConfigContext,
  env: Readonly<Record<string, string | undefined>> = process.env
): ExpoConfig => ({
  ...config,
  name: config.name ?? "Deskohub",
  slug: config.slug ?? "deskohub-mobile",
  android: {
    ...config.android,
    versionCode: androidVersionCode(config.version),
    intentFilters: [
      ...(config.android?.intentFilters ?? []),
      siteLinkFilter(productionHost, true),
      ...developmentAppLinkFilters(env),
    ],
  },
  // Updates apply only in release builds; debug and dev-client builds load
  // JS from Metro. Cold start boots the cached bundle immediately so JS
  // (`src/updates/launch-update.ts`) can check for a new update or rollback
  // while keeping the splash up, show the animated logo and "Updating…" only
  // while downloading, and reload straight into it. `ON_ERROR_RECOVERY` keeps
  // native recovery active if a broken update crashes before JS boots.
  // `src/updates` also offers updates published while the app runs. A change
  // here changes the native runtime, so it reaches installed apps only with a
  // new APK.
  updates: {
    enabled: true,
    url: updatesManifestUrl(env.EXPO_PUBLIC_API_ORIGIN),
    // Keep OTA exports compatible with the native settings embedded in
    // the published 0.2.8 APK. The next APK can use JS-led startup.
    ...(config.version === "0.2.8"
      ? {
          checkAutomatically: "ON_LOAD" as const,
          fallbackToCacheTimeout: 15_000,
        }
      : {
          checkAutomatically: "ON_ERROR_RECOVERY" as const,
          fallbackToCacheTimeout: 0,
        }),
    ...updatesCodeSigning(env.MOBILE_UPDATES_CODE_SIGNING),
  },
});
