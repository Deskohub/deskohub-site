import { Check } from "lucide-react";
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { NavItem } from "@/shared/components/ui/nav-item";
import { cn } from "@/shared/utils";

type CheckoutFlowLayoutProps = {
  readonly activeStepKey?: CheckoutFlowStage;
  /** Where the page sits on the site, above the steps. */
  readonly breadcrumbs?: ReactNode;
  readonly children: ReactNode;
  readonly locale: Locale;
  readonly stepLinks?: Partial<Record<CheckoutStepKey, CheckoutStepLink>>;
  /**
   * Replaces the steps, for a page whose current step changes in place, or
   * `false` for a page outside checkout, such as an invited person's code.
   */
  readonly steps?: ReactNode;
};

type CheckoutStepsProps = {
  /** Left out while the page loads and the step isn't certain yet. */
  readonly activeStepKey?: CheckoutFlowStage;
  readonly label?: string;
  readonly labels?: Partial<Record<CheckoutStepKey, string>>;
  readonly locale: Locale;
  readonly stepLinks?: Partial<Record<CheckoutStepKey, CheckoutStepLink>>;
};

type CheckoutStepLink =
  | ({ readonly navigation?: "client" } & Pick<
      ComponentProps<typeof Link>,
      "href" | "prefetch"
    >)
  | {
      readonly href: string;
      readonly navigation: "document";
    }
  | {
      /** Changes the step in place, without navigating. */
      readonly onSelect: () => void;
    };

const checkoutFlowSteps = [
  { key: "chooseSpace", getLabel: m.checkoutOrderStepChooseSpace },
  { key: "contact", getLabel: m.checkoutOrderStepContact },
  { key: "pay", getLabel: m.checkoutOrderStepPayment },
] as const;

type CheckoutStepKey = (typeof checkoutFlowSteps)[number]["key"];

/** The current step, or `complete` once every step is done. */
type CheckoutFlowStage = CheckoutStepKey | "complete";

export function CheckoutSteps({
  activeStepKey,
  label,
  labels,
  locale,
  stepLinks,
}: CheckoutStepsProps) {
  const activeStepIndex =
    activeStepKey === "complete"
      ? checkoutFlowSteps.length
      : checkoutFlowSteps.findIndex((step) => step.key === activeStepKey);

  return (
    <ol
      className="grid gap-2 sm:grid-cols-3"
      aria-label={label ?? m.checkoutOrderStepsLabel({}, { locale })}
    >
      {checkoutFlowSteps.map((step, index) => {
        const isCurrentStep = step.key === activeStepKey;

        return (
          <li
            key={step.key}
            // A grid stretches a step button to the item's width, as a
            // block-level link already is.
            className="grid min-w-0"
            aria-current={isCurrentStep ? "step" : undefined}
          >
            <CheckoutStepTarget
              link={isCurrentStep ? undefined : stepLinks?.[step.key]}
            >
              <CheckoutStepContent
                isCompleted={index < activeStepIndex}
                isCurrentStep={isCurrentStep}
                label={labels?.[step.key] ?? step.getLabel({}, { locale })}
                locale={locale}
                number={index + 1}
              />
            </CheckoutStepTarget>
          </li>
        );
      })}
    </ol>
  );
}

function CheckoutStepContent({
  isCompleted,
  isCurrentStep,
  label,
  locale,
  number,
}: {
  readonly isCompleted: boolean;
  readonly isCurrentStep: boolean;
  readonly label: string;
  readonly locale: Locale;
  readonly number: number;
}) {
  return (
    <>
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full",
          isCompleted && "bg-aquamarine-green text-aquamarine-ink",
          isCurrentStep && "bg-burned-orange text-white",
          !isCompleted &&
            !isCurrentStep &&
            "border border-white/18 text-white/64"
        )}
      >
        {isCompleted ? <Check aria-hidden="true" className="size-4" /> : number}
      </span>
      <span className={cn("min-w-0", isCurrentStep && "text-white")}>
        {label}
      </span>
      {isCompleted && (
        <span className="sr-only">
          {m.checkoutOrderStepCompleted({}, { locale })}
        </span>
      )}
    </>
  );
}

/**
 * Wraps a step in the control its link asks for: a button that changes the
 * step in place, a document or client navigation link, or plain text.
 */
function CheckoutStepTarget({
  children,
  link,
}: {
  readonly children: ReactNode;
  readonly link: CheckoutStepLink | undefined;
}) {
  if (!link) {
    return (
      <div className="flex h-full min-w-0 items-center gap-3 rounded-2xl border border-white/12 bg-white/7 px-4 py-3 text-sm font-semibold uppercase tracking-[0.14em] text-white/68 lg:gap-2 lg:px-3 lg:text-xs lg:tracking-[0.08em]">
        {children}
      </div>
    );
  }

  if ("onSelect" in link) {
    return (
      <NavItem
        layout="step"
        onClick={link.onSelect}
        tone="translucent"
        type="button"
      >
        {children}
      </NavItem>
    );
  }

  return (
    <NavItem asChild layout="step" tone="translucent">
      {link.navigation === "document" ? (
        <a href={link.href}>{children}</a>
      ) : (
        <Link href={link.href} prefetch={link.prefetch}>
          {children}
        </Link>
      )}
    </NavItem>
  );
}

export function CheckoutFlowLayout({
  activeStepKey,
  breadcrumbs,
  children,
  locale,
  stepLinks,
  steps,
}: CheckoutFlowLayoutProps) {
  return (
    <main className="min-h-dvh overflow-x-clip bg-navy-blue text-white">
      <section className="relative isolate overflow-clip pb-20 pt-[calc(var(--site-header-height)+1rem)] sm:pb-24">
        <div className="absolute left-1/2 top-16 -z-10 h-80 w-3xl -translate-x-1/2 rotate-[-9deg] rounded-full bg-burned-orange/16 blur-3xl" />
        <div className="absolute -right-28 bottom-24 -z-10 size-72 rounded-full bg-aquamarine-green/14 blur-3xl" />

        <Container className="flex flex-col gap-6">
          {breadcrumbs}
          {steps ?? (
            <CheckoutSteps
              activeStepKey={activeStepKey}
              locale={locale}
              stepLinks={stepLinks}
            />
          )}
          {children}
        </Container>
      </section>
    </main>
  );
}
