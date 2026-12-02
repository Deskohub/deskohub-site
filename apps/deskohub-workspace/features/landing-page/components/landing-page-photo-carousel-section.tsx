import { loadVenuePhotos } from "@/features/gallery/backend/load-venue-photos.server";
import { type Locale, m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { cn } from "@/shared/utils";
import { LandingPageBackgroundNoise } from "./landing-page-background-noise";
import { LandingPageHexagon } from "./landing-page-hexagon";
import { LandingPagePhotoCarousel } from "./landing-page-photo-carousel";

export async function LandingPagePhotoCarouselSection({
  locale,
}: {
  locale: Locale;
}) {
  const ariaLabel = m.landingCarouselAriaLabel({}, { locale });
  const images = await loadVenuePhotos("landing-carousel", locale);
  if (images.length === 0) return null;

  return (
    <section
      id="hero-gallery"
      className={cn(
        "relative py-16 sm:py-20 lg:py-24",
        "bg-[linear-gradient(var(--color-chilean-fire)_0%,transparent_100%),conic-gradient(from_225deg_at_30%_10%,#F57D00,#FF9222)] bg-bottom-left"
      )}
    >
      <LandingPageBackgroundNoise className="bg-top" />

      <div className="absolute inset-0 overflow-hidden">
        <div className="absolute -left-10 top-1/2 h-36 w-40 -translate-y-1/2 text-navy-blue/30">
          <LandingPageHexagon />
        </div>
        <div className="absolute bottom-12 left-16 size-14 rotate-45 rounded-2xl bg-navy-blue" />
        <div className="absolute bottom-24 left-32 size-9 rotate-45 rounded-xl bg-navy-blue" />
        <div className="absolute right-24 top-12 size-18 rotate-45 rounded-3xl bg-black/10" />
        <div className="absolute bottom-8 right-0 h-32 w-64">
          <div className="absolute bottom-5 right-8 h-1 w-48 rotate-[-30deg] bg-navy-blue" />
          <div className="absolute bottom-14 right-16 h-1 w-32 rotate-[-30deg] bg-navy-blue" />
        </div>
      </div>

      <Container className="relative z-10">
        <LandingPagePhotoCarousel
          ariaLabel={ariaLabel}
          locale={locale}
          images={images}
        />
      </Container>
    </section>
  );
}
