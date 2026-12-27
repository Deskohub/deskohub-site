import type { CustomerBookingOfferings } from "@deskohub/workspace-customer-api";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import type { ReactElement, ReactNode } from "react";
import { useAppLocale } from "../../i18n/locale-context";
import { bookingOfferingsAtom } from "../data/booking-queries";
import { bookingReadOf } from "./booking-family-view";
import { BookingReadView } from "./booking-read-view";

/**
 * The booking catalog in the app's language, read only once the screen
 * renders it, so an account the gate turns away spends no catalog read.
 */
export function BookingOfferingsView({
  loading,
  failedTitle,
  withoutCatalog,
  children,
}: {
  /** The first load's placeholder in the screen's layout; required while the first read is pending. */
  readonly loading: ReactElement;
  /** What a first load that failed names as not loaded, over its cause. */
  readonly failedTitle?: string;
  /** What the screen still offers under a first load that failed. */
  readonly withoutCatalog?: ReactNode;
  readonly children: (catalog: CustomerBookingOfferings) => ReactNode;
}) {
  const locale = useAppLocale();
  const offerings = useAtomValue(bookingOfferingsAtom(locale));
  const refresh = useAtomRefresh(bookingOfferingsAtom(locale));
  const read = bookingReadOf(offerings);
  return (
    <>
      <BookingReadView
        read={read}
        onRetry={refresh}
        loading={loading}
        failedTitle={failedTitle}
      >
        {children}
      </BookingReadView>
      {read.kind === "failed" && Option.isNone(read.value) && withoutCatalog}
    </>
  );
}
