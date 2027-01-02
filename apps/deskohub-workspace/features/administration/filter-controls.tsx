"use client";

import type { ComponentProps, ReactNode } from "react";
import type { FieldValues } from "react-hook-form";
import {
  DateInput,
  type DateInputProps,
} from "@/shared/components/date-time/date-input";
import { type EarlyEntryForm, PageForm } from "@/shared/components/page-form";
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
 * A list's filters, which the address keeps. The browser can submit it before
 * the scripts run, so every field that can't wait for them takes a choice or a
 * checked ID, never free text. A form with a date field disables its
 * submit button until then.
 */
export function AdministrationFilterForm<
  Input extends FieldValues,
  Output = Input,
>({
  action,
  children,
  className,
  form,
  variant = "toolbar",
  ...props
}: Omit<ComponentProps<"form">, "action" | "method"> & {
  readonly action?: AdministrationHref;
  readonly form?: EarlyEntryForm<Input, Output>;
  readonly variant?: "standalone" | "toolbar";
}) {
  const locale = useRouteLocale();
  const localizedAction =
    action === undefined
      ? undefined
      : localizeAdministrationHref(action, locale);

  return (
    <PageForm
      className={cn(
        {
          standalone: "flex flex-wrap items-end gap-3",
          toolbar: "grid gap-3 sm:grid-cols-2 2xl:items-end 2xl:justify-end",
        }[variant],
        className
      )}
      action={localizedAction}
      form={form}
      method="get"
      {...props}
    >
      {children}
    </PageForm>
  );
}
