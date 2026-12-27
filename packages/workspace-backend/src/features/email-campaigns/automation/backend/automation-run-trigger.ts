import {
  type AutomationTriggerKind,
  automationTriggerKinds,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import type {
  PassReminderTriggerKind,
  ReservationTriggerKind,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import {
  type PassReminderContext,
  passReminderContext as passReminderContextSchema,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/pass-reminder-context";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Match, Option, Schema } from "effect";
import { emailCampaignAutomationRuns as runs } from "../../../../db/schema";

/** The pass a reminder run is for, with the facts its email states. */
export type PassReminder = {
  readonly passId: OrderId;
  readonly context: PassReminderContext;
};

/** What started an automation run. */
export type AutomationRunTrigger = Data.TaggedEnum<{
  /** Names nothing but the run's customer. */
  Customer: {
    readonly kind: Exclude<
      AutomationTriggerKind,
      ReservationTriggerKind | PassReminderTriggerKind
    >;
    readonly at: Temporal.Instant;
  };
  Reservation: {
    readonly kind: ReservationTriggerKind;
    readonly at: Temporal.Instant;
    readonly reservationId: WorkspaceReservationId;
  };
  /**
   * `reminder` is none when the stored pass or its facts are missing, don't
   * decode or are of another product. Such a run is withdrawn, never sent.
   */
  PassReminder: {
    readonly kind: PassReminderTriggerKind;
    readonly at: Temporal.Instant;
    readonly reminder: Option.Option<PassReminder>;
  };
  /**
   * A kind this release doesn't know, or a reservation trigger without its
   * reservation. The run ends `failed / evaluation-unavailable`.
   */
  Unreadable: {
    readonly kind: AutomationTriggerKind;
    readonly at: Temporal.Instant;
  };
}>;
export const AutomationRunTrigger = Data.taggedEnum<AutomationRunTrigger>();

export type PassReminderTrigger = Extract<
  AutomationRunTrigger,
  { readonly _tag: "PassReminder" }
>;

export type ReadableAutomationRunTrigger = Exclude<
  AutomationRunTrigger,
  { readonly _tag: "Unreadable" }
>;

export const hasReadableTrigger = <
  Run extends { readonly trigger: AutomationRunTrigger },
>(
  run: Run
): run is Run & { readonly trigger: ReadableAutomationRunTrigger } =>
  run.trigger._tag !== "Unreadable";

/** The columns `withAutomationRunTrigger` reads a run's trigger from. */
export const automationRunTriggerColumns = {
  triggerKind: runs.triggerKind,
  triggerAt: runs.triggerAt,
  triggerReservationId: runs.triggerReservationId,
  triggerPassId: runs.triggerPassId,
  passReminderContext: runs.passReminderContext,
};

export type AutomationRunTriggerRow = Pick<
  typeof runs.$inferSelect,
  keyof typeof automationRunTriggerColumns
>;

const isKnownKind = Schema.is(Schema.Literals(automationTriggerKinds));
const decodePassReminderContext = Schema.decodeUnknownOption(
  passReminderContextSchema
);

/** The kind of trigger that reminds of a pass of `product`. */
export const passReminderKindOf = (
  product: PassReminderContext["product"]
): PassReminderTriggerKind =>
  product === "entry-pack" ? "entry-pack-expiring" : "unlimited-ending";

const storedPassReminder = (
  row: AutomationRunTriggerRow
): Option.Option<PassReminder> =>
  Option.all({
    passId: Option.fromNullishOr(row.triggerPassId),
    context: decodePassReminderContext(row.passReminderContext).pipe(
      Option.filter(
        ({ product }) => passReminderKindOf(product) === row.triggerKind
      )
    ),
  });

/** Reads a stored trigger. A row it can't make sense of is `Unreadable`. */
export const automationRunTriggerOf = (
  row: AutomationRunTriggerRow
): AutomationRunTrigger => {
  const { triggerKind, triggerAt: at } = row;
  const unreadable = AutomationRunTrigger.Unreadable({ kind: triggerKind, at });
  if (!isKnownKind(triggerKind)) return unreadable;
  return Match.value(triggerKind).pipe(
    Match.when(
      Match.is("schedule", "account-created"),
      (kind): AutomationRunTrigger =>
        AutomationRunTrigger.Customer({ kind, at })
    ),
    Match.when(
      Match.is(
        "reservation-booked",
        "reservation-cancelled",
        "reservation-started",
        "reservation-finished"
      ),
      (kind): AutomationRunTrigger =>
        row.triggerReservationId === null
          ? unreadable
          : AutomationRunTrigger.Reservation({
              kind,
              at,
              reservationId: row.triggerReservationId,
            })
    ),
    Match.when(
      Match.is("entry-pack-expiring", "unlimited-ending"),
      (kind): AutomationRunTrigger =>
        AutomationRunTrigger.PassReminder({
          kind,
          at,
          reminder: storedPassReminder(row),
        })
    ),
    Match.exhaustive
  );
};

/** A run's row with its trigger columns read as one trigger. */
export const withAutomationRunTrigger = <Row extends AutomationRunTriggerRow>({
  triggerKind,
  triggerAt,
  triggerReservationId,
  triggerPassId,
  passReminderContext,
  ...run
}: Row) => ({
  ...run,
  trigger: automationRunTriggerOf({
    triggerKind,
    triggerAt,
    triggerReservationId,
    triggerPassId,
    passReminderContext,
  }),
});

/** The reservation that triggered a run, if one did. */
export const triggeringReservationOf = (
  trigger: AutomationRunTrigger
): Option.Option<WorkspaceReservationId> =>
  trigger._tag === "Reservation"
    ? Option.some(trigger.reservationId)
    : Option.none();

/** The pass a run reminds of, if it does and the pass was readable. */
export const remindedPassOf = (
  trigger: AutomationRunTrigger
): Option.Option<PassReminder> =>
  trigger._tag === "PassReminder" ? trigger.reminder : Option.none();

/**
 * The columns a run stores its trigger in. The table's checks refuse an
 * incomplete one.
 */
export const automationRunTriggerRowOf = (
  trigger: AutomationRunTrigger
): AutomationRunTriggerRow => {
  const reminder = remindedPassOf(trigger);
  return {
    triggerKind: trigger.kind,
    triggerAt: trigger.at,
    triggerReservationId: Option.getOrNull(triggeringReservationOf(trigger)),
    triggerPassId: Option.getOrNull(
      Option.map(reminder, ({ passId }) => passId)
    ),
    passReminderContext: Option.getOrNull(
      Option.map(reminder, ({ context }) => context)
    ),
  };
};
