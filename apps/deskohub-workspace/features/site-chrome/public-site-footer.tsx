import { cacheLife } from "next/cache";
import { Suspense } from "react";
import type { LocalePreferenceSaving } from "@/features/account/switch-locale";
import { type Locale, m } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { AppInstallCallToAction } from "@/features/mobile-distribution/app-install-call-to-action";
import {
  getCoworkReservationPath,
  getMeetingRoomReservationPath,
} from "@/features/reservation/routes";
import { LanguageLinks } from "@/features/site-chrome/locale-switcher";
import { Container } from "@/shared/components/container";
import { GuardedLink as Link } from "@/shared/components/guarded-link";
import { type VatStatus, workspaceSiteConstants } from "@/shared/utils";

type PublicSiteFooterProps = {
  /** The header's preference saving, shared so one session check serves both. */
  readonly localePreference: LocalePreferenceSaving;
};

export async function PublicSiteFooter({
  localePreference,
}: PublicSiteFooterProps) {
  const locale = await getRequestLocale();
  const copyrightYear = await getCopyrightYear(locale);
  const localePath = `/${locale}`;
  const companyExtractPath = "/official-company-extract.pdf";
  const vatStatement = getFooterVatStatement(
    workspaceSiteConstants.company.vatStatus,
    locale
  );
  const companyAddress = `${workspaceSiteConstants.location.address.street}, ${workspaceSiteConstants.location.address.postalCode} ${workspaceSiteConstants.location.address.city} - ${workspaceSiteConstants.location.address.cityDistrict}`;

  return (
    <footer className="@container border-t border-white/12 bg-navy-blue text-white">
      <Container className="py-10 sm:py-14">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-[1.4fr_1fr_1fr]">
          <div className="min-w-0 space-y-4">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sunset-yellow">
              {m.footerCompanyLabel({}, { locale })}
            </p>
            <div className="space-y-2 break-words text-sm leading-7 text-white/78 sm:text-base">
              <p className="text-xl text-white">
                {workspaceSiteConstants.brand.legalName}
              </p>
              <p>
                {m.footerCompanyIdLabel({}, { locale })}:{" "}
                {workspaceSiteConstants.company.identificationNumber}
              </p>
              <p>
                {m.footerCompanyAddressLabel({}, { locale })}: {companyAddress}
              </p>
              {vatStatement !== undefined && <p>{vatStatement}</p>}
              <p>{m.footerCommercialRegisterDisclosure({}, { locale })}</p>
              <p>
                <a
                  href={`mailto:${workspaceSiteConstants.contact.infoEmail}`}
                  className="transition-colors hover:text-sunset-yellow"
                >
                  {workspaceSiteConstants.contact.infoEmail}
                </a>
              </p>
            </div>
          </div>

          <div className="min-w-0 space-y-4">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sunset-yellow">
              {m.footerLegalLabel({}, { locale })}
            </p>
            <nav
              aria-label={m.footerLegalLabel({}, { locale })}
              className="grid grid-cols-1 gap-3 hyphens-auto wrap-break-word text-sm leading-6 text-white/78"
            >
              <Link
                href={`${localePath}/privacy-policy`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerPrivacyLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/marketing-communications`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerMarketingCommunicationsLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/terms-and-conditions`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerTermsLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/operating-rules`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerOperatingRulesLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/cookie-policy`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerCookiePolicyLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/account/legal`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerCookieSettingsLink({}, { locale })}
              </Link>
              <a
                href={companyExtractPath}
                download="deskohub-company-extract.pdf"
                target="_blank"
                rel="noreferrer"
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerCompanyExtractLink({}, { locale })}
              </a>
            </nav>
          </div>

          <div className="min-w-0 space-y-4">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sunset-yellow">
              {m.footerWorkspaceLabel({}, { locale })}
            </p>
            <nav
              aria-label={m.footerWorkspaceLabel({}, { locale })}
              className="grid grid-cols-1 gap-3 hyphens-auto wrap-break-word text-sm leading-6 text-white/78"
            >
              <Link
                href={`${localePath}`}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerHomeLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/contact`}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerContactLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/pricing`}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerPricingLink({}, { locale })}
              </Link>
              <Link
                href={getCoworkReservationPath(locale)}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.coworkReservationLink({}, { locale })}
              </Link>
              <Link
                href={getMeetingRoomReservationPath(locale)}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.meetingRoomReservationLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/ttrpg-room`}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerTtrpgRoomLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/ai-assistants`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerAiAssistantsLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/developers`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.footerDevelopersLink({}, { locale })}
              </Link>
              <Link
                href={`${localePath}/android`}
                prefetch={false}
                className="transition-colors hover:text-sunset-yellow"
              >
                {m.appInstallFooterLink({}, { locale })}
              </Link>
            </nav>
          </div>
        </div>

        {/* The call to action reads the pathname, which a prerendered page
            only knows at request time, so it streams in after the shell. */}
        <Suspense fallback={null}>
          <AppInstallCallToAction locale={locale} />
        </Suspense>

        <div className="mt-10 flex flex-col gap-4 border-t border-white/10 pt-5 text-sm text-white/56 md:flex-row md:items-center md:justify-between">
          <LanguageLinks
            locale={locale}
            label={m.languageSwitcherLabel({}, { locale })}
            localePreference={localePreference}
            className="text-white/78 md:order-last"
          />
          <p>
            {m.footerCopyright(
              {
                companyName: workspaceSiteConstants.brand.legalName,
                year: copyrightYear,
              },
              { locale }
            )}
          </p>
        </div>
      </Container>
    </footer>
  );
}

const footerVatStatements: Readonly<
  Record<VatStatus, ((locale: Locale) => string) | undefined>
> = {
  "not-vat-payer": (locale) => m.footerVatStatus({}, { locale }),
  // No footer wording exists for a VAT payer yet.
  "vat-payer": undefined,
};

/** The company details' statement of the company's VAT status, if any. */
export const getFooterVatStatement = (vatStatus: VatStatus, locale: Locale) =>
  footerVatStatements[vatStatus]?.(locale);

async function getCopyrightYear(locale: Locale) {
  "use cache";
  cacheLife("publicContent");

  return new Intl.DateTimeFormat(locale, {
    timeZone: workspaceSiteConstants.location.timeZone,
    year: "numeric",
  }).format();
}
