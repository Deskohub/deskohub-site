import { describe, expect, test } from "bun:test";
import { automationTriggerKinds } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Option } from "effect";
import {
  type AutomationRunTriggerRow,
  automationRunTriggerOf,
  automationRunTriggerRowOf,
  withAutomationRunTrigger,
} from "./automation-run-trigger";

const at = Temporal.Instant.from("2026-10-20T08:00:00Z");
const reservationId = workspaceReservationIdSchema.make("reservation");
const passId = orderIdSchema.make("6b0f5e0e-8c43-4c0c-9d5b-0f5a3f8a7f11");
const common = {
  copyVersion: 1,
  holderAccountId: "holder",
  holderVersion: 0,
  tier: "open-space",
  endsOn: "2026-10-27",
};
const entryPack = {
  ...common,
  product: "entry-pack",
  remainingEntries: 2,
  totalEntries: 5,
};
const unlimited = {
  ...common,
  product: "unlimited",
  renewalStartsOn: "2026-10-28",
};

/** A row as the driver returns it: neither text nor JSON is checked. */
const row = (
  triggerKind: string,
  columns: {
    readonly triggerReservationId?: string;
    readonly triggerPassId?: string;
    readonly passReminderContext?: unknown;
  } = {}
): AutomationRunTriggerRow => ({
  triggerAt: at,
  triggerReservationId: null,
  triggerPassId: null,
  passReminderContext: null,
  ...JSON.parse(JSON.stringify({ triggerKind, ...columns })),
});

const completeRow = (kind: (typeof automationTriggerKinds)[number]) => {
  if (kind.startsWith("reservation-"))
    return row(kind, { triggerReservationId: reservationId });
  if (kind === "entry-pack-expiring")
    return row(kind, {
      triggerPassId: passId,
      passReminderContext: entryPack,
    });
  if (kind === "unlimited-ending")
    return row(kind, {
      triggerPassId: passId,
      passReminderContext: unlimited,
    });
  return row(kind);
};

describe("a run's stored trigger", () => {
  test.each(automationTriggerKinds)(
    "a complete %s row reads as its own tag and stores back unchanged",
    (kind) => {
      const stored = completeRow(kind);
      const trigger = automationRunTriggerOf(stored);
      expect(trigger).toMatchObject({ kind, at });
      expect(trigger._tag).not.toBe("Unreadable");
      expect(automationRunTriggerRowOf(trigger)).toEqual(stored);
    }
  );

  test("a kind this release doesn't know is unreadable", () => {
    for (const kind of ["reservation-extended", "", "toString"]) {
      expect(
        automationRunTriggerOf(
          row(kind, { triggerReservationId: reservationId })
        )._tag
      ).toBe("Unreadable");
    }
  });

  test("a reservation trigger without its reservation is unreadable", () => {
    expect(automationRunTriggerOf(row("reservation-booked"))._tag).toBe(
      "Unreadable"
    );
  });

  test.each([
    ["no pass", { passReminderContext: entryPack }],
    ["no facts", { triggerPassId: passId }],
    ["empty facts", { triggerPassId: passId, passReminderContext: {} }],
    [
      "another product's facts",
      { triggerPassId: passId, passReminderContext: unlimited },
    ],
    [
      "facts that don't decode",
      {
        triggerPassId: passId,
        passReminderContext: { ...entryPack, remainingEntries: 9 },
      },
    ],
  ])(
    "a pass reminder with %s stays a pass reminder with none",
    (_, columns) => {
      const trigger = automationRunTriggerOf(
        row("entry-pack-expiring", columns)
      );
      expect(trigger).toMatchObject({
        _tag: "PassReminder",
        reminder: Option.none(),
      });
    }
  );

  test("reading a row's trigger keeps its other columns", () => {
    expect(withAutomationRunTrigger({ id: "run", ...row("schedule") })).toEqual(
      {
        id: "run",
        trigger: automationRunTriggerOf(row("schedule")),
      }
    );
  });
});
