"use client";

import { formatCurrencyAmount } from "@deskohub/i18n/currency";
import { readMoneyEntry } from "@deskohub/workspace-domain/shared/money/money-entry";
import { Result } from "effect";
import type * as React from "react";
import { useId } from "react";
import { m } from "@/features/administration/i18n";
import { Input } from "@/shared/components/ui/input";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { type MoneyUnit, toPlainDecimalString } from "@/shared/money/money";

/**
 * The one field staff type money into, in whole currency units. It keeps the
 * text exactly as typed and shows the amount read from it, so nobody saves an
 * amount they didn't see. Validate the text with `findMoneyEntryProblem` and
 * turn it into an amount with `readMoneyEntry`; never parse it another way.
 */
export function MoneyInput({
  "aria-describedby": describedBy,
  id,
  unit,
  value,
  ...props
}: Omit<
  React.ComponentProps<typeof Input>,
  "inputMode" | "pattern" | "type" | "value"
> & {
  /** None while the chosen currency is one Workspace doesn't know. */
  readonly unit: MoneyUnit | undefined;
  readonly value: string;
}) {
  const locale = useRouteLocale();
  const fallbackId = useId();
  const understoodId = `${id ?? fallbackId}-understood`;
  const understood =
    unit &&
    Result.match(readMoneyEntry(value, { exponent: unit.exponent }), {
      onFailure: () => undefined,
      onSuccess: (amount) =>
        formatCurrencyAmount({
          amount: toPlainDecimalString(amount),
          currency: unit.currency,
          fractionDigits: unit.exponent,
          locale,
        }),
    });

  return (
    <div className="space-y-1.5">
      <Input
        {...props}
        aria-describedby={
          [describedBy, understood && understoodId].filter(Boolean).join(" ") ||
          undefined
        }
        autoComplete="off"
        id={id}
        inputMode="decimal"
        type="text"
        value={value}
      />
      {understood && (
        <p className="text-xs text-navy-blue/65" id={understoodId}>
          {m.administrationMoneyUnderstood({ amount: understood }, { locale })}
        </p>
      )}
    </div>
  );
}
