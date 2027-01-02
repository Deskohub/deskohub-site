"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Schema } from "effect";
import { type UseFormReturn, useForm } from "react-hook-form";
import type { Locale } from "@/features/i18n";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { ChoiceCard } from "@/shared/components/ui/choice-card";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { m } from "./i18n";

const reservationCancellationFormSchema = Schema.Struct({
  /** Whether Dotypos cancelled the booking before its day ended, once asked. */
  cancelledInTime: Schema.NullOr(Schema.Literals(["yes", "no"])),
  sendCancellationEmail: Schema.Boolean,
});

type ReservationCancellationFormInput =
  typeof reservationCancellationFormSchema.Encoded;

export type ReservationCancellationFormValues =
  typeof reservationCancellationFormSchema.Type;

export type ReservationCancellationForm = UseFormReturn<
  ReservationCancellationFormInput,
  unknown,
  ReservationCancellationFormValues
>;

const reservationCancellationFormDefaults = {
  cancelledInTime: null,
  sendCancellationEmail: true,
} satisfies ReservationCancellationFormInput;

/**
 * The operator's answers for cancelling a reservation: the cancellation email,
 * and whether a late-seen cancellation in Dotypos was made in time.
 */
export const useReservationCancellationForm = ({
  asksCancelledInTime = false,
}: {
  readonly asksCancelledInTime?: boolean;
} = {}): ReservationCancellationForm => {
  const locale = useRouteLocale();
  return useForm<
    ReservationCancellationFormInput,
    unknown,
    ReservationCancellationFormValues
  >({
    defaultValues: reservationCancellationFormDefaults,
    mode: "onSubmit",
    resolver: effectSchemaResolver(
      reservationCancellationFormSchema.check(
        Schema.makeFilter(({ cancelledInTime }) =>
          asksCancelledInTime && cancelledInTime === null
            ? {
                path: ["cancelledInTime"],
                issue: m.administrationReservationCancellationInTimeRequired(
                  {},
                  { locale }
                ),
              }
            : undefined
        )
      )
    ),
  });
};

/**
 * Asks whether a cancellation Workspace saw only after the booked day was made
 * before that day ended, which decides whether the Entry pack entry goes back.
 */
export function ReservationCancellationInTimeChoice({
  form,
  locale,
}: {
  readonly form: ReservationCancellationForm;
  readonly locale: Locale;
}) {
  return (
    <FormField
      control={form.control}
      name="cancelledInTime"
      render={({ field }) => (
        <FormItem className="my-4">
          <fieldset className="space-y-2">
            <legend className="font-medium text-sm leading-5">
              {m.administrationReservationCancellationInTimeQuestion(
                {},
                { locale }
              )}
            </legend>
            {(
              [
                ["yes", m.administrationReservationCancellationInTimeYes],
                ["no", m.administrationReservationCancellationInTimeNo],
              ] as const
            ).map(([value, label], index) => (
              <ChoiceCard key={value}>
                <input
                  checked={field.value === value}
                  className="mt-1 size-4 shrink-0 accent-[var(--brand-burned-orange)]"
                  name={field.name}
                  onBlur={field.onBlur}
                  onChange={() => field.onChange(value)}
                  ref={index === 0 ? field.ref : undefined}
                  type="radio"
                  value={value}
                />
                <span className="text-sm leading-6 text-navy-blue/70">
                  {label({}, { locale })}
                </span>
              </ChoiceCard>
            ))}
          </fieldset>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

/** What cancelling a reservation does in Dotypos and to its payments. */
export function ReservationCancellationEffects({
  locale,
}: {
  readonly locale: Locale;
}) {
  return m.administrationReservationCancellationDescription({}, { locale });
}

/**
 * The reservation cancellation's confirmation: whether the customer gets the
 * cancellation email. The reservation dialog and the invoice dialog both
 * render it.
 */
export function ReservationCancellationConsequences({
  form,
  locale,
}: {
  readonly form: ReservationCancellationForm;
  readonly locale: Locale;
}) {
  return (
    <FormField
      control={form.control}
      name="sendCancellationEmail"
      render={({ field: { onChange, ...field } }) => (
        <FormItem>
          <FormLabel asChild>
            <ChoiceCard>
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={(checked) => onChange(checked === true)}
                />
              </FormControl>
              <span className="min-w-0 leading-6 text-navy-blue/70 wrap-anywhere">
                {m.administrationReservationCancellationSendEmail(
                  {},
                  { locale }
                )}
              </span>
            </ChoiceCard>
          </FormLabel>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
