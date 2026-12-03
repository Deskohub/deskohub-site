"use client";

import * as SelectPrimitive from "@radix-ui/react-select";
import { cva, type VariantProps } from "class-variance-authority";
import { ChevronDown } from "lucide-react";
import type * as React from "react";
import { fieldTriggerVariants } from "@/shared/components/ui/field-trigger";
import { Input } from "@/shared/components/ui/input";
import { cn } from "@/shared/utils";
import {
  type ButtonLoadingProps,
  buttonLoadingProps,
  NativeButton,
} from "./button-loading";

/**
 * Class names for a dense field trigger that sits inline in a sentence of
 * controls, such as an audience condition. `field` keeps the field border;
 * `label` reads as an uppercase label until hovered.
 */
const compactFieldTriggerVariants = cva("", {
  variants: {
    tone: {
      field: "min-h-9 w-auto rounded-md px-3 py-1.5 text-sm",
      toolbar: "h-8 min-h-8 w-auto rounded-md px-2.5 py-1 text-sm",
      /** Full field size and width with small text, for a row's settings. */
      dense: "text-xs",
      label:
        "h-7 min-h-7 w-auto gap-1 rounded-md border-transparent bg-transparent px-1.5 py-0 font-semibold text-(length:--text-eyebrow) text-navy-blue/65 uppercase tracking-eyebrow hover:border-navy-blue/20",
    },
  },
  defaultVariants: {
    tone: "field",
  },
});

/** Corner overrides for a compact trigger: `lg` for settings panels. */
const compactFieldTriggerRadiusVariants = cva("", {
  variants: { radius: { default: "", lg: "rounded-lg" } },
  defaultVariants: { radius: "default" },
});

type CompactFieldTriggerVariants = VariantProps<typeof fieldTriggerVariants> &
  VariantProps<typeof compactFieldTriggerVariants> &
  VariantProps<typeof compactFieldTriggerRadiusVariants>;

function compactFieldTriggerClassName({
  variant,
  tone,
  radius,
}: CompactFieldTriggerVariants) {
  return cn(
    fieldTriggerVariants({ variant }),
    compactFieldTriggerVariants({ tone }),
    compactFieldTriggerRadiusVariants({ radius })
  );
}

interface CompactSelectTriggerProps
  extends React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>,
    CompactFieldTriggerVariants,
    ButtonLoadingProps {
  ref?: React.Ref<React.ComponentRef<typeof SelectPrimitive.Trigger>>;
}

/** A `SelectTrigger` at inline-control density. */
function CompactSelectTrigger({
  "aria-busy": busy,
  disabled,
  loading,
  className,
  children,
  variant,
  tone,
  radius,
  ref,
  ...props
}: CompactSelectTriggerProps) {
  return (
    <SelectPrimitive.Trigger
      ref={ref}
      data-slot="select-trigger"
      {...props}
      {...buttonLoadingProps({
        "aria-busy": busy,
        disabled,
        loading,
        className: cn(
          compactFieldTriggerClassName({ variant, tone, radius }),
          "justify-between [&>span]:min-w-0 [&>span]:truncate",
          className
        ),
        children: (
          <>
            {children}
            <SelectPrimitive.Icon asChild>
              <ChevronDown className="size-4 shrink-0 text-navy-blue/60" />
            </SelectPrimitive.Icon>
          </>
        ),
      })}
    />
  );
}

interface CompactPickerTriggerProps
  extends React.ComponentPropsWithRef<"button">,
    ButtonLoadingProps,
    CompactFieldTriggerVariants,
    ButtonLoadingProps {}

/** A button that opens a searchable picker, at inline-control density. */
function CompactPickerTrigger({
  className,
  variant,
  tone,
  radius,
  type = "button",
  ...props
}: CompactPickerTriggerProps) {
  return (
    <NativeButton
      type={type}
      className={cn(
        compactFieldTriggerClassName({ variant, tone, radius }),
        "justify-between",
        className
      )}
      {...props}
    />
  );
}

/** Class names for an `Input` at inline-control or toolbar density. */
const compactInputVariants = cva("text-sm", {
  variants: {
    tone: {
      field: "h-9 min-h-9 px-3 py-1.5",
      toolbar: "h-8 min-h-8 px-2 py-1",
    },
    radius: { md: "rounded-md", lg: "rounded-lg" },
    font: { sans: "", mono: "font-mono" },
  },
  defaultVariants: {
    tone: "field",
    radius: "md",
    font: "sans",
  },
});

interface CompactInputProps
  extends React.ComponentProps<typeof Input>,
    VariantProps<typeof compactInputVariants> {}

/** An `Input` at inline-control or toolbar density. */
function CompactInput({
  className,
  tone,
  radius,
  font,
  ...props
}: CompactInputProps) {
  return (
    <Input
      className={cn(compactInputVariants({ tone, radius, font }), className)}
      {...props}
    />
  );
}

export { CompactInput, CompactPickerTrigger, CompactSelectTrigger };
