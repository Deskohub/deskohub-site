import type { AutomationTriggerType } from "@deskohub/workspace-admin-api";
import { isPassReminderTrigger } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import { AutomationFlowInvalid } from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { Context, Effect, Layer } from "effect";
import { HostFeatureFlagSources } from "../../../feature-flags/backend/host-feature-flag-sources";
import { CoworkPassesReleaseGate } from "../../../passes/backend/cowork-passes-release-gate";
import { CoworkPassesReleaseGateForReminders } from "./pass-reminder-release";

/**
 * Whether pass reminders may be published or planned, decided again for each
 * write. It has no default, so a process that forgets its flag sources
 * doesn't compile.
 */
export class PassReminderWritesOpen extends Context.Service<
  PassReminderWritesOpen,
  Effect.Effect<boolean>
>()("@deskohub-workspace/email-campaigns/PassReminderWritesOpen") {
  static Live = Layer.effect(
    this,
    Effect.map(HostFeatureFlagSources, (host) =>
      CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(CoworkPassesReleaseGateForReminders),
        Effect.provideService(HostFeatureFlagSources, host)
      )
    )
  );
}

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
