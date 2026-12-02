import type * as React from "react";
import { cn } from "@/shared/utils";
import { Input } from "./input";

/** An `Input` for a case-insensitive code, such as a referral code, shown in capitals. */
function CodeInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return (
    <Input
      autoCapitalize="characters"
      className={cn("uppercase", className)}
      {...props}
    />
  );
}

/** A `CodeInput` for a confirmation code typed character by character, set apart from prose. */
function ConfirmationCodeInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return (
    <CodeInput
      className={cn("font-mono tracking-code", className)}
      {...props}
    />
  );
}

export { CodeInput, ConfirmationCodeInput };
