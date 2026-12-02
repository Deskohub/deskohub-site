import { cva } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { Skeleton } from "./skeleton";

const shapedSkeletonClasses = cva("", {
  variants: {
    shape: {
      /** A line of text or a badge. */
      pill: "rounded-full",
      /** A form field. */
      field: "rounded-xl",
      /** A heading or a block of content. */
      block: "rounded-2xl",
    },
    tone: {
      neutral: "",
      /** A primary action, such as a submit button. */
      action: "bg-burned-orange/18",
    },
  },
  defaultVariants: { tone: "neutral" },
});

type ShapedSkeletonProps = React.ComponentProps<typeof Skeleton> & {
  readonly shape: "pill" | "field" | "block";
  readonly tone?: "neutral" | "action";
};

/**
 * A `Skeleton` with the corners of the element it stands in for. Size it
 * through `className`.
 */
function ShapedSkeleton({
  className,
  shape,
  tone,
  ...props
}: ShapedSkeletonProps) {
  return (
    <Skeleton
      className={cn(shapedSkeletonClasses({ shape, tone }), className)}
      {...props}
    />
  );
}

export { ShapedSkeleton };
