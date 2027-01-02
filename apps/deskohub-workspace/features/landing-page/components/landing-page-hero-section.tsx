import Image, { getImageProps } from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { getCoworkReservationPath } from "@/features/reservation/routes";
import Arrow1 from "@/shared/components/icons/arrow-1";
import CornerAccent from "@/shared/components/icons/corner-accent";
import Understroke1 from "@/shared/components/icons/understroke-1";
import Understroke2 from "@/shared/components/icons/understroke-2";
import { Button } from "@/shared/components/ui/button";
import type { VariableStyle } from "@/shared/utils";
import cornerMask from "../images/corner.svg";
import heroImage from "../images/hero.jpeg";
import { LandingPageBackgroundNoise } from "./landing-page-background-noise";
import { LandingPageHeroScrollScene } from "./landing-page-hero-scroll-scene";
import { LandingPageHexagon } from "./landing-page-hexagon";

type LandingPageHeroSectionProps = {
  /** The offer to hand the reservation to an AI assistant, under the CTAs. */
  agentBookingEntry?: ReactNode;
  locale: Locale;
  meetingRoomPageEnabled: boolean;
  overviewSectionId: string;
  saleBanner?: ReactNode;
};

export const landingPageHeroVars: VariableStyle<"hero-bottom-section-height"> =
  {
    "--hero-bottom-section-height": "16rem",
  };

export function LandingPageHeroSection({
  agentBookingEntry,
  locale,
  meetingRoomPageEnabled,
  overviewSectionId,
  saleBanner,
}: LandingPageHeroSectionProps) {
  const { props: cornerMaskProps } = getImageProps({
    ...cornerMask,
    alt: "",
    width: 128,
    height: 128,
    priority: true,
  });

  const heroContent = (
    <>
      <h1
        className="max-w-full text-5xl leading-[0.95] text-balance @max-[18rem]:text-2xl @max-[18rem]:leading-tight @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:text-6xl lg:text-7xl"
        id="landing-page-heading"
      >
        {m.landingHeroTitle({}, { locale })}
      </h1>
      <p className="mt-6 w-full max-w-xl text-lg leading-8 text-white/82 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:text-xl">
        {m.landingHeroSubtitle({}, { locale })}
      </p>

      <div className="mt-20 flex w-full flex-col items-center gap-16 sm:mt-9">
        <div className="flex w-full min-w-0 flex-col items-center justify-center gap-x-8 gap-y-16 sm:flex-row">
          {meetingRoomPageEnabled && (
            <Button
              asChild
              size="2xl"
              shape="rounded"
              caps
              wrap
              className="relative"
            >
              <Link href={`/${locale}/meeting-room`}>
                <Arrow1
                  height="100"
                  className="absolute bottom-6 right-full pr-4 text-white"
                />
                {m.landingHeroMeetingRoomCta({}, { locale })}
                <Understroke1
                  width="100%"
                  className="absolute top-full mt-2 left-1/2 -translate-x-1/2 rotate-x-180 text-white"
                />
              </Link>
            </Button>
          )}
          <Button
            asChild
            variant="secondary"
            tone="burned-orange"
            size="2xl"
            shape="rounded"
            caps
            wrap
            className="relative"
          >
            <Link href={getCoworkReservationPath(locale)}>
              <CornerAccent
                width={40}
                // The icon sets its stroke inline on the svg; its path takes this instead.
                className="absolute -left-4 -top-5 [&_path]:stroke-40"
              />
              {m.landingHeroPrimaryCta({}, { locale })}
              <Understroke2
                width="80%"
                className="absolute top-full mt-2 right-0"
              />
            </Link>
          </Button>
        </div>
        <Link
          href={`/${locale}/contact`}
          className="max-w-full text-sm text-white/80 underline decoration-white/40 underline-offset-4 transition-colors hover:text-white hover:decoration-burned-orange focus-visible:text-white focus-visible:decoration-burned-orange @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word"
        >
          {m.landingHeroSecondaryCta({}, { locale })}
        </Link>
        {agentBookingEntry}
      </div>
    </>
  );

  const orangeMaskSection = (
    <div className="relative min-h-(--hero-bottom-section-height)">
      <div className="absolute inset-0 top-8">
        <div
          className="absolute left-0 top-0 size-32 bg-chilean-fire mask-cover"
          style={{ maskImage: `url(${cornerMaskProps.src})` }}
        >
          <LandingPageBackgroundNoise className="bg-bottom" />
        </div>
        <div className="absolute inset-x-0 bottom-0 top-[calc(8rem-3.075rem)] bg-chilean-fire">
          <LandingPageBackgroundNoise className="bg-bottom" />
        </div>
        <div
          className="absolute right-0 top-0 size-32 bg-chilean-fire rotate-y-180 mask-cover"
          style={{ maskImage: `url(${cornerMaskProps.src})` }}
        >
          <LandingPageBackgroundNoise className="bg-bottom" />
        </div>
      </div>
    </div>
  );

  return (
    <LandingPageHeroScrollScene
      ariaLabelledBy="landing-page-heading"
      background={<Background locale={locale} />}
      bottomSection={orangeMaskSection}
      className="@container group relative isolate -mb-[calc(0.5*var(--hero-bottom-section-height))] min-h-dvh overflow-hidden bg-navy-blue pt-[calc(var(--site-header-height)+6rem)] text-white has-[[data-landing-page-sale-banner]]:pt-(--site-header-height)"
      id={overviewSectionId}
      saleBanner={saleBanner}
    >
      {heroContent}
    </LandingPageHeroScrollScene>
  );
}

function Background({ locale }: { readonly locale: Locale }) {
  return (
    <div className="absolute inset-0">
      <Image
        src={heroImage}
        alt={m.landingHeroImageAlt({}, { locale })}
        fill
        priority
        className="object-cover object-right"
      />
      <div className="absolute inset-0 bg-hero-vignette" />
      <div className="absolute inset-0 bg-hero-glow" />
      <div className="absolute right-0 top-28 size-56 translate-x-1/4 rotate-45 rounded-5xl border border-white/10 bg-burned-orange/50 shadow-burned-orange-glow" />
      <div className="absolute right-28 top-30 size-20 rotate-45 rounded-site-panel border border-white/12 bg-burned-orange/50" />
      <div className="absolute -left-18 top-[55%] h-30 w-40 -translate-y-1/2 text-sunset-yellow/60">
        <LandingPageHexagon />
      </div>
      {/* <div className="absolute inset-x-0 bottom-0 h-32 bg-[linear-gradient(180deg,transparent_0%,rgb(245,124,0)_100%)]" /> */}
    </div>
  );
}
