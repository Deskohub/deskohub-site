import type { ReactNode } from "react";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { BookingBar } from "../ui/booking-bar";
import { BookingStepLayout } from "../ui/booking-step-layout";

/** Keeps first-read skeletons inside the same scroll and pinned bar as booking content. */
export function BookingStepSkeleton({
  title,
  rateUnit,
  reason,
  children,
}: {
  readonly title: string;
  readonly rateUnit?: string;
  readonly reason?: string;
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
            price: rateUnit
              ? { kind: "loading-rate", unit: rateUnit }
              : { kind: "none" },
          }}
          reason={reason}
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
