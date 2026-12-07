import type * as React from "react";
import { cn } from "@/shared/utils";
import { type ButtonLoadingProps, NativeButton } from "./button-loading";

type FieldControlButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  ButtonLoadingProps & {
    readonly ref?: React.Ref<HTMLButtonElement>;
  };

/**
 * An icon button laid over the end of an `Input` with `endControl="overlay"`,
 * such as a date field's calendar button. Inside an `@container/field` too
 * narrow for both, it moves below the field as a full-width bordered button.
 */
function FieldControlButton({
  className,
  type = "button",
  ...props
}: FieldControlButtonProps) {
  return (
    <NativeButton
      className={cn(
        "absolute inset-y-1 end-1 flex w-10 cursor-pointer items-center justify-center rounded-field-inner text-burned-orange outline-none transition hover:bg-burned-orange/10 focus-visible:ring-2 focus-visible:ring-burned-orange button-disabled:cursor-not-allowed button-disabled:opacity-50 @max-[12rem]/field:relative @max-[12rem]/field:inset-auto @max-[12rem]/field:h-10 @max-[12rem]/field:w-full @max-[12rem]/field:border @max-[12rem]/field:border-navy-blue/45 @max-[12rem]/field:bg-white",
        className
      )}
      type={type}
      {...props}
    />
  );
}

export { FieldControlButton };
