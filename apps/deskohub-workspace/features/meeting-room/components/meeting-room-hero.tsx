import { CloudinaryImage } from "@deskohub/cloudinary-image";
import { ArrowDown, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import type { VenuePhoto } from "@/features/gallery/types/venue-photo";
import { type Locale, m } from "@/features/i18n";
import { getMeetingRoomReservationPath } from "@/features/reservation/routes";
import { Button } from "@/shared/components/ui/button";

type MeetingRoomHeroProps = {
  image?: VenuePhoto;
  locale: Locale;
};

export function MeetingRoomHero({ image, locale }: MeetingRoomHeroProps) {
  return (
    <section
      aria-labelledby="meeting-room-heading"
      className="relative min-h-dvh overflow-hidden bg-blueprint-grid pt-(--site-header-height)"
    >
      <span
        aria-hidden="true"
        className="absolute left-[3%] top-[calc(var(--site-header-height)+--spacing(4))] font-mono text-micro tracking-[0.14em] text-white/32"
      >
        A / 01
      </span>
      <span
        aria-hidden="true"
        className="absolute bottom-[4%] right-[3%] hidden font-mono text-micro tracking-[0.14em] text-white/32 lg:block"
      >
        B / 10
      </span>

      <div className="mx-auto grid min-h-[calc(100dvh-var(--site-header-height))] w-full max-w-8xl items-center gap-14 px-4 py-18 sm:px-6 sm:py-22 lg:grid-cols-[minmax(0,1.02fr)_minmax(26rem,0.98fr)] lg:gap-[clamp(3rem,5vw,5.625rem)] lg:px-8 lg:py-16 xl:px-14">
        <div className="relative z-10">
          <p className="mb-7 font-mono text-site-caption font-semibold uppercase tracking-[0.13em] text-sunset-yellow">
            {m.meetingRoomHeroEyebrow({}, { locale })}
          </p>
          <h1
            className="max-w-5xl text-[clamp(3.4rem,7.25vw,7.875rem)] leading-[0.89] tracking-[-0.065em] text-balance"
            id="meeting-room-heading"
          >
            {m.meetingRoomHeroTitle({}, { locale })}
            <br />
            <span className="text-burned-orange">
              {m.meetingRoomHeroTitleAccent({}, { locale })}
            </span>
          </h1>
          <p className="mt-8 max-w-152 text-lg leading-[1.65] text-silver/82 sm:text-xl">
            {m.meetingRoomHeroIntro({}, { locale })}
          </p>

          <div className="mt-8 flex flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
            <Button
              asChild
              tone="chilean-fire"
              size="2xl"
              shape="rounded"
              caps
              className="group sm:min-w-68"
            >
              <Link href={getMeetingRoomReservationPath(locale)}>
                {m.meetingRoomReservationCta({}, { locale })}
                <ArrowUpRight
                  aria-hidden="true"
                  className="ml-auto size-5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                />
              </Link>
            </Button>
            <Button
              asChild
              variant="ghost"
              tone="inverse"
              size="2xl"
              shape="rounded"
              caps
            >
              <a href="#meeting-room-gallery">
                {m.meetingRoomGalleryCta({}, { locale })}
                <ArrowDown
                  aria-hidden="true"
                  className="size-4 text-burned-orange"
                />
              </a>
            </Button>
          </div>

          <ul
            aria-label={m.meetingRoomFactsLabel({}, { locale })}
            className="mt-10 flex flex-col items-start gap-2 font-mono text-micro uppercase tracking-[0.08em] text-silver/76 sm:flex-row sm:gap-0"
          >
            <li className="sm:pr-4">
              {m.meetingRoomFactCapacity({}, { locale })}
            </li>
            <li className="sm:border-l sm:border-white/22 sm:pl-4">
              {m.meetingRoomFactPrivacy({}, { locale })}
            </li>
          </ul>
        </div>

        <div className="relative mx-auto flex w-full max-w-172 items-center justify-center py-10 lg:py-0">
          <div
            aria-hidden="true"
            className="absolute aspect-square w-[min(88vw,47.5rem)]"
          >
            <span className="absolute inset-0 rounded-full border border-burned-orange/46 after:absolute after:right-[11%] after:top-[13%] after:size-3 after:rounded-full after:bg-burned-orange after:ring-6 after:ring-ember/14" />
            <span className="absolute inset-[10%] rounded-full border border-burned-orange/46" />
            <span className="absolute inset-[20%] rounded-full border border-white/17" />
          </div>

          <figure className="relative z-10 m-0 w-full before:absolute before:-inset-3 before:-z-10 before:rounded-t-arch before:rounded-b-hero before:border before:border-burned-orange/82 max-sm:before:-inset-2">
            <div className="relative aspect-[9/10] overflow-hidden rounded-t-arch-inset rounded-b-card-lg border border-white/25 bg-white/6">
              {image ? (
                <CloudinaryImage
                  alt={image.alt}
                  className="absolute inset-0 size-full object-cover brightness-[0.74] contrast-[1.08] saturate-[0.76]"
                  preload
                  sizes="(min-width: 1024px) 46vw, (min-width: 640px) 75vw, 92vw"
                  size={{ width: "fill", height: "fill" }}
                  source={image.publicId}
                  variant="gallery"
                />
              ) : (
                <div className="grid size-full place-items-center px-8 text-center text-sm text-silver/68">
                  {m.meetingRoomPhotosComingSoon({}, { locale })}
                </div>
              )}
            </div>
            <figcaption className="absolute inset-x-5 bottom-5 flex items-center justify-between rounded-field border border-white/22 bg-navy-blue/82 px-5 py-4 backdrop-blur-md">
              <span className="font-mono text-micro uppercase tracking-[0.1em] text-silver/72">
                {m.meetingRoomHeroModeLabel({}, { locale })}
              </span>
              <strong className="text-xs uppercase tracking-[0.1em] text-sunset-yellow">
                {m.meetingRoomHeroModeValue({}, { locale })}
              </strong>
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}
