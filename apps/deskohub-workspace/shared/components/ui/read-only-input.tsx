import type * as React from "react";
import { cn } from "@/shared/utils";
import { Input } from "./input";

/** An `Input` showing a value the person can't change here, such as a sign-in email. */
function ReadOnlyInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return (
    <Input
      aria-readonly="true"
      className={cn("bg-navy-blue/3 text-navy-blue/70", className)}
      readOnly
      {...props}
    />
  );
}

export { ReadOnlyInput };
