"use client";

import { type Locale, m } from "@/features/i18n";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { Button } from "@/shared/components/ui/button";

export function CheckoutDiscountCodeSubmitButton({
  loading,
  locale,
  pending,
}: {
  readonly loading?: boolean;
  readonly locale: Locale;
  readonly pending: boolean;
}) {
  // Only the page's scripts keep a second press from sending the code again.
  const isReady = useClientReady();
  return (
    <Button
      disabled={!isReady}
      loading={loading}
      size="lg"
      caps
      pending={pending}
      type="submit"
    >
      {pending
        ? m.checkoutDiscountCodeApplying({}, { locale })
        : m.checkoutDiscountCodeApply({}, { locale })}
    </Button>
  );
}
