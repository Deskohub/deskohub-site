import { describe, expect, test } from "bun:test";
import {
  AdministrationCampaignAudienceId,
  EmailId,
} from "@deskohub/workspace-admin-api";
import {
  automatedCampaignFixture,
  automationAudienceFixture,
  automationDetailFixture,
} from "./automation-detail.test-utils";
import { automationReadinessBlockers } from "./automation-readiness";

const audienceId = AdministrationCampaignAudienceId.make("aud-1");

describe("automationReadinessBlockers", () => {
  test("lists flow, audience, and email blockers on a brand-new title-only automation", () => {
    const blockers = automationReadinessBlockers({
      campaign: automatedCampaignFixture("Title only", {
        audienceId: null,
        locales: [],
      }),
      automation: automationDetailFixture({ flow: null, trigger: null }),
      audience: null,
    });

    expect(blockers.map(({ kind, section }) => [kind, section])).toEqual([
      ["missing-flow", "flow"],
      ["missing-audience", "email"],
      ["missing-email", "email"],
    ]);
  });

  test("returns no blockers when flow, active audience, and Czech email are set", () => {
    const blockers = automationReadinessBlockers({
      campaign: automatedCampaignFixture("Ready", {
        audienceId,
        locales: ["cs-CZ"],
      }),
      automation: automationDetailFixture(),
      audience: automationAudienceFixture(audienceId, "Regulars"),
    });

    expect(blockers).toEqual([]);
  });

  test("allows English-only email when the audience is restricted to English speakers", () => {
    const audience = {
      ...automationAudienceFixture(audienceId, "English only"),
      filter: {
        _tag: "Group" as const,
        operator: "and" as const,
        filters: [
          {
            _tag: "Condition" as const,
            attribute: "locale" as const,
            operator: "anyOf" as const,
            value: ["en-US" as const],
          },
        ],
      },
    };
    const blockers = automationReadinessBlockers({
      campaign: automatedCampaignFixture("EN only", {
        audienceId,
        locales: ["en-US"],
      }),
      automation: automationDetailFixture(),
      audience,
    });

    expect(blockers).toEqual([]);
  });

  test("flags missing Czech fallback, archived audience, unavailable linked email, and pass reminder purpose", () => {
    expect(
      automationReadinessBlockers({
        campaign: automatedCampaignFixture("Missing cs", {
          audienceId,
          locales: ["en-US"],
        }),
        automation: automationDetailFixture(),
        audience: automationAudienceFixture(audienceId, "All"),
      }).map(({ kind }) => kind)
    ).toEqual(["missing-fallback-content"]);

    expect(
      automationReadinessBlockers({
        campaign: automatedCampaignFixture("Unavailable link", {
          audienceId,
          emailId: EmailId.make("019c0000-0000-7000-8000-000000000001"),
          locales: [],
        }),
        automation: automationDetailFixture(),
        audience: automationAudienceFixture(
          audienceId,
          "Archived",
          "2026-09-01T00:00:00.000Z"
        ),
      }).map(({ kind }) => kind)
    ).toEqual(["archived-audience", "linked-email-unavailable"]);

    expect(
      automationReadinessBlockers({
        campaign: automatedCampaignFixture("Operational pass reminder", {
          purpose: "operational",
          audienceId,
          locales: ["cs-CZ"],
        }),
        automation: automationDetailFixture({
          trigger: { kind: "entry-pack-expiring", frequency: null },
        }),
        audience: automationAudienceFixture(audienceId, "All"),
      }).map(({ kind }) => kind)
    ).toEqual(["pass-reminder-purpose"]);
  });

  test("returns no blockers for archived or already-published automations", () => {
    const incomplete = automatedCampaignFixture("Incomplete", {
      audienceId: null,
      locales: [],
    });
    expect(
      automationReadinessBlockers({
        campaign: incomplete,
        automation: automationDetailFixture({
          status: "archived",
          flow: null,
          trigger: null,
        }),
        audience: null,
      })
    ).toEqual([]);
    expect(
      automationReadinessBlockers({
        campaign: incomplete,
        automation: automationDetailFixture({
          activation: { _tag: "Published" },
          flow: null,
          trigger: null,
        }),
        audience: null,
      })
    ).toEqual([]);
  });
});
