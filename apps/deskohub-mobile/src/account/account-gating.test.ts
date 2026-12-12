import { describe, expect, test } from "bun:test";
import type { CustomerAccountState } from "@deskohub/workspace-customer-api";
import {
  type SampleAccountKind,
  sampleWorkspaceData,
} from "../customer-api/testing/sample-fixtures";
import {
  type AccountNotice,
  type AccountSection,
  accountDetailSection,
  accountIndexModel,
  accountSectionHref,
  reservationsAccess,
  type TabGate,
  tabGate,
} from "./account-gating";

const accountOf = (kind: SampleAccountKind): CustomerAccountState =>
  sampleWorkspaceData(kind).account;

describe("accountDetailSection", () => {
  test("recognizes the nested detail from direct Account section links", () => {
    const stack = ["(account)", "(tabs)", "account"];
    expect(accountDetailSection([...stack, "billing"])).toBe("billing");
    expect(accountDetailSection([...stack, "danger"])).toBe("danger");
    expect(accountDetailSection([...stack, "payment-methods"])).toBe(
      "payment-methods"
    );
  });

  test("links saved payment methods to their own account screen", () => {
    expect(accountSectionHref["payment-methods"]).toBe(
      "/account/payment-methods"
    );
  });

  test("keeps the Account root and checkout Profile outside list-detail", () => {
    expect(
      accountDetailSection(["(account)", "(tabs)", "account"])
    ).toBeUndefined();
    expect(
      accountDetailSection(["(account)", "book", "profile"])
    ).toBeUndefined();
  });
});

describe("accountIndexModel", () => {
  // biome-ignore format: the case table stays one row per line on purpose.
  const cases: ReadonlyArray<readonly [SampleAccountKind, ReadonlyArray<AccountSection>, AccountNotice | undefined]> = [
    ["linked", ["profile", "security", "assistants", "billing", "invoices", "language", "referrals", "legal", "danger"], undefined],
    ["completion-required", ["complete", "security", "assistants", "language", "legal", "danger"], "completion-required"],
    ["support-required", ["security", "assistants", "language", "legal", "danger"], "support-required"],
    ["authenticated-unavailable", ["security", "assistants", "language", "legal", "danger"], "unavailable"],
    ["review-account", ["security", "assistants", "language", "legal"], undefined],
    ["deletion-pending", ["security", "legal", "danger"], "deletion-pending"],
  ];

  test.each(cases)("%s account", (kind, sections, notice) => {
    const model = accountIndexModel(accountOf(kind));

    expect(model.sections).toEqual(sections);
    expect(model.notice).toBe(notice);
    expect(model.deletionPending).toBe(kind === "deletion-pending");
  });

  test("hides referrals while the program isn't released", () => {
    const linked = accountOf("linked");
    if (linked.kind !== "linked") throw new Error("fixture is linked");

    expect(
      accountIndexModel({ ...linked, referralsEnabled: false }).sections
    ).not.toContain("referrals");
  });

  test("shows payment methods only to a linked account while released", () => {
    const shown = (kind: SampleAccountKind, paymentMethods: boolean) =>
      accountIndexModel(accountOf(kind), { paymentMethods }).sections.includes(
        "payment-methods"
      );

    expect(shown("linked", true)).toBe(true);
    expect(shown("linked", false)).toBe(false);
    expect(shown("completion-required", true)).toBe(false);
    expect(shown("review-account", true)).toBe(false);
  });

  test("hides sign-in & security while passkeys aren't released", () => {
    const { passkeys: _withheld, ...linked } = accountOf("linked");

    expect(accountIndexModel(linked).sections).not.toContain("security");
  });

  test("hides the danger zone while deletion is withheld", () => {
    expect(
      accountIndexModel({
        ...accountOf("support-required"),
        deletion: "withheld",
      }).sections
    ).not.toContain("danger");
  });
});

describe("reservationsAccess", () => {
  // biome-ignore format: the case table stays one row per line on purpose.
  const cases: ReadonlyArray<readonly [SampleAccountKind, ReturnType<typeof reservationsAccess>]> = [
    ["linked", { kind: "available" }],
    ["review-account", { kind: "available" }],
    ["completion-required", { kind: "completion-required" }],
    ["support-required", { kind: "unavailable", notice: "support-required" }],
    ["authenticated-unavailable", { kind: "unavailable", notice: "unavailable" }],
    ["deletion-pending", { kind: "unavailable", notice: "deletion-pending" }],
  ];

  test.each(cases)("%s account", (kind, access) => {
    expect(reservationsAccess(accountOf(kind))).toEqual(access);
  });
});

describe("tabGate", () => {
  // biome-ignore format: the case table stays one row per line on purpose.
  const cases: ReadonlyArray<readonly [SampleAccountKind, TabGate | undefined, TabGate | undefined]> = [
    ["linked", undefined, undefined],
    ["review-account", undefined, undefined],
    ["completion-required", "profile", "profile"],
    ["support-required", "support", undefined],
    ["authenticated-unavailable", "unavailable", undefined],
    ["deletion-pending", "deletion", undefined],
  ];

  test.each(cases)(
    "%s account: Book %p, Reservations %p",
    (kind, book, reservations) => {
      const access = reservationsAccess(accountOf(kind));
      expect(tabGate("book", access)).toBe(book);
      expect(tabGate("reservations", access)).toBe(reservations);
    }
  );
});
