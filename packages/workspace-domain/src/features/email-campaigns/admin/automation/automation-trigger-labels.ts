import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { AutomationTriggerKind } from "@deskohub/workspace-admin-api";

/** What starts an automation's runs, named for admins. */
export const automationTriggerLabel = (
  kind: AutomationTriggerKind,
  locale: Locale
) =>
  ({
    schedule: m.emailAutomationsTriggerSchedule,
    "reservation-booked": m.emailAutomationsTriggerReservationBooked,
    "reservation-cancelled": m.emailAutomationsTriggerReservationCancelled,
    "reservation-started": m.emailAutomationsTriggerReservationStarted,
    "reservation-finished": m.emailAutomationsTriggerReservationFinished,
    "account-created": m.emailAutomationsTriggerAccountCreated,
    "entry-pack-expiring": m.emailAutomationsTriggerEntryPackExpiring,
    "unlimited-ending": m.emailAutomationsTriggerUnlimitedEnding,
  })[kind]({}, { locale });
