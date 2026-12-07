import type * as React from "react";
import { cn } from "@/shared/utils";
import { UnstyledButton } from "./unstyled-button";

type CopyTextButtonProps = React.ComponentProps<typeof UnstyledButton>;

/**
 * Prominent text, such as an address, that copies itself when pressed. Its
 * focus ring hugs the text with rounded corners.
 */
function CopyTextButton({ className, ...props }: CopyTextButtonProps) {
  return (
    <UnstyledButton
      className={cn(
        "text-balance text-center text-lg font-semibold text-navy-blue focus-visible:rounded-md focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-burned-orange sm:text-xl",
        className
      )}
      {...props}
    />
  );
}

export { CopyTextButton };
