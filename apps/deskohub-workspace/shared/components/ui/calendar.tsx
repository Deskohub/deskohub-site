"use client";

import {
  baseLocale,
  isLocale,
  type Locale,
} from "@deskohub/i18n/paraglide/runtime";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type * as React from "react";
import { DayPicker } from "react-day-picker";
import { cs, de, enUS, hi, sk, uk, vi } from "react-day-picker/locale";
import { buttonVariants } from "@/shared/components/ui/button";
import { cn } from "@/shared/utils";
import "react-day-picker/style.css";

export type CalendarProps = React.ComponentProps<typeof DayPicker>;

const calendarLocales = {
  "cs-CZ": cs,
  "de-DE": de,
  "en-US": enUS,
  "hi-IN": hi,
  "sk-SK": sk,
  "uk-UA": uk,
  "vi-VN": vi,
} satisfies Record<Locale, typeof enUS>;

/**
 * The calendar locale of a site locale: its month, weekday and day names and
 * its spoken labels.
 */
export const getCalendarLocale = (locale: string) =>
  calendarLocales[isLocale(locale) ? locale : baseLocale];

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  components,
  ...props
}: CalendarProps) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      className={cn("p-2", className)}
      classNames={{
        root: "w-fit text-navy-blue",
        months: "flex flex-col gap-4",
        month: "space-y-4",
        month_caption: "flex h-9 items-center justify-center",
        caption_label: "text-sm font-semibold uppercase tracking-[0.12em]",
        nav: "absolute inset-x-4 top-5 flex items-center justify-between",
        button_previous: buttonVariants({
          variant: "ghost",
          tone: "tinted",
          size: "icon-sm",
        }),
        button_next: buttonVariants({
          variant: "ghost",
          tone: "tinted",
          size: "icon-sm",
        }),
        month_grid: "w-full border-collapse",
        weekdays: "flex",
        weekday:
          "w-9 rounded-md text-caption font-semibold uppercase text-navy-blue/65",
        week: "mt-2 flex w-full",
        day: "size-9 p-0 text-center text-sm",
        day_button:
          "inline-flex size-9 cursor-pointer items-center justify-center rounded-xl text-sm text-navy-blue transition-colors hover:bg-sunset-yellow/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50",
        // Custom class names replace react-day-picker's own, so day states
        // style the day button through its cell.
        today: "[&>button]:border [&>button]:border-sunset-yellow",
        outside: "text-navy-blue/28",
        disabled: "text-navy-blue/22 opacity-50",
        selected:
          "[&>button]:bg-burned-orange [&>button]:text-white [&>button]:hover:bg-burned-orange",
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation }) =>
          orientation === "left" ? (
            <ChevronLeft className="size-4" />
          ) : (
            <ChevronRight className="size-4" />
          ),
        ...components,
      }}
      {...props}
      // Weeks start on Monday in every language, as in the app.
      weekStartsOn={1}
    />
  );
}
