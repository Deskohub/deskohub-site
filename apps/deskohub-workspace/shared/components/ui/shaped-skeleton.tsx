import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { Skeleton } from "./skeleton";

const shapedSkeletonVariants = cva("", {
  variants: {
    shape: {
      block: "",
      line: "rounded-full",
      circle: "rounded-full",
      panel: "rounded-2xl",
      field: "rounded-field",
      control: "rounded-xl",
    },
    tone: {
      neutral: "",
      raised: "inset-shadow-highlight",
      accent: "bg-burned-orange/18",
      success: "bg-aquamarine-green/14 ring-8 ring-aquamarine-green/8",
      halo: "ring-8 ring-navy-blue/6",
    },
  },
  defaultVariants: { shape: "block", tone: "neutral" },
});

interface ShapedSkeletonProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof shapedSkeletonVariants> {
  ref?: React.Ref<HTMLDivElement>;
}

/**
 * A `Skeleton` whose corners and fill come from props: `line` for text rows,
 * `panel` for headings and cards, `field` for form controls. Size it with
 * `className`.
 */
function ShapedSkeleton({
  className,
  shape,
  tone,
  ...props
}: ShapedSkeletonProps) {
  return (
    <Skeleton
      className={cn(shapedSkeletonVariants({ shape, tone }), className)}
      {...props}
    />
  );
}

export { ShapedSkeleton };
