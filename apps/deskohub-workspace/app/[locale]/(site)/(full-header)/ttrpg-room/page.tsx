import Interpolate from "@doist/react-interpolate";
import Link from "next/link";
import { connection } from "next/server";
import { type ReactNode, Suspense } from "react";
import { loadVenuePhotos } from "@/features/gallery/backend/load-venue-photos.server";
import { RoomImageCarousel } from "@/features/gallery/components/room-image-carousel";
import { type Locale, m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { publicPageMetadata } from "@/features/public-pages/backend/public-page-route.server";
import { MeetingRoomNote } from "@/features/ttrpg-room/components/meeting-room-note";
import { getTtrpgRoom } from "@/features/ttrpg-room/ttrpg-room";
import { Container } from "@/shared/components/container";
import { Button } from "@/shared/components/ui/button";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { textLink } from "@/shared/components/ui/text-link";

export const instant = true;

export const generateMetadata = publicPageMetadata("/ttrpg-room");

export function TtrpgRoomPage({
  locale,
  carousel,
}: {
  locale: Locale;
  carousel: ReactNode;
}) {
  const room = getTtrpgRoom(locale);

  return (
    <main className="min-h-[calc(100dvh-var(--site-header-height))] overflow-x-clip bg-page-warm pt-[calc(var(--site-header-height)+2.5rem)] text-navy-blue sm:pt-[calc(var(--site-header-height)+4rem)]">
      <Container className="pb-16 sm:pb-24">
        <h1 className="max-w-4xl text-5xl leading-[0.96] text-balance sm:text-7xl">
          {m.ttrpgRoomHeroTitle({}, { locale })}
        </h1>
        <p className="mt-8 max-w-3xl text-lg leading-8 text-navy-blue/74 sm:text-xl">
          {m.ttrpgRoomHeroLead({}, { locale })}
        </p>

        <section className="@container mt-14 grid grid-cols-1 items-center border-y border-navy-blue/18 py-10 md:grid-cols-2 md:gap-10 lg:gap-16">
          <div className="min-w-0">{carousel}</div>
          <div className="min-w-0 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
            <p className="text-sm font-semibold tracking-[0.16em] text-burned-orange uppercase">
              {room.eyebrow}
            </p>
            <h2 className="mt-4 text-4xl leading-tight text-balance @max-[18rem]:text-2xl sm:text-5xl md:text-4xl lg:text-5xl">
              {room.title}
            </h2>
            <p className="mt-5 text-2xl text-navy-blue/74">{room.seats}</p>
            <p className="mt-4 max-w-xl leading-7 text-navy-blue/74">
              {room.description}
            </p>
            <p className="mt-4 leading-7 text-navy-blue/74">
              <Interpolate
                string={m.ttrpgRoomPricingNote({}, { locale })}
                mapping={{
                  pricing: (content) => (
                    <Link href={`/${locale}/pricing`} className={textLink()}>
                      {content}
                    </Link>
                  ),
                }}
              />
            </p>
            <Button asChild size="lg" caps wrap className="mt-8">
              <Link href={room.href}>{room.cta}</Link>
            </Button>
          </div>
        </section>

        <section
          aria-labelledby="ttrpg-room-sessions-heading"
          className="mt-16 grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-16"
        >
          <h2
            id="ttrpg-room-sessions-heading"
            className="text-4xl leading-tight text-balance sm:text-5xl"
          >
            {m.ttrpgRoomGalleryTitle({}, { locale })}
          </h2>
          <div className="space-y-5 text-lg leading-8 text-navy-blue/74">
            <p>{m.ttrpgRoomGalleryText({}, { locale })}</p>
            <p>
              {m.ttrpgRoomBookingNote({}, { locale })}{" "}
              <Link href={`/${locale}/contact`} className={textLink()}>
                {m.ttrpgRoomBookingNoteLink({}, { locale })}
              </Link>
            </p>
            <Suspense fallback={null}>
              <MeetingRoomNote locale={locale} />
            </Suspense>
          </div>
        </section>
      </Container>
    </main>
  );
}

export default async function LocalizedTtrpgRoomPage() {
  return runWithRequestLocale((locale) => (
    <TtrpgRoomPage
      locale={locale}
      carousel={<RoomCarousel locale={locale} />}
    />
  ));
}

function RoomCarousel({ locale }: { locale: Locale }) {
  const label = m.ttrpgRoomCarouselOpen(
    { roomTitle: getTtrpgRoom(locale).title },
    { locale }
  );

  return (
    <Suspense fallback={<RoomCarouselFallback label={label} />}>
      <RoomCarouselContent label={label} locale={locale} />
    </Suspense>
  );
}

async function RoomCarouselContent({
  label,
  locale,
}: {
  label: string;
  locale: Locale;
}) {
  await connection();
  const images = await loadVenuePhotos("ttrpg-room-workspace", locale);

  return (
    <RoomImageCarousel
      emptyText={m.ttrpgRoomPhotosComingSoon({}, { locale })}
      images={images}
      openLabel={label}
    />
  );
}

export function RoomCarouselFallback({ label }: { label: string }) {
  return (
    <section aria-busy="true" aria-label={label} className="mb-7 space-y-3">
      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-site-panel bg-linear-to-br from-navy-blue via-navy-blue/88 to-burned-orange/42">
        <Skeleton className="absolute inset-0" />
      </div>
      <div
        aria-hidden="true"
        className="flex min-h-10 items-center justify-center"
      >
        <div className="h-2 w-14 overflow-hidden rounded-full bg-navy-blue/8">
          <Skeleton className="size-full" />
        </div>
      </div>
    </section>
  );
}
