"use client";

import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { fieldTriggerVariants } from "@/shared/components/ui/field-trigger";
import { Label } from "@/shared/components/ui/label";
import { SelectTrigger } from "@/shared/components/ui/select";
import { cn } from "@/shared/utils";

const compactSelectTriggerVariants = cva("", {
  variants: {
    size: {
      sm: "min-h-9 px-3 py-1.5 text-sm",
      xs: "text-xs",
    },
    radius: { field: "", md: "rounded-md", lg: "rounded-lg" },
  },
  defaultVariants: { size: "sm", radius: "md" },
});

type CompactSelectTriggerProps = React.ComponentProps<typeof SelectTrigger> &
  VariantProps<typeof compactSelectTriggerVariants>;

function CompactSelectTrigger({
  className,
  size,
  radius,
  ...props
}: CompactSelectTriggerProps) {
  return (
    <SelectTrigger
      className={cn(compactSelectTriggerVariants({ size, radius }), className)}
      {...props}
    />
  );
}

type CompactFieldTriggerButtonProps =
  React.ButtonHTMLAttributes<HTMLButtonElement> &
    VariantProps<typeof fieldTriggerVariants> & {
      readonly ref?: React.Ref<HTMLButtonElement>;
    };

/** A compact button that opens a picker, matching `CompactSelectTrigger`. */
function CompactFieldTriggerButton({
  className,
  variant,
  type = "button",
  ...props
}: CompactFieldTriggerButtonProps) {
  return (
    <button
      className={cn(
        fieldTriggerVariants({ variant }),
        "min-h-9 justify-between rounded-md px-3 py-1.5 text-sm",
        className
      )}
      type={type}
      {...props}
    />
  );
}

const compactLabelVariants = cva("", {
  variants: {
    tone: {
      default: "text-navy-blue text-xs",
      muted: "text-navy-blue/70 text-xs",
      code: "truncate font-mono font-normal text-(length:--text-code)",
    },
  },
  defaultVariants: { tone: "default" },
});

type CompactLabelProps = React.ComponentProps<typeof Label> &
  VariantProps<typeof compactLabelVariants>;

function CompactLabel({ className, tone, ...props }: CompactLabelProps) {
  return (
    <Label
      className={cn(compactLabelVariants({ tone }), className)}
      {...props}
    />
  );
}

type CompactCheckboxProps = Omit<React.ComponentProps<"input">, "type">;

/** A small native checkbox for dense option lists. */
function CompactCheckbox({ className, ...props }: CompactCheckboxProps) {
  return (
    <input
      className={cn("size-3.5 accent-[var(--brand-burned-orange)]", className)}
      type="checkbox"
      {...props}
    />
  );
}

type LinkRowButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly ref?: React.Ref<HTMLButtonElement>;
};

/** A full-width row in a list of links, such as a list of problems to visit. */
function LinkRowButton({
  className,
  type = "button",
  ...props
}: LinkRowButtonProps) {
  return (
    <button
      className={cn(
        "w-full rounded px-2 py-1 text-left text-burned-orange-ink text-sm underline-offset-2 hover:bg-burned-orange/5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange disabled:no-underline",
        className
      )}
      type={type}
      {...props}
    />
  );
}

export {
  CompactCheckbox,
  CompactFieldTriggerButton,
  CompactLabel,
  CompactSelectTrigger,
  LinkRowButton,
};
