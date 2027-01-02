"use client";

import type { ComponentProps, ReactNode } from "react";
import type { FieldValues } from "react-hook-form";
import {
  DateInput,
  type DateInputProps,
} from "@/shared/components/date-time/date-input";
import {
  type EarlyEntryProps,
  useEarlyEntries,
} from "@/shared/components/page-form";
import {
  FilterInput,
  filterControlClassName,
} from "@/shared/components/ui/filter-input";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { cn } from "@/shared/utils";
import {
  type AdministrationHref,
  localizeAdministrationHref,
} from "./administration-href";

const fieldLabelClassName = "text-xs font-semibold text-navy-blue/65";

export function AdministrationFilterField({
  children,
  className,
  htmlFor,
  label,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly htmlFor: string;
  readonly label: string;
}) {
  return (
    <label
      className={cn("grid gap-1.5", fieldLabelClassName, className)}
      htmlFor={htmlFor}
    >
      {label}
      {children}
    </label>
  );
}

/**
 * A filter's date on the shared date control. The label sits above the
 * control instead of around it, as the control holds its own calendar
 * button. The control takes the width of its cell, so a standalone filter
 * form gives it one. Only scripts turn typed text into the submitted date, so
 * the form's submit button stays disabled until they run.
 */
export function AdministrationFilterDateField({
  className,
  id,
  label,
  ...props
}: Omit<DateInputProps, "displayValue" | "id"> & {
  readonly id: string;
}) {
  return (
    <div className={cn("grid min-w-0 gap-1.5", className)}>
      <label className={fieldLabelClassName} htmlFor={id}>
        {label}
      </label>
      <DateInput {...props} displayValue={false} id={id} label={label} />
    </div>
  );
}

export function AdministrationFilterInput({
  className,
  ...props
}: ComponentProps<"input">) {
  return <FilterInput className={className} {...props} />;
}

export function AdministrationFilterSelect({
  children,
  className,
  ...props
}: ComponentProps<"select">) {
  return (
    <select className={cn(filterControlClassName, className)} {...props}>
      {children}
    </select>
  );
}

/**
 * A list's filters, which the address keeps: the only form that sends GET. The
 * browser can submit it before the scripts run, so a form with typed text or a
 * date disables its submit button until they do. Typed text never gets a
 * field name; the address takes only what the scripts make of it.
 */
export function AdministrationFilterForm<
  Input extends FieldValues,
  Output = Input,
>({
  action,
  className,
  form,
  id,
  onEarlyEntries,
  variant = "toolbar",
  ...props
}: Omit<ComponentProps<"form">, "action" | "method"> &
  EarlyEntryProps<Input, Output> & {
    readonly action?: AdministrationHref;
    readonly variant?: "standalone" | "toolbar";
  }) {
  const locale = useRouteLocale();
  const formId = useEarlyEntries({ form, id, onEarlyEntries });

  return (
    <form
      {...props}
      action={
        action === undefined
          ? undefined
          : localizeAdministrationHref(action, locale)
      }
      className={cn(
        {
          standalone: "flex flex-wrap items-end gap-3",
          toolbar: "grid gap-3 sm:grid-cols-2 2xl:items-end 2xl:justify-end",
        }[variant],
        className
      )}
      id={formId}
      method="get"
    />
  );
}
