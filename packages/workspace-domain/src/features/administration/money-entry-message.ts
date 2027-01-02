import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { BigDecimal, Match, Result } from "effect";
import { toPlainDecimalString } from "../../shared/money/money";
import {
  type MoneyEntryIssue,
  type MoneyEntryLimits,
  readMoneyEntry,
} from "../../shared/money/money-entry";

/** What to tell an operator whose typed amount can't be taken. */
const getMoneyEntryIssueMessage = (
  issue: MoneyEntryIssue,
  exponent: number,
  locale: Locale
) => {
  // Every minor digit is shown, so none of these amounts is itself ambiguous.
  const format = (
    amount: BigDecimal.BigDecimal,
    options?: Intl.NumberFormatOptions
  ) =>
    new Intl.NumberFormat(locale, {
      minimumFractionDigits: exponent,
      maximumFractionDigits: Math.max(exponent, amount.scale),
      ...options,
    }).format(Number(toPlainDecimalString(amount)));
  const formatUngrouped = (amount: BigDecimal.BigDecimal) =>
    format(amount, { useGrouping: false });

  return Match.value(issue).pipe(
    Match.discriminatorsExhaustive("kind")({
      empty: () => m.administrationMoneyRequired({}, { locale }),
      unreadable: () =>
        m.administrationMoneyUnreadable(
          { example: formatUngrouped(BigDecimal.make(1500n, 0)) },
          { locale }
        ),
      "several-values": () =>
        m.administrationMoneySeveralValues(
          { example: formatUngrouped(BigDecimal.make(1500n, 0)) },
          { locale }
        ),
      ambiguous: ({ decimal, thousands }) =>
        m.administrationMoneyAmbiguous(
          {
            decimal: format(decimal),
            // The advice is to leave commas and dots out, so it shows none.
            example: toPlainDecimalString(thousands),
            thousands: format(thousands),
          },
          { locale }
        ),
      "too-precise": () =>
        m.administrationMoneyTooPrecise(
          { smallest: format(BigDecimal.make(1n, exponent)) },
          { locale }
        ),
      "below-minimum": ({ minimum }) =>
        m.administrationMoneyBelowMinimum(
          { minimum: format(minimum) },
          { locale }
        ),
      "above-maximum": ({ maximum }) =>
        m.administrationMoneyAboveMaximum(
          { maximum: format(maximum) },
          { locale }
        ),
    })
  );
};

/** The message for typed text a money field can't take, if it can't. */
export const findMoneyEntryProblem = (
  text: string,
  limits: MoneyEntryLimits,
  locale: Locale
): string | undefined =>
  Result.match(readMoneyEntry(text, limits), {
    onFailure: (issue) =>
      getMoneyEntryIssueMessage(issue, limits.exponent, locale),
    onSuccess: () => undefined,
  });
