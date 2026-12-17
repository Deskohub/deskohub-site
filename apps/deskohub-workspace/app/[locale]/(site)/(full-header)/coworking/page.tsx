import { CoworkingPage } from "@/features/cowork/components/coworking-page";
import { loadVenuePhotos } from "@/features/gallery/backend/load-venue-photos.server";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { loadSharedPriceList } from "@/features/pricing/backend/price-list.server";
import { publicPageMetadata } from "@/features/public-pages/backend/public-page-route.server";

export const instant = false;

export const generateMetadata = publicPageMetadata("/coworking");

export default async function LocalizedCoworkingPage() {
  return runWithRequestLocale(async (locale) => {
    const [photos, priceList] = await Promise.all([
      loadVenuePhotos("coworking", locale),
      loadSharedPriceList(locale),
    ]);
    return (
      <CoworkingPage locale={locale} photos={photos} priceList={priceList} />
    );
  });
}
