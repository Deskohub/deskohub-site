import { CheckoutFlowLayout } from "@/features/checkout/components/checkout-flow-layout";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { CardContent } from "@/shared/components/ui/card";
import { PanelCard } from "@/shared/components/ui/panel-card";

/**
 * An outage hides whether the order can still be paid: nothing can be paid
 * here, and the same link can be tried again.
 */
export function CheckoutPayUnconfirmed({
  locale,
  retryPath,
}: {
  readonly locale: Locale;
  readonly retryPath: string;
}) {
  return (
    <CheckoutFlowLayout activeStepKey="pay" locale={locale}>
      <PanelCard size="hero">
        <div className="space-y-3 p-6">
          <h1 className="text-3xl text-navy-blue sm:text-hero-title">
            {m.checkoutPayUnconfirmedTitle({}, { locale })}
          </h1>
          <p className="max-w-2xl text-lg text-navy-blue">
            {m.checkoutPayUnconfirmedText({}, { locale })}
          </p>
        </div>
        <CardContent>
          <Button asChild size="xl" caps fullWidth>
            <a href={retryPath}>{m.checkoutStatusTryAgain({}, { locale })}</a>
          </Button>
        </CardContent>
      </PanelCard>
    </CheckoutFlowLayout>
  );
}
