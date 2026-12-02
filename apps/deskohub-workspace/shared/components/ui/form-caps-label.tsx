"use client";

import type * as React from "react";
import { cn } from "@/shared/utils";
import { FormLabel } from "./form";

/** A `FormLabel` set in small spaced capitals, for booking form fields. */
function FormCapsLabel({
  className,
  ...props
}: React.ComponentProps<typeof FormLabel>) {
  return (
    <FormLabel
      className={cn(
        "text-sm font-semibold uppercase tracking-[0.14em] text-navy-blue/72",
        className
      )}
      {...props}
    />
  );
}

export { FormCapsLabel };
