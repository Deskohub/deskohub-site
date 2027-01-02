import type { Locale } from "@/features/i18n";
import { ReservationSubmitSection } from "@/features/reservation/components/reservation-submit-section";
import { useClientReady } from "@/shared/browser/use-client-ready";

export function PassCheckoutContinue({
  locale,
  pending = false,
  disabled = false,
}: {
  readonly locale: Locale;
  readonly pending?: boolean;
  readonly disabled?: boolean;
}) {
  // Only scripts can continue the purchase.
  const isReady = useClientReady();
  return (
    <ReservationSubmitSection
      continues
      disabled={!isReady || pending || disabled}
      isAvailabilityLoading={false}
      isPriceLoading={false}
      locale={locale}
      onRetryPrice={() => {}}
      priceError={false}
      retryingPrice={false}
    />
  );
}
