import Interpolate from "@doist/react-interpolate";
import { Lock } from "lucide-react";
import { type Locale, m } from "@/features/i18n";
import { textLink } from "@/shared/components/ui/text-link";

/** What a day booked with an Entry pack allows, with a link to contact us. */
export function EntryPackBookingRule({ locale }: { readonly locale: Locale }) {
  return (
    <Interpolate
      string={m.coworkEntryPackBookingNotice({}, { locale })}
      mapping={{
        // A new tab keeps the booking or purchase the customer is making.
        contact: (label) => (
          <a
            className={textLink({ tone: "inherit" })}
            href={`/${locale}/contact`}
            rel="noopener"
            target="_blank"
          >
            {label}
          </a>
        ),
      }}
    />
  );
}

export function EntryPackBookingNotice({
  locale,
}: {
  readonly locale: Locale;
}) {
  return (
    <p className="flex flex-wrap items-start gap-x-3 rounded-2xl bg-sunset-yellow/15 px-4 py-3 text-sm leading-6 text-navy-blue">
      <Lock aria-hidden className="mt-1 size-4 shrink-0" />
      {/* With enlarged text on a narrow screen, the text gets the whole row. */}
      <span className="min-w-[min(100%,9rem)] flex-1 wrap-anywhere">
        <EntryPackBookingRule locale={locale} />
      </span>
    </p>
  );
}
