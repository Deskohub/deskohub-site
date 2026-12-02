import type { ReactNode } from "react";
import { m } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { PublicSiteFooter } from "@/features/site-chrome/public-site-footer";
import { SiteHeader } from "@/features/site-chrome/site-header";
import { getSiteHeaderConfig } from "@/features/site-chrome/site-header-config";
import { PageNavigationBoundary } from "@/shared/components/page-navigation-boundary";
import { SkipLink } from "@/shared/components/skip-link";

type FullHeaderLayoutProps = {
  children: ReactNode;
};

export const instant = false;

export default async function FullHeaderLayout({
  children,
}: FullHeaderLayoutProps) {
  const locale = await getRequestLocale();
  const siteHeaderConfig = await getSiteHeaderConfig(locale);

  return (
    <>
      <SkipLink label={m.skipToMainContent({}, { locale })} />
      <SiteHeader currentLocale={locale} {...siteHeaderConfig} />
      <div id="main-content" tabIndex={-1}>
        <PageNavigationBoundary persistentSegments={["account"]}>
          {children}
        </PageNavigationBoundary>
      </div>
      <PublicSiteFooter localePreference={siteHeaderConfig.localePreference} />
    </>
  );
}
