import { type Locale, m } from "@/features/i18n";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";

type CheckoutStatusPageSkeletonProps = {
  readonly locale: Locale;
  readonly presentation?: "page" | "modal";
};

export function CheckoutStatusPageSkeleton({
  locale,
  presentation = "page",
}: CheckoutStatusPageSkeletonProps) {
  return (
    <output
      aria-busy="true"
      aria-label={m.checkoutStatusMetadataTitle({}, { locale })}
      className={
        presentation === "modal"
          ? "block bg-white p-6 text-navy-blue sm:p-10"
          : "block rounded-hero border border-white/55 bg-white/94 p-6 shadow-panel-lg backdrop-blur-sm sm:p-10"
      }
    >
      <div
        aria-hidden="true"
        className="flex flex-col gap-6 sm:flex-row sm:items-start"
      >
        <ShapedSkeleton
          shape="circle"
          tone="halo"
          className="size-16 shrink-0"
        />
        <div className="min-w-0 flex-1 space-y-5">
          <ShapedSkeleton shape="line" tone="accent" className="h-4 w-40" />
          <ShapedSkeleton shape="panel" className="h-12 w-full max-w-lg" />
          <ShapedSkeleton shape="line" className="h-5 w-full max-w-xl" />
          <ShapedSkeleton shape="line" className="h-5 w-3/4" />
        </div>
      </div>
    </output>
  );
}
