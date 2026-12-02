import type * as React from "react";
import { cn } from "@/shared/utils";
import { SelectTrigger } from "./select";

/** A `SelectTrigger` on a muted rounded field, for settings pickers inside account panels. */
function SoftSelectTrigger({
  className,
  ...props
}: React.ComponentProps<typeof SelectTrigger>) {
  return (
    <SelectTrigger
      className={cn(
        "min-h-11 w-full rounded-2xl border border-field-border bg-surface-muted px-3 py-2 text-base text-ink-quiet outline-none focus-visible:ring-2 focus-visible:ring-burned-orange",
        className
      )}
      {...props}
    />
  );
}

export { SoftSelectTrigger };
