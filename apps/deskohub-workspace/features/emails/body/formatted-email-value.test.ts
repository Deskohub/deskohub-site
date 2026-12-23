import { describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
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

  test("gives nothing for a code its format doesn't know", () => {
    expect(
      Option.isNone(formattedEmailValue("unknown", "refund-state", "cs-CZ"))
    ).toBe(true);
  });
});
