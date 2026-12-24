import { describe, expect, test } from "bun:test";
import { emailCustomerValueFormats } from "./email-customer-field-format";
import {
  type EmailCustomerField,
  emailCustomerFieldCatalogue,
} from "./email-customer-selection";

type Leaf = {
  readonly path: readonly string[];
  readonly type: "string" | "number" | "boolean";
  readonly choices: readonly unknown[] | undefined;
};

const scalarLeaves = (
  field: EmailCustomerField,
  path: readonly string[] = []
): readonly Leaf[] => {
  switch (field.kind) {
    case "record":
      return Object.entries(field.fields).flatMap(([name, child]) =>
        scalarLeaves(child, [...path, name])
      );
    case "list":
      return scalarLeaves(field.element, path);
    case "scalar":
      return [{ path, type: field.type, choices: field.choices }];
    default:
      return [];
  }
};

const formatOf = (path: readonly string[]) =>
  emailCustomerValueFormats({ kind: "customer", path })?.[""];

const allLeaves = scalarLeaves(emailCustomerFieldCatalogue);
const leaves = allLeaves.filter(({ type }) => type === "string");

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
    const unformatted = leaves.filter(
      ({ choices, path }) => choices && formatOf(path) === undefined
    );

    expect(unformatted).toEqual([]);
  });

  test("covers every amount of money the catalogue offers", () => {
    const amounts = allLeaves.filter(
      ({ type, path }) => type === "number" && path.at(-1) === "value"
    );

    expect(amounts).not.toBeEmpty();
    expect(amounts.filter(({ path }) => formatOf(path) !== "amount")).toEqual(
      []
    );
  });

  test("covers every share the catalogue offers in basis points", () => {
    const shares = allLeaves.filter(({ path }) =>
      path.at(-1)?.toLowerCase().endsWith("basispoints")
    );

    expect(shares).not.toBeEmpty();
    expect(
      shares.filter(({ path }) => formatOf(path) !== "basis-points")
    ).toEqual([]);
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
