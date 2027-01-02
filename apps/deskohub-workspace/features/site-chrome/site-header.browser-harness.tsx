import { createRoot } from "react-dom/client";
import { isLocale, m } from "@/features/i18n";
import { languageNames } from "@/features/i18n/language-labels";
import { MinimalSiteHeader } from "./minimal-site-header";
import { SiteHeader } from "./site-header";
import { createSiteHeaderLinks } from "./site-header-links";

const mountPoint = document.getElementById("site-header-test-root");

if (!mountPoint) {
  throw new Error("The SiteHeader browser harness root is missing.");
}

const locale = mountPoint.dataset.locale;

if (!(locale && isLocale(locale))) {
  throw new Error("The SiteHeader browser harness needs a supported locale.");
}

const languageMenuTriggerLabel = m.languageMenuTriggerLabel(
  { language: languageNames[locale] },
  { locale }
);
const administrator = mountPoint.dataset.administrator === "true";
const afterControl = mountPoint.dataset.afterControl === "true";
const signedIn = mountPoint.dataset.session === "signed-in";
const signInHref = `/${locale}/auth/sign-in`;

// The full header defaults to measuring the production menu at its widest.
createRoot(mountPoint).render(
  mountPoint.dataset.variant === "minimal" ? (
    <MinimalSiteHeader
      currentLocale={locale}
      languageMenuTriggerLabel={languageMenuTriggerLabel}
    />
  ) : (
    <>
      <SiteHeader
        account={{
          href: Promise.resolve(signedIn ? `/${locale}/account` : signInHref),
          label: m.accountNavLabel({}, { locale }),
          signInHref,
        }}
        administrator={{
          visible: Promise.resolve(administrator),
          href: `/${locale}/admin`,
          label: m.siteHeaderAdminLabel({}, { locale }),
        }}
        closeNavigationMenuLabel={m.closeNavigationMenuLabel({}, { locale })}
        contactHref={`/${locale}/reservation/cowork`}
        contactLabel={m.reservationNavCta({}, { locale })}
        currentLocale={locale}
        languageMenuTriggerLabel={languageMenuTriggerLabel}
        localePreference={{
          save: async () => undefined,
          signedIn: Promise.resolve(signedIn),
        }}
        links={createSiteHeaderLinks(locale, {
          teamTable: mountPoint.dataset.teamTableEnabled === "false",
        })}
        mobilePrimaryNavigationLabel={m.mobilePrimaryNavigationLabel(
          {},
          { locale }
        )}
        openNavigationMenuLabel={m.openNavigationMenuLabel({}, { locale })}
        primaryNavigationLabel={m.primaryNavigationLabel({}, { locale })}
      />
      {afterControl && (
        <main className="px-4 pt-[calc(var(--site-header-height)+2rem)]">
          <a
            id="after-header-control"
            href={`/${locale}/meeting-room`}
            className="inline-flex min-h-14 items-center rounded-xl bg-burned-orange px-4 text-white"
          >
            {m.landingHeroMeetingRoomCta({}, { locale })}
          </a>
        </main>
      )}
    </>
  )
);
