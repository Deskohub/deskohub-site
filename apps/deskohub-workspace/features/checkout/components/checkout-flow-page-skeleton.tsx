import type { Locale } from "@/features/i18n";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import { CheckoutFlowLayout } from "./checkout-flow-layout";

export function CheckoutFlowPageSkeleton({
  label,
  locale,
}: {
  readonly label: string;
  readonly locale: Locale;
}) {
  return (
    <CheckoutFlowLayout activeStepKey="complete" locale={locale}>
      <output
        aria-busy="true"
        aria-label={label}
        className="block rounded-hero border border-white/55 bg-white/94 p-6 shadow-panel-lg backdrop-blur-sm sm:p-10"
      >
        <div
          aria-hidden="true"
          className="flex flex-col gap-6 sm:flex-row sm:items-start"
        >
          <ShapedSkeleton
            shape="circle"
            tone="success"
            className="size-16 shrink-0"
          />
          <div className="min-w-0 flex-1 space-y-5">
            <ShapedSkeleton shape="panel" className="h-12 w-full max-w-lg" />
            <ShapedSkeleton shape="line" className="h-5 w-full max-w-xl" />
            <ShapedSkeleton shape="line" className="h-5 w-3/4" />
          </div>
        </div>
      </output>
    </CheckoutFlowLayout>
  );
}
