import {
  Coffee,
  MonitorSmartphone,
  Phone,
  UtensilsCrossed,
  Wifi,
} from "lucide-react";
import { type Locale, m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { getLandingPageAmenities } from "../landing-page-amenities";

export function LandingPageAmenitiesSection({ locale }: { locale: Locale }) {
  return (
    <section
      aria-labelledby="landing-amenities-heading"
      className="@container bg-navy-blue text-white"
    >
      <Container className="py-20 sm:py-28">
        <h2
          id="landing-amenities-heading"
          className="text-4xl leading-tight text-balance @max-[18rem]:text-2xl @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:text-5xl"
        >
          {m.landingAmenitiesTitle({}, { locale })}
        </h2>
        <ul className="mt-12 grid grid-cols-1 gap-x-12 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
          {getLandingPageAmenities(locale).map(({ id, title, text }) => {
            const Icon = {
              internet: Wifi,
              workstation: MonitorSmartphone,
              coffee: Coffee,
              food: UtensilsCrossed,
              calls: Phone,
            }[id];

            return (
              <li
                key={id}
                className="min-w-0 border-t border-white/16 pt-6 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word"
              >
                <Icon
                  aria-hidden="true"
                  className="size-6 text-sunset-yellow"
                />
                <h3 className="mt-4 text-2xl leading-tight">{title}</h3>
                <p className="mt-2 leading-7 text-white/72">{text}</p>
              </li>
            );
          })}
        </ul>
      </Container>
    </section>
  );
}
