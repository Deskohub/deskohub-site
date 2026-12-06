import { DevelopersPage } from "@/features/developers/components/developers-page";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { publicPageMetadata } from "@/features/public-pages/backend/public-page-route.server";

export const generateMetadata = publicPageMetadata("/developers");

export default async function LocalizedDevelopersPage() {
  return runWithRequestLocale((locale) => <DevelopersPage locale={locale} />);
}
