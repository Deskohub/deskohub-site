import type { PublicPriceListOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { type Locale, m } from "@/features/i18n";
import { getMeetingRoomPrices } from "../meeting-room-prices";

/** What each length of a meeting room booking costs. */
export function MeetingRoomPrices({
  locale,
  offerings,
}: {
  readonly locale: Locale;
  readonly offerings: ReadonlyArray<PublicPriceListOffering>;
}) {
  const prices = getMeetingRoomPrices(offerings, locale);
  if (prices.length === 0) return null;

  return (
    <dl
      aria-label={m.pricingPageTitle({}, { locale })}
      className="mt-8 max-w-xl divide-y divide-white/14 border-y border-white/14"
    >
      {prices.map(({ duration, price, sale }) => (
        <div
          className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-4"
          key={duration}
        >
          <dt className="text-lg first-letter:uppercase">{duration}</dt>
          <dd className="text-xl font-semibold text-sunset-yellow">{price}</dd>
          {sale && (
            <dd className="w-full text-sm leading-6 text-silver/82">{sale}</dd>
          )}
        </div>
      ))}
    </dl>
  );
}
