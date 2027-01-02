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
 * Browsers turn a line break into a space in a one-line field, so two copied
 * cells "1" and "500" would read as 1 500. A tab, which a field can hold, keeps
 * them apart for `readMoneyEntry` to refuse. A break after a single copied cell
 * separates nothing and is dropped.
 */
const keepValuesApart = (
  event: React.SyntheticEvent<HTMLInputElement>,
  transfer: DataTransfer
) => {
  const text = transfer.getData("text/plain");
  if (!/[\r\n]/.test(text)) return;
  event.preventDefault();
  event.currentTarget.focus();
  // The only way to insert text that undo still takes back.
  document.execCommand(
    "insertText",
    false,
    text.trim().replace(/[\r\n]+/g, "\t")
  );
};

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
  "inputMode" | "onDrop" | "onPaste" | "pattern" | "type" | "value"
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
    // Tabs wide enough to tell values kept apart from a grouping space.
    <div className="space-y-1.5 [tab-size:8]">
      <Input
        {...props}
        aria-describedby={
          [describedBy, understood && understoodId].filter(Boolean).join(" ") ||
          undefined
        }
        autoComplete="off"
        id={id}
        inputMode="decimal"
        onDrop={(event) => keepValuesApart(event, event.dataTransfer)}
        onPaste={(event) => keepValuesApart(event, event.clipboardData)}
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
