import { describe, expect, test } from "bun:test";
import { emailCustomerValueFormats } from "./email-customer-field-format";
import {
  type EmailCustomerField,
  emailCustomerFieldCatalogue,
} from "./email-customer-selection";

type Leaf = {
  readonly path: readonly string[];
  readonly choices: readonly unknown[] | undefined;
};

const textLeaves = (
  field: EmailCustomerField,
  path: readonly string[] = []
): readonly Leaf[] => {
  switch (field.kind) {
    case "record":
      return Object.entries(field.fields).flatMap(([name, child]) =>
        textLeaves(child, [...path, name])
      );
    case "list":
      return textLeaves(field.element, path);
    case "scalar":
      return field.type === "string" ? [{ path, choices: field.choices }] : [];
    default:
      return [];
  }
};

const formatOf = (path: readonly string[]) =>
  emailCustomerValueFormats({ kind: "customer", path })?.[""];

const leaves = textLeaves(emailCustomerFieldCatalogue);

describe("emailCustomerValueFormats", () => {
  test("covers every date the catalogue offers", () => {
    const unformatted = leaves.filter(
      ({ path }) =>
        /(At|From|Until|[dD]ate)$/.test(path.at(-1) ?? "") &&
        formatOf(path) === undefined
    );

    expect(unformatted).toEqual([]);
  });

  test("covers every status code the catalogue offers", () => {
    // Codes no wording exists for yet; a new code must get one or join them.
    const unworded = new Set(["purpose", "refundState"]);
    const unformatted = leaves.filter(
      ({ choices, path }) =>
        choices &&
        !unworded.has(path.at(-1) ?? "") &&
        formatOf(path) === undefined
    );

    expect(unformatted).toEqual([]);
  });

  test("keys a selection's formats by the fields it yields", () => {
    expect(
      emailCustomerValueFormats({
        kind: "customer",
        path: ["activity", "reservations"],
        fields: [["typeLabel"], ["startsAt"], ["status", "group"]],
      })
    ).toEqual({
      startsAt: "instant",
      "status.group": "reservation-status-group",
    });
    expect(
      emailCustomerValueFormats({
        kind: "customer",
        path: ["profile", "customer"],
        fields: [["displayName"]],
      })
    ).toBeUndefined();
  });
});
