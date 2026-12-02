"use client";

import { type Locale, m } from "@/features/i18n";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import {
  CheckoutPayCard,
  CheckoutPayConsent,
  CheckoutPayProviderHandoff,
  CheckoutPaySubmitButton,
} from "./checkout-pay-page-card";
import {
  CheckoutSummarySection,
  CheckoutSummarySections,
} from "./checkout-summary-section";

export function CheckoutPayPageSkeleton({
  locale,
}: {
  readonly locale: Locale;
}) {
  return (
    <CheckoutPayCard
      aria-busy="true"
      aria-label={m.checkoutPaymentRetryPending({}, { locale })}
      aria-live="polite"
      role="status"
      title={m.checkoutPayTitle({}, { locale })}
    >
      <CheckoutPaySummarySkeleton locale={locale} />
      <CheckoutPayProviderHandoff locale={locale} />
      <CheckoutPayConsent
        disabled
        id="checkout-pay-skeleton-legal-consent"
        locale={locale}
        variant="pay"
      />
      <CheckoutPaySubmitButton disabled locale={locale} variant="pay" />
    </CheckoutPayCard>
  );
}

function CheckoutPaySummarySkeleton({ locale }: { readonly locale: Locale }) {
  return (
    <CheckoutSummarySections>
      <CheckoutSummarySection locale={locale} sectionKey="order">
        <ShapedSkeleton
          aria-hidden="true"
          shape="line"
          className="h-4 w-full"
        />
        <ShapedSkeleton
          aria-hidden="true"
          shape="line"
          className="h-4 w-11/12"
        />
        <ShapedSkeleton aria-hidden="true" shape="line" className="h-4 w-4/5" />
      </CheckoutSummarySection>

      <CheckoutSummarySection locale={locale} sectionKey="total">
        <div className="flex items-start justify-between gap-4">
          <ShapedSkeleton
            aria-hidden="true"
            shape="line"
            className="h-4 w-32"
          />
          <ShapedSkeleton
            aria-hidden="true"
            shape="line"
            className="h-4 w-24"
          />
        </div>
      </CheckoutSummarySection>
    </CheckoutSummarySections>
  );
}
