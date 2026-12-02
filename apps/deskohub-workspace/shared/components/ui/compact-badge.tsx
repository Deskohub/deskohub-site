import { cva } from "class-variance-authority";
import type * as React from "react";
import { Badge } from "@/shared/components/ui/badge";
import { cn } from "@/shared/utils";

/** Class names that shrink a `Badge` to sit inside a tab or a dense row. */
const compactBadgeVariants = cva(
  "px-1.5 py-0 text-(length:--text-badge-compact)"
);

/** A `Badge` small enough to sit inside a tab or a dense row. */
function CompactBadge({
  className,
  ...props
}: React.ComponentProps<typeof Badge>) {
  return <Badge className={cn(compactBadgeVariants(), className)} {...props} />;
}

export { CompactBadge };
