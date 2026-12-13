import type { ReactNode } from "react";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { BookingBar } from "../ui/booking-bar";
import { BookingStepLayout } from "../ui/booking-step-layout";

export interface PendingBookingBar {
  readonly title: string;
  readonly rate?: { readonly unit?: string; readonly itemized?: boolean };
  readonly reason?: string;
}

/** Keep the same footer through the account and catalog reads. */
export function BookingStepSkeleton({
  title,
  rate,
  reason,
  loading = true,
  children,
}: PendingBookingBar & {
  readonly loading?: boolean;
  readonly children: ReactNode;
}) {
  const locale = useAppLocale();
  return (
    <BookingStepLayout
      step="choose"
      locale={locale}
      bar={
        <BookingBar
          locale={locale}
          summary={{
            title,
            price:
              loading && rate
                ? { kind: "loading-rate", ...rate }
                : { kind: "none" },
          }}
          reason={loading ? reason : undefined}
          action={{
            label: m.booking_continue({}, { locale }),
            onPress: () => undefined,
            disabled: true,
          }}
        />
      }
    >
      {children}
    </BookingStepLayout>
  );
}
