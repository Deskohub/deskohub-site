import { type ComponentProps, type ReactNode, Suspense } from "react";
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
import { cn } from "@/shared/utils";
import {
  type PassCheckoutAddress,
  type PassCheckoutStage,
  passCheckoutStages,
  readPassCheckoutStage,
} from "./pass-checkout-stage";
import { PassCheckoutStageScript } from "./pass-checkout-stage-script";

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

type PassCheckoutPage = {
  readonly kind: keyof typeof copy;
  readonly locale: Locale;
};

/** One placeholder per part of the loaded form, as tall as that part. */
const shapes = {
  "entry-pack": {
    choose: [
      "h-27 sm:h-30",
      "h-26 sm:h-12",
      "h-34.5 sm:h-31.5",
      "h-34.5 sm:h-31.5",
      "h-34.5 sm:h-31.5",
      "h-16.5 sm:h-11.5",
      "h-18 sm:h-10",
    ],
    details: ["h-54.5 sm:h-28.5", "h-47.5 sm:h-36.5", "h-6", "h-17 sm:h-8"],
    pay: ["h-9 w-1/2", "h-89 sm:h-60", "h-18.5", "h-18 sm:h-6", "h-38 sm:h-20"],
  },
  unlimited: {
    choose: [
      "h-72.5 lg:h-26",
      "h-72.5 lg:h-26",
      "h-72.5 lg:h-26",
      "h-72 lg:h-77",
      "h-35 lg:hidden",
    ],
    details: ["h-61.5 sm:h-28.5", "h-47.5 sm:h-36.5", "h-6", "h-17 sm:h-8"],
    pay: ["h-9 w-1/2", "h-54 sm:h-50", "h-18.5", "h-18 sm:h-6", "h-86 sm:h-26"],
  },
} as const satisfies Record<
  keyof typeof copy,
  Record<PassCheckoutStage, readonly string[]>
>;

/**
 * A pass purchase page while its request loads. It can't be empty: after a
 * link is followed, the router scrolls to the new page's first content. With
 * none, the browser stays at the footer, and the form then opens above it.
 * It marks no step as current, because the stage only sets its size. Without a
 * `stage`, which a prerender doesn't know, the browser picks it.
 */
function PassCheckoutFallback({
  kind,
  locale,
  stage,
}: PassCheckoutPage & { readonly stage?: PassCheckoutStage }) {
  const { steps, choose, details } = copy[kind];
  return (
    <CheckoutFlowLayout
      locale={locale}
      steps={
        <CheckoutSteps
          label={steps({}, { locale })}
          labels={{
            chooseSpace: choose({}, { locale }),
            contact: details({}, { locale }),
          }}
          locale={locale}
        />
      }
    >
      {stage ? (
        <PassCheckoutStageFallback kind={kind} locale={locale} stage={stage} />
      ) : (
        <>
          {passCheckoutStages.map((each) => (
            <div
              className="contents"
              data-pass-stage={each}
              hidden={each !== "choose"}
              key={each}
            >
              <PassCheckoutStageFallback
                kind={kind}
                locale={locale}
                stage={each}
              />
            </div>
          ))}
          <PassCheckoutStageScript />
        </>
      )}
    </CheckoutFlowLayout>
  );
}

function PassCheckoutStageFallback({
  kind,
  locale,
  stage,
}: PassCheckoutPage & { readonly stage: PassCheckoutStage }) {
  const title = copy[kind].title({}, { locale });
  return (
    <>
      {stage !== "pay" && (
        <h1 className="text-4xl leading-tight text-balance sm:text-5xl">
          {title}
        </h1>
      )}
      <ReservationFormFallback label={title}>
        {shapes[kind][stage].map((shape, index) => (
          <ReservationSkeletonBlock
            className={cn("w-full rounded-tile", shape)}
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
            key={index}
          />
        ))}
        <ReservationSubmitFallback />
      </ReservationFormFallback>
    </>
  );
}

/** Shows the placeholder, as tall as the opened step, until `children` load. */
export function PassCheckoutBoundary({
  children,
  searchParams,
  ...page
}: PassCheckoutPage & {
  readonly children: ReactNode;
  readonly searchParams: Promise<PassCheckoutAddress>;
}) {
  return (
    <Suspense fallback={<PassCheckoutFallback {...page} />}>
      <PassCheckoutContent {...page} searchParams={searchParams}>
        {children}
      </PassCheckoutContent>
    </Suspense>
  );
}

async function PassCheckoutContent({
  children,
  searchParams,
  ...page
}: ComponentProps<typeof PassCheckoutBoundary>) {
  const stage = readPassCheckoutStage(await searchParams);
  return (
    <Suspense fallback={<PassCheckoutFallback {...page} stage={stage} />}>
      {children}
    </Suspense>
  );
}
