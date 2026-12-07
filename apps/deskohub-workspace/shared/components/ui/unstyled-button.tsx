import type * as React from "react";
import { cn } from "@/shared/utils";
import { type ButtonLoadingProps, NativeButton } from "./button-loading";

type UnstyledButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  ButtonLoadingProps & {
    readonly ref?: React.Ref<HTMLButtonElement>;
    /** `round` clips the hit area, and its focus outline, to a circle. */
    readonly shape?: "default" | "round";
    /** `light` draws the focus outline in white for dark backgrounds. */
    readonly focusTone?: "default" | "light";
  };

/**
 * A button with no visual treatment, for hit areas whose look comes from
 * their content, such as carousel dots or image tiles that open a lightbox.
 * Defaults to `type="button"` and keeps a visible focus outline; style the
 * rest through `className`. Use `Button` for anything that reads as an action.
 */
function UnstyledButton({
  className,
  focusTone = "default",
  shape = "default",
  type = "button",
  ...props
}: UnstyledButtonProps) {
  return (
    <NativeButton
      className={cn(
        "cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-burned-orange button-disabled:cursor-not-allowed",
        shape === "round" && "rounded-full",
        focusTone === "light" && "focus-visible:outline-white",
        className
      )}
      type={type}
      {...props}
    />
  );
}

export { UnstyledButton };
