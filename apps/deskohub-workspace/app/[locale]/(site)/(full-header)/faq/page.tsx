import { FaqPage } from "@/features/faq";
import { loadFaqOccupancyStats } from "@/features/faq/backend/faq-occupancy.server";
import { loadGlobalRelease } from "@/features/feature-flags/backend/global-release.server";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { isOfficePageEnabled } from "@/features/office/backend/office-release-gate.server";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { publicPageMetadata } from "@/features/public-pages/backend/public-page-route.server";

export const instant = false;

export const generateMetadata = publicPageMetadata("/faq");

export default async function LocalizedFaqPage() {
  const [occupancy, officePageEnabled, passes, overnightStays] =
    await Promise.all([
      loadFaqOccupancyStats(),
      isOfficePageEnabled(),
      loadGlobalRelease(CoworkPassesReleaseGate.flag),
      loadGlobalRelease("overnight_stays"),
    ]);

  return runWithRequestLocale((locale) => (
    <FaqPage
      locale={locale}
      occupancy={occupancy}
      officesOffered={officePageEnabled}
      overnightStaysOffered={overnightStays === "on"}
      passesOffered={passes === "on"}
    />
  ));
}
