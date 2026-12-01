import type { AutomationTriggerType } from "@deskohub/workspace-admin-api";
import { isPassReminderTrigger } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import { AutomationFlowInvalid } from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { Context, Effect } from "effect";
import { CoworkPassesReleaseGate } from "../../../passes/backend/cowork-passes-release-gate";
import { CoworkPassesReleaseGateForReminders } from "./pass-reminder-release";

export const PassReminderWritesOpen = Context.Reference<Effect.Effect<boolean>>(
  "@deskohub-workspace/email-campaigns/PassReminderWritesOpen",
  {
    defaultValue: () =>
      CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(CoworkPassesReleaseGateForReminders)
      ),
  }
);

export const ensurePassReminderWritesAllowed = (
  trigger: AutomationTriggerType,
  purpose: CampaignPurpose
) => {
  if (!isPassReminderTrigger(trigger)) return Effect.void;
  return Effect.flatMap(PassReminderWritesOpen, (open) => open).pipe(
    Effect.flatMap((open) => {
      if (!open)
        return Effect.fail(
          invalidTrigger("Pass reminder triggers are unavailable.")
        );
      return ensurePassReminderPurpose(trigger, purpose);
    })
  );
};

export const ensurePassReminderPurpose = (
  trigger: AutomationTriggerType,
  purpose: CampaignPurpose
) =>
  isPassReminderTrigger(trigger) && purpose !== "marketing"
    ? Effect.fail(
        invalidTrigger("Pass reminders require a marketing campaign.")
      )
    : Effect.void;

const invalidTrigger = (message: string) =>
  new AutomationFlowInvalid({ location: { _tag: "Trigger" }, message });
