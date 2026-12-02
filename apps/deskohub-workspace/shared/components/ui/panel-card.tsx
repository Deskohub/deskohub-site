import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/shared/utils";

// A frosted card that stands alone on a page background: sign-in results,
// account notices and checkout states.
const panelCardVariants = cva("border bg-white/94", {
  variants: {
    size: {
      compact: "rounded-3xl border-white/70 bg-white/92 shadow-panel",
      default: "rounded-3xl border-white/70 shadow-panel-md",
      frosted:
        "relative overflow-hidden rounded-4xl border-white/50 bg-white/92 shadow-panel-frosted backdrop-blur-sm",
      hero: "relative overflow-hidden rounded-4xl border-white/55 text-navy-blue shadow-panel-lg backdrop-blur-sm",
    },
    padding: {
      none: "",
      default: "p-8 sm:p-10",
    },
  },
  defaultVariants: { size: "default", padding: "none" },
});

interface PanelCardProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof panelCardVariants> {
  ref?: React.Ref<HTMLDivElement>;
}

function PanelCard({
  className,
  size,
  padding,
  ref,
  ...props
}: PanelCardProps) {
  return (
    <div
      ref={ref}
      data-slot="panel-card"
      className={cn(panelCardVariants({ size, padding }), className)}
      {...props}
    />
  );
}

export { PanelCard };
