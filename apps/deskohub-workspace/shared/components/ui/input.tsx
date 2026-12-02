import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/shared/utils";

const inputVariants = cva(
  "flex min-h-12 w-full rounded-field border bg-white px-4 py-3 text-base text-navy-blue outline-none transition placeholder:text-navy-blue/55 focus-visible:ring-2 focus-visible:ring-burned-orange disabled:cursor-not-allowed disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "border-navy-blue/45 focus-visible:border-burned-orange",
        error: "border-burned-orange focus-visible:border-burned-orange",
      },
      /**
       * Room for a control laid over the field's end. `overlay` gives the room
       * back once an `@container/field` ancestor is too narrow and the control
       * moves below; `native-picker` turns Chromium's own picker button into a
       * transparent hit area over that room.
       */
      endControl: {
        none: "",
        overlay: "pe-12 @max-[12rem]/field:px-3",
        "native-picker":
          "relative pe-12 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-y-0 [&::-webkit-calendar-picker-indicator]:end-0 [&::-webkit-calendar-picker-indicator]:m-0 [&::-webkit-calendar-picker-indicator]:h-auto [&::-webkit-calendar-picker-indicator]:w-12 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0",
      },
    },
    defaultVariants: {
      endControl: "none",
      variant: "default",
    },
  }
);

interface InputProps
  extends React.ComponentProps<"input">,
    VariantProps<typeof inputVariants> {
  ref?: React.Ref<HTMLInputElement>;
}

function Input({
  className,
  endControl,
  type,
  variant,
  ref,
  ...props
}: InputProps) {
  return (
    <input
      ref={ref}
      type={type}
      className={cn(inputVariants({ endControl, variant }), className)}
      {...props}
    />
  );
}

export { Input, inputVariants };
