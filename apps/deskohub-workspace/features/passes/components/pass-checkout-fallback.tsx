import {
  CheckoutFlowLayout,
  CheckoutSteps,
} from "@/features/checkout/components/checkout-flow-layout";
import { type Locale, m } from "@/features/i18n";
import {
  ReservationFormFallback,
  ReservationSkeletonBlock,
  ReservationSubmitFallback,
} from "@/features/reservation/components/reservation-form-fallback";
import { passTiers } from "../pass-offer";

const copy = {
  "entry-pack": {
    title: m.entryPackCheckoutTitle,
    steps: m.entryPackCheckoutSteps,
    choose: m.entryPackCheckoutChoose,
    details: m.entryPackCheckoutDetails,
  },
  unlimited: {
    title: m.unlimitedPassCheckoutTitle,
    steps: m.unlimitedPassCheckoutSteps,
    choose: m.unlimitedPassCheckoutChoose,
    details: m.unlimitedPassCheckoutHolder,
  },
};

/**
 * A pass purchase page while its request loads. It can't be empty: after a
 * link is followed, the router scrolls to the new page's first content. With
 * none, the browser stays at the footer, and the form then opens above it.
 */
export function PassCheckoutFallback({
  kind,
  locale,
}: {
  readonly kind: keyof typeof copy;
  readonly locale: Locale;
}) {
  const { title, steps, choose, details } = copy[kind];
  return (
    <CheckoutFlowLayout
      activeStepKey="chooseSpace"
      locale={locale}
      steps={
        <CheckoutSteps
          activeStepKey="chooseSpace"
          label={steps({}, { locale })}
          labels={{
            chooseSpace: choose({}, { locale }),
            contact: details({}, { locale }),
          }}
          locale={locale}
        />
      }
    >
      <h1 className="text-4xl leading-tight text-balance sm:text-5xl">
        {title({}, { locale })}
      </h1>
      <ReservationFormFallback label={title({}, { locale })}>
        <ReservationSkeletonBlock className="h-4 w-28" />
        {passTiers.map((tier) => (
          <ReservationSkeletonBlock
            className="h-28 w-full rounded-tile"
            key={tier}
          />
        ))}
        <ReservationSubmitFallback />
      </ReservationFormFallback>
    </CheckoutFlowLayout>
  );
}
