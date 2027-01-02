import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  administrator,
  campaignApi,
  ordinaryProviderSettings,
  sendingSettings,
} from "@deskohub/workspace-backend/features/email-campaigns/campaign-operation-providers.test-utils";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { HostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/host-feature-flag-sources";
import { unclassifiedFlag } from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import { CoworkPassesReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { Effect, Layer } from "effect";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  automationFlowFixture,
  automationLifecycleTestKit,
} from "../automation/backend/automation-lifecycle.test-utils";
import { nextPassReminderPreviewOccurrence } from "../automation/backend/automation-pass-reminder-preview";

// One active campaign owns each reminder trigger, so no other suite may share it.
const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "pass_reminder_host_flags"
);
afterAll(() => testDatabase?.close());

const trigger = { _tag: "EntryPackExpiring" } as const;

const released = onlyReleased(CoworkPassesReleaseGate.flag);
const withheld = onlyReleased();
/** A host that answers every read except the live definition a write needs. */
const withoutLiveDefinitions = Layer.effect(
  HostFeatureFlagSources,
  Effect.map(HostFeatureFlagSources, (load) => async () => ({
    ...(await load()),
    liveConstantValue: () => Effect.fail(unclassifiedFlag()),
  }))
).pipe(Layer.provide(released));

describe.skipIf(!testDatabase)(
  "pass reminder campaigns in the administration handlers",
  () => {
    if (!testDatabase) return;
    const { db, pool, layer: database } = testDatabase;
    const now = Temporal.Now.instant();
    const kit = automationLifecycleTestKit(testDatabase, { now });
    const fixtures = workspaceFixtures(db);

    /** Serves the handlers on `host` while the process's own flags say `own`. */
    const serve = (host: Layer.Layer<HostFeatureFlagSources>, own: boolean) =>
      campaignApi(
        {
          layer: Layer.empty,
          settings: {
            ...ordinaryProviderSettings,
            ...sendingSettings,
            WORKSPACE_DEPLOYMENT_STAGE: "preview",
            POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
              [CoworkPassesReleaseGate.flag]: own,
            }),
          },
        },
        { database, featureFlags: host }
      );

    test("activates and resumes by the host's flags, never the process's own", async () => {
      await Effect.runPromise(
        fixtures
          .account("pass-reminder-host-flags", {
            id: administrator.id,
            email: administrator.email,
          })
          .pipe(
            Effect.andThen(
              fixtures.grantRole(administrator.id, "administrator")
            )
          )
      );
      const flow = {
        trigger,
        steps: [{ _tag: "Send", id: "send" }],
      } as const;
      const { campaignId } = await kit.seedDraft({
        flow: automationFlowFixture(flow),
      });
      const previewId = await kit.seedPreview(campaignId, {
        status: "completed",
      });
      const { fireAt } = nextPassReminderPreviewOccurrence(trigger, now);
      await pool.query(
        "update email_campaign_automation_previews set as_of = $2 where id = $1",
        [previewId, fireAt.toString()]
      );
      const status = async () =>
        (
          await pool.query<{ status: string }>(
            "select status from email_campaigns where id = $1",
            [campaignId]
          )
        ).rows[0]?.status;

      const openHost = await serve(released, false);
      const refusingHosts = [
        await serve(withheld, true),
        await serve(withoutLiveDefinitions, true),
      ];
      const refused = {
        success: { _tag: "Failure", error: { _tag: "OperationInputInvalid" } },
      };
      const done = { success: { _tag: "Success" } };
      const activation = { campaignId, previewId };

      const detail = (readinessBlockers: readonly unknown[]) => ({
        success: { _tag: "Success", output: { readinessBlockers } },
      });
      const unavailable = expect.objectContaining({
        code: "pass-reminders-unavailable",
      });
      for (const [operation, input] of [
        ["getAutomation", { campaignId }],
        ["updateAutomationFlow", { campaignId, flow }],
      ] as const) {
        expect(await openHost.run(operation, input)).toMatchObject(detail([]));
        for (const host of refusingHosts)
          expect(await host.run(operation, input)).toMatchObject(
            detail([unavailable])
          );
      }

      for (const host of refusingHosts)
        expect(await host.run("activateAutomation", activation)).toMatchObject(
          refused
        );
      expect(await status()).toBe("draft");
      expect(
        await openHost.run("activateAutomation", activation)
      ).toMatchObject(done);
      expect(await status()).toBe("active");

      expect(
        await openHost.run("pauseAutomation", { campaignId })
      ).toMatchObject(done);
      for (const host of refusingHosts)
        expect(
          await host.run("resumeAutomation", { campaignId })
        ).toMatchObject(refused);
      expect(await status()).toBe("paused");
      expect(
        await openHost.run("resumeAutomation", { campaignId })
      ).toMatchObject(done);
      expect(await status()).toBe("active");
    });
  }
);
