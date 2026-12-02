import type * as React from "react";
import { cn } from "@/shared/utils";

/** The look of a dense filter or toolbar control, shared by inputs and selects. */
const compactControlClassName =
  "h-10 w-full rounded-lg border border-navy-blue/15 bg-white px-3 text-sm text-navy-blue outline-none transition focus:border-burned-orange focus:ring-2 focus:ring-burned-orange/15 disabled:cursor-not-allowed disabled:opacity-50";

/** A dense text input for filter bars and toolbars. */
function CompactInput({ className, ...props }: React.ComponentProps<"input">) {
  return <input className={cn(compactControlClassName, className)} {...props} />;
}

export { CompactInput, compactControlClassName };
