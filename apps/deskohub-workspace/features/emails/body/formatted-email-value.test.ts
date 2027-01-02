import { describe, expect, test } from "bun:test";
import * as m from "@deskohub/i18n/administration/paraglide/messages";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import * as customer from "@deskohub/i18n/paraglide/messages";
import {
  type EmailCustomerField,
  emailCustomerFieldCatalogue,
  emailCustomerValueFormats,
} from "@deskohub/workspace-admin-api";
import { formattedEmailValue } from "@deskohub/workspace-backend/features/emails/body/formatted-email-value";
import { Option, Predicate } from "effect";

/** Every code the catalogue lists, with the path of the field that holds it. */
const codesOf = (
  field: EmailCustomerField,
  path: readonly string[]
): readonly (readonly [path: readonly string[], code: string])[] => {
  switch (field.kind) {
    case "record":
      return Object.entries(field.fields).flatMap(([name, child]) =>
        codesOf(child, [...path, name])
      );
    case "list":
      return codesOf(field.element, path);
    case "scalar":
      return (field.choices ?? []).flatMap((code) =>
        Predicate.isString(code) ? [[path, code] as const] : []
      );
    default:
      return [];
  }
};

const codes = codesOf(emailCustomerFieldCatalogue, []);

describe("formattedEmailValue", () => {
  test.each(supportedLocales)("words every status code in %s", (locale) => {
    const unworded = codes.filter(([path, code]) => {
      const format = emailCustomerValueFormats({ kind: "customer", path })?.[
        ""
      ];
      const text =
        format &&
        Option.getOrUndefined(formattedEmailValue(code, format, locale));
      return !text || text === code;
    });

    expect(codes).not.toBeEmpty();
    expect(unworded).toEqual([]);
  });

  test.each(supportedLocales)(
    "shows an amount's minor digits only when it has some in %s",
    (locale) => {
      const shown = [250, 250.5, 12_345.67].map((amount) =>
        Option.getOrThrow(formattedEmailValue(amount, "amount", locale))
      );
      const digits = (amount: number, count: number) =>
        new Intl.NumberFormat(locale, {
          minimumFractionDigits: count,
        }).format(amount);

      expect(shown).toEqual([
        digits(250, 0),
        digits(250.5, 2),
        digits(12_345.67, 2),
      ]);
    }
  );

  test.each(supportedLocales)(
    "shows a share kept in basis points as a percentage in %s",
    (locale) => {
      const percentage = (share: number, digits: number) =>
        new Intl.NumberFormat(locale, {
          style: "percent",
          minimumFractionDigits: digits,
        }).format(share);

      expect(
        [1_000, 1_250, 5].map((basisPoints) =>
          Option.getOrThrow(
            formattedEmailValue(basisPoints, "basis-points", locale)
          )
        )
      ).toEqual([
        percentage(0.1, 0),
        percentage(0.125, 1),
        percentage(0.0005, 2),
      ]);
    }
  );

  test.each(supportedLocales)(
    "words no code as work for staff in %s",
    (locale) => {
      const staffWordings = [
        m.administrationFilterReservationStatusNeedsAttention,
        m.administrationWithdrawalNeedsAttention,
      ].map((message) => message({}, { locale }));
      const shown = [
        formattedEmailValue("attention", "reservation-status-group", locale),
        formattedEmailValue("needs_attention", "withdrawal-settlement", locale),
      ].map(Option.getOrThrow);

      expect(shown.filter((text) => staffWordings.includes(text))).toEqual([]);
      expect(
        Option.getOrThrow(
          formattedEmailValue("required", "refund-state", locale)
        )
      ).toBe(customer.emailRefundPending({}, { locale }));
    }
  );

  test("gives nothing for a code its format doesn't know", () => {
    expect(
      Option.isNone(formattedEmailValue("unknown", "refund-state", "cs-CZ"))
    ).toBe(true);
  });
});
