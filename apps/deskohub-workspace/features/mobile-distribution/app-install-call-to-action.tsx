"use client";

import Interpolate from "@doist/react-interpolate";
import { usePathname } from "next/navigation";
import { type Locale, m } from "@/features/i18n";
import { GuardedLink as Link } from "@/shared/components/guarded-link";
import { Button } from "@/shared/components/ui/button";
import { androidAppIntentUrl } from "./install-android-app";
import { type AppInstallDecision, decideAppInstall } from "./install-decision";
import {
  promptWebAppInstall,
  useInstallEnvironment,
} from "./use-install-environment";

/**
 * The site-wide install offer. It renders nothing on the server and during
 * hydration, then the one offer that fits the visitor's browser, and nothing
 * until the Android app lookup has answered.
 */
export function AppInstallCallToAction({
  locale,
}: {
  readonly locale: Locale;
}) {
  const pathname = usePathname();
  const environment = useInstallEnvironment();

  if (environment?.androidAppInstalled === undefined) return null;

  return (
    <AppInstallOffer
      decision={decideAppInstall({
        ...environment,
        androidAppInstalled: environment.androidAppInstalled,
        onAndroidDownloadPage: pathname === `/${locale}/android`,
      })}
      locale={locale}
      onInstallWebApp={promptWebAppInstall}
    />
  );
}

/** The control for one install decision, on the footer's dark background. */
export function AppInstallOffer({
  decision,
  locale,
  onInstallWebApp,
}: {
  readonly decision: AppInstallDecision;
  readonly locale: Locale;
  readonly onInstallWebApp: () => void;
}) {
  if (decision === "none") return null;

  return (
    <div className="@container mt-10 flex flex-col gap-4 border-t border-white/10 pt-6 sm:flex-row sm:items-center sm:justify-between">
      <p className="min-w-0 text-xs font-semibold uppercase tracking-[0.18em] text-sunset-yellow @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
        {m.appInstallLabel({}, { locale })}
      </p>
      {
        {
          "open-android-app": (
            <Button asChild wrap>
              <a href={androidAppIntentUrl}>
                {m.appInstallOpenAndroidApp({}, { locale })}
              </a>
            </Button>
          ),
          "download-android": (
            <Button asChild wrap>
              <Link href={`/${locale}/android`}>
                {m.appInstallDownloadAndroid({}, { locale })}
              </Link>
            </Button>
          ),
          "ios-add-to-home-screen": (
            <p className="min-w-0 max-w-xl text-sm leading-6 text-white/78 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
              <Interpolate
                string={m.appInstallIosInstructions({}, { locale })}
                mapping={{
                  app: (content) => (
                    <a
                      href="/app/"
                      className="underline underline-offset-4 transition-colors hover:text-sunset-yellow"
                    >
                      {content}
                    </a>
                  ),
                }}
              />
            </p>
          ),
          "install-web-app": (
            <Button type="button" wrap onClick={onInstallWebApp}>
              {m.appInstallWebApp({}, { locale })}
            </Button>
          ),
        }[decision]
      }
    </div>
  );
}
