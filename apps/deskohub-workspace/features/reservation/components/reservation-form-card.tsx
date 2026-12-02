import type { ReactNode } from "react";
import { cn } from "@/shared/utils";

type ReservationFormCardProps = {
  readonly ariaLabel?: string;
  readonly busy?: boolean;
  readonly children: ReactNode;
  readonly sale?: ReactNode;
};

export function ReservationFormCard({
  ariaLabel,
  busy,
  children,
  sale,
}: ReservationFormCardProps) {
  return (
    // A plain surface rather than PanelCard: the sale state adds a glowing
    // border and ring that no card variant carries. A labelled section is a
    // region landmark.
    <section
      aria-busy={busy}
      aria-label={ariaLabel}
      className={cn(
        "relative overflow-hidden rounded-4xl border border-white/55 bg-white/94 text-navy-blue shadow-panel-lg backdrop-blur-sm",
        sale &&
          "glow-border glow-border-sale-border glow-border-count-1 glow-border-duration-5000 border-sale-border/60 ring-4 ring-sale-ring/10"
      )}
      data-reservation-sale={sale ? "active" : undefined}
    >
      <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-linear-to-r from-transparent via-sunset-yellow/80 to-transparent" />
      {sale}
      <div className="p-6">{children}</div>
    </section>
  );
}
