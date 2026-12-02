import type { ReactNode } from "react";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import { ReservationFormCard } from "./reservation-form-card";

type ReservationFormFallbackProps = {
  /** The loading skeleton, hidden from assistive technology. */
  readonly children: ReactNode;
  readonly label: string;
  /**
   * Static copy the form will show, above the skeleton and readable while
   * the form loads, including without JavaScript.
   */
  readonly overview?: ReactNode;
};

export function ReservationFormFallback({
  children,
  label,
  overview,
}: ReservationFormFallbackProps) {
  return (
    <ReservationFormCard ariaLabel={label} busy>
      <div className="space-y-7">
        {overview}
        <div aria-hidden="true" className="space-y-7">
          {children}
        </div>
      </div>
    </ReservationFormCard>
  );
}

export function ReservationCustomerFieldsFallback() {
  return (
    <>
      <div className="grid gap-5 md:grid-cols-2">
        <ReservationSkeletonField />
        <ReservationSkeletonField />
      </div>
      <ReservationSkeletonField />
      <ReservationSkeletonBlock className="h-34 w-full rounded-field" />
    </>
  );
}

export function ReservationSubmitFallback() {
  return (
    <ReservationSkeletonBlock className="h-13 w-full rounded-full bg-burned-orange/18" />
  );
}

export function ReservationSkeletonField() {
  return (
    <div className="space-y-2">
      <ReservationSkeletonBlock className="h-4 w-28" />
      <ReservationSkeletonBlock className="h-13 w-full rounded-field" />
    </div>
  );
}

export function ReservationSkeletonBlock({
  className,
}: {
  readonly className: string;
}) {
  return <ShapedSkeleton className={className} shape="line" tone="raised" />;
}
