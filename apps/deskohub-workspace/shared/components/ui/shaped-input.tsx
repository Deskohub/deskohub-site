import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { Input } from "./input";

const shapedInputVariants = cva("", {
  variants: {
    shape: { field: "", pill: "h-12 rounded-full px-5" },
    lettercase: { asTyped: "", upper: "uppercase" },
    tone: { default: "", muted: "bg-navy-blue/5 text-navy-blue/72" },
  },
  defaultVariants: { shape: "field", lettercase: "asTyped", tone: "default" },
});

type ShapedInputProps = React.ComponentProps<typeof Input> &
  VariantProps<typeof shapedInputVariants>;

/**
 * An `Input` with a pill shape for short codes, upper-case display, or a
 * muted fill for values the person can read but not change.
 */
function ShapedInput({
  className,
  lettercase,
  shape,
  tone,
  ...props
}: ShapedInputProps) {
  return (
    <Input
      className={cn(
        shapedInputVariants({ lettercase, shape, tone }),
        className
      )}
      {...props}
    />
  );
}

export { ShapedInput };
