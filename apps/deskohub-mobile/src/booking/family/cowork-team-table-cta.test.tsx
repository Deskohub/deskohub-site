import { describe, expect, mock, test } from "bun:test";
import { CustomerPlainDate } from "@deskohub/workspace-customer-api";
import { Option, Schema } from "effect";
import type { ReactElement } from "react";
import { elementTree, type HostProps } from "../../ui/testing/element-tree";
import {
  teamTableBookingHref,
  teamTableDatePreselectionOf,
} from "../booking-preselection";
import { openingTeamTableDraft } from "../selection/team-table-selection";
import { czk } from "../testing/sample-booking-catalog";
import { CoworkTeamTableCta } from "./cowork-team-table-cta";
import { teamTableOfferSummary } from "./team-table-offerings";

const makeOffering = (seats: number, oneHourPriceCzk: number) => ({
  product: { kind: "table" as const, seats, durationMinutes: 60 },
  name: `Table for ${seats}`,
  price: czk(oneHourPriceCzk),
  advertisedPrice: { price: czk(oneHourPriceCzk), discount: czk(0) },
});

describe("teamTableOfferSummary", () => {
  test("returns undefined when no offerings are configured", () => {
    expect(teamTableOfferSummary([])).toBeUndefined();
  });

  test("sorts seat counts and computes minimum base price dynamically", () => {
    const summary = teamTableOfferSummary([
      makeOffering(4, 320),
      makeOffering(2, 160),
    ]);
    expect(summary).toEqual({
      seatCounts: [2, 4],
      minBasePrice: czk(120),
    });
  });
});

describe("teamTableBookingHref and date preselection", () => {
  test("builds href with or without selected date and decodes date-only preselection", () => {
    const date = Schema.decodeSync(CustomerPlainDate)("2026-12-01");
    expect(teamTableBookingHref()).toBe("/book/table");
    expect(teamTableBookingHref(date)).toBe("/book/table?date=2026-12-01");

    const decoded = teamTableDatePreselectionOf({ date: "2026-12-01" });
    expect(Option.getOrUndefined(decoded)).toBe(date);
    expect(
      Option.isNone(teamTableDatePreselectionOf({ date: "invalid" }))
    ).toBe(true);

    const draft = openingTeamTableDraft(2, undefined, undefined, date);
    expect(draft.seats).toBe(2);
    expect(draft.date).toBe(date);
  });
});

describe("CoworkTeamTableCta", () => {
  test("renders accessible button with dynamic seats and formatted min base price, and invokes onPress", () => {
    const summary = teamTableOfferSummary([
      makeOffering(4, 320),
      makeOffering(2, 160),
    ]);
    expect(summary).toBeDefined();
    if (!summary) return;

    const onPress = mock(() => undefined);
    const button = elementTree(CoworkTeamTableCta, {
      locale: "en-US",
      summary,
      onPress,
    }) as ReactElement<HostProps>;

    expect(button.props.testID).toBe("cowork-team-table-cta");
    expect(button.props.accessibilityRole).toBe("button");
    expect(String(button.props.accessibilityLabel)).toContain("Seats: 2 or 4");
    expect(String(button.props.accessibilityLabel)).toContain("Team Table");

    const serialized = JSON.stringify(button);
    expect(serialized).toContain('"size":32,"stroke":"#b83b06"');
    expect(serialized).toContain('"size":14,"stroke":"#b83b06"');
    expect(serialized).toContain('"gap":0');
    expect(serialized).toContain('"alignItems":"baseline"');
    expect(serialized).toContain(
      '"variant":"caption","tone":"muted","children":"2 or 4"'
    );
    expect(serialized).toContain(
      '"variant":"caption","tone":"muted","children":"from '
    );

    const pressHandler = button.props.onPress as (() => void) | undefined;
    pressHandler?.();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  test("formats 1-seat, 3-seat, and Czech disjunctive seat lists", () => {
    const singleSummary = teamTableOfferSummary([makeOffering(4, 320)]);
    const twoSummary = teamTableOfferSummary([
      makeOffering(2, 160),
      makeOffering(4, 320),
    ]);
    const threeSummary = teamTableOfferSummary([
      makeOffering(2, 160),
      makeOffering(4, 320),
      makeOffering(6, 480),
    ]);
    expect(singleSummary).toBeDefined();
    expect(twoSummary).toBeDefined();
    expect(threeSummary).toBeDefined();
    if (!(singleSummary && twoSummary && threeSummary)) return;

    const singleButton = elementTree(CoworkTeamTableCta, {
      locale: "en-US",
      summary: singleSummary,
      onPress: () => undefined,
    }) as ReactElement<HostProps>;
    expect(String(singleButton.props.accessibilityLabel)).toContain("Seats: 4");

    const threeButton = elementTree(CoworkTeamTableCta, {
      locale: "en-US",
      summary: threeSummary,
      onPress: () => undefined,
    }) as ReactElement<HostProps>;
    expect(String(threeButton.props.accessibilityLabel)).toContain(
      "Seats: 2, 4, or 6"
    );

    const csButton = elementTree(CoworkTeamTableCta, {
      locale: "cs-CZ",
      summary: twoSummary,
      onPress: () => undefined,
    }) as ReactElement<HostProps>;
    expect(String(csButton.props.accessibilityLabel)).toContain(
      "Počet míst: 2 nebo 4"
    );
  });
});
