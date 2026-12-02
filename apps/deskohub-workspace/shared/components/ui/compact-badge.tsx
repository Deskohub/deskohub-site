import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { Badge } from "@/shared/components/ui/badge";
import { cn } from "@/shared/utils";

/** Class names that shrink a `Badge` to sit inside a tab or a dense row. */
const compactBadgeVariants = cva("px-1.5 py-0 text-(length:--text-admin-2xs)", {
  variants: { font: { sans: "", mono: "font-mono" } },
  defaultVariants: { font: "sans" },
});

/** A `Badge` small enough to sit inside a tab or a dense row. */
function CompactBadge({
  className,
  font,
  ...props
}: React.ComponentProps<typeof Badge> &
  VariantProps<typeof compactBadgeVariants>) {
  return (
    <Badge
      className={cn(compactBadgeVariants({ font }), className)}
      {...props}
    />
  );
}

export { CompactBadge };
