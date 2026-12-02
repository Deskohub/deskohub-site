import type * as React from "react";
import { cn } from "@/shared/utils";
import { FormMessage } from "./form";

/**
 * A `FormMessage` in the danger colour at normal weight, for forms whose
 * other errors on the page read the same way, such as the sign-in steps.
 */
function DangerFormMessage({
  className,
  ...props
}: React.ComponentProps<typeof FormMessage>) {
  return (
    <FormMessage
      className={cn("font-normal text-account-danger", className)}
      {...props}
    />
  );
}

export { DangerFormMessage };
