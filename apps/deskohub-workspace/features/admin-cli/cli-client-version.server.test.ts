import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  automationsMinimumDhwVersion,
  CliClientCompatibility,
  CliInputInvalid,
  CliServiceUnavailable,
  campaignsMinimumDhwVersion,
  DhwVersion,
  dhwVersionHeader,
  invoicesMinimumDhwVersion,
  MinimumDhwVersion,
  OutdatedDhwRefusal,
  reservationsMinimumDhwVersion,
  teamTableMinimumDhwVersion,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { NodeHttpServer } from "@effect/platform-node";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api";
import {
  CliClientCompatibilityLive,
  collectMinimumDhwVersions,
  minimumDhwVersions,
} from "./cli-client-version";
import { handleWorkspaceAdminApiRequest } from "./workspace-admin-api.server";

const minimum = DhwVersion.make("1.20.0");
const groupMinimums: Partial<Record<string, DhwVersion>> = {
  campaigns: campaignsMinimumDhwVersion,
  automations: automationsMinimumDhwVersion,
};
const repeatVisitMinimum = DhwVersion.make("1.42.0");
const passReminderMinimum = DhwVersion.make("1.40.0");
const endpointMinimums: Partial<Record<string, DhwVersion>> = {
  "campaigns.listCampaignAudiences": repeatVisitMinimum,
  "campaigns.getCampaignAudience": repeatVisitMinimum,
  "campaigns.createCampaignAudience": repeatVisitMinimum,
  "campaigns.updateCampaignAudience": repeatVisitMinimum,
  "campaigns.archiveCampaignAudience": repeatVisitMinimum,
  "campaigns.unarchiveCampaignAudience": repeatVisitMinimum,
  "campaigns.countCampaignAudienceRecipients": repeatVisitMinimum,
  "campaigns.getCampaignSendStatus": repeatVisitMinimum,
  "automations.getAutomation": repeatVisitMinimum,
  "automations.updateAutomationFlow": repeatVisitMinimum,
  "automations.dryRunAutomation": repeatVisitMinimum,
  "automations.getAutomationDryRun": repeatVisitMinimum,
  "automations.activateAutomation": repeatVisitMinimum,
  "automations.pauseAutomation": repeatVisitMinimum,
  "automations.resumeAutomation": repeatVisitMinimum,
  "automations.archiveAutomation": repeatVisitMinimum,
  "automations.listAutomationVersions": passReminderMinimum,
  "automations.getAutomationVersion": repeatVisitMinimum,
  "automations.listAutomationRuns": passReminderMinimum,
  "automations.getAutomationRun": passReminderMinimum,
  "administration.listInvoices": invoicesMinimumDhwVersion,
  "administration.getInvoice": invoicesMinimumDhwVersion,
  "administration.listReservations": teamTableMinimumDhwVersion,
  "administration.getReservation": teamTableMinimumDhwVersion,
  "administration.getCustomer": teamTableMinimumDhwVersion,
  "administration.listCustomerReservations": teamTableMinimumDhwVersion,
  "administration.getDiscountDashboard": teamTableMinimumDhwVersion,
  "administration.mutateDiscounts": teamTableMinimumDhwVersion,
  "administration.cancelReservation": reservationsMinimumDhwVersion,
};

// A test-local API exercises header edge cases through the same middleware.
const TestApi = HttpApi.make("testApi")
  .add(
    HttpApiGroup.make("campaigns")
      .add(
        HttpApiEndpoint.get("listCampaigns", "/campaigns", {
          success: Schema.String,
        }).annotate(MinimumDhwVersion, Option.some(minimum))
      )
      .add(
        HttpApiEndpoint.post("createCampaign", "/campaigns", {
          success: Schema.String,
        })
      )
      .add(
        HttpApiEndpoint.get("listTemplates", "/templates", {
          success: Schema.String,
        }).annotate(MinimumDhwVersion, Option.none())
      )
      // An endpoint's own annotation overrides its group's.
      .annotate(MinimumDhwVersion, Option.some(minimum))
  )
  .add(
    HttpApiGroup.make("administration")
      .add(
        HttpApiEndpoint.get("listReservations", "/reservations", {
          success: Schema.String,
        })
      )
      .add(
        HttpApiEndpoint.get("listInvoices", "/invoices", {
          success: Schema.String,
        })
          .annotate(MinimumDhwVersion, Option.some(minimum))
          .annotate(OutdatedDhwRefusal, "CliServiceUnavailable")
      )
      .add(
        HttpApiEndpoint.post("cancelReservation", "/cancellations", {
          payload: Schema.Struct({
            sendCancellationEmail: Schema.Boolean,
          }),
          success: Schema.String,
        })
          .annotate(HttpApi.PayloadParseOptions, {
            errors: "all",
            onExcessProperty: "error",
          })
          .annotate(MinimumDhwVersion, Option.some(minimum))
          .annotate(OutdatedDhwRefusal, "CliServiceUnavailable")
      )
  )
  .middleware(CliClientCompatibility);

const handleTestRequest = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(
      Layer.mergeAll(
        HttpApiBuilder.group(TestApi, "campaigns", (handlers) =>
          handlers
            .handle("listCampaigns", () => Effect.succeed("listed"))
            .handle("createCampaign", () => Effect.succeed("created"))
            .handle("listTemplates", () => Effect.succeed("listed"))
        ),
        HttpApiBuilder.group(TestApi, "administration", (handlers) =>
          handlers
            .handle("listReservations", () => Effect.succeed("listed"))
            .handle("listInvoices", () => Effect.succeed("listed"))
            .handle("cancelReservation", () => Effect.succeed("cancelled"))
        )
      )
    ),
    // Each group captures the middleware when it's built.
    Layer.provide(CliClientCompatibilityLive),
    Layer.provide(NodeHttpServer.layerHttpServices)
  ),
  { disableLogger: true }
).handler;

const request = (
  method: "GET" | "POST",
  path: string,
  version: string | undefined
) =>
  handleTestRequest(
    new Request(`https://workspace.deskohub.test${path}`, {
      method,
      headers: version === undefined ? {} : { [dhwVersionHeader]: version },
    })
  );

const operations = [
  ["GET", "/campaigns"],
  ["POST", "/campaigns"],
] as const;

describe("dhw client version", () => {
  test.each([
    ["no header", undefined],
    ["an older version", "1.19.9"],
    ["a prerelease of the minimum", "1.20.0-rc.1"],
    ["a malformed version", "v1.20"],
  ])(
    "rejects %s on a campaign read and write with a minimum",
    async (_, version) => {
      for (const [method, path] of operations) {
        const response = await request(method, path, version);

        expect(response.status).toBe(400);
        expect(
          Schema.decodeUnknownSync(CliInputInvalid)(await response.json())
        ).toMatchObject({
          message:
            "This dhw version is too old for email campaigns. Run `dhw update`.",
        });
      }
    }
  );

  test.each([
    ["no header", undefined],
    ["an older version", "1.19.9"],
  ])(
    "refuses %s with an error released binaries already decode where the operation says so",
    async (_, version) => {
      const response = await request("GET", "/invoices", version);

      expect(response.status).toBe(503);
      expect(
        Schema.decodeUnknownSync(CliServiceUnavailable)(await response.json())
      ).toBeInstanceOf(CliServiceUnavailable);
    }
  );

  test("refuses an older version's payload before decoding it strictly", async () => {
    const cancel = (version: string) =>
      handleTestRequest(
        new Request("https://workspace.deskohub.test/cancellations", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [dhwVersionHeader]: version,
          },
          body: JSON.stringify({ sendCancellationEmail: true, unknown: true }),
        })
      );

    const outdated = await cancel("1.19.9");
    expect(outdated.status).toBe(503);
    expect(
      Schema.decodeUnknownSync(CliServiceUnavailable)(await outdated.json())
    ).toBeInstanceOf(CliServiceUnavailable);
    // The current version reaches the strict decode, which rejects the
    // unknown field.
    expect((await cancel("1.20.0")).status).toBe(400);
  });

  test("serves the minimum where an operation refuses with a service error", async () => {
    const response = await request("GET", "/invoices", "1.20.0");

    expect(response.status).toBe(200);
  });

  test.each([
    ["the minimum", "1.20.0"],
    ["a newer version", "1.21.0"],
    ["a pull-request build of the minimum", "1.20.0+pr.743.abc1234"],
  ])("accepts %s on a campaign read and write", async (_, version) => {
    for (const [method, path] of operations) {
      const response = await request(method, path, version);

      expect(response.status).toBe(200);
    }
  });

  test.each([
    ["no header", undefined],
    ["an older version", "1.0.0"],
    ["a malformed version", "development"],
  ])("lets %s call an operation without a minimum", async (_, version) => {
    for (const path of ["/reservations", "/templates"]) {
      const response = await request("GET", path, version);

      expect(response.status).toBe(200);
      expect(await response.json()).toBe("listed");
    }
  });

  test("lists each operation's minimum by group and endpoint", () => {
    expect(collectMinimumDhwVersions(TestApi)).toEqual({
      "campaigns.listCampaigns": minimum,
      "campaigns.createCampaign": minimum,
      "administration.listInvoices": minimum,
      "administration.cancelReservation": minimum,
    });
  });

  test("reports each operation's minimum and none elsewhere", async () => {
    const expectedMinimums: Record<string, DhwVersion> = {};
    HttpApi.reflect(WorkspaceAdminApi, {
      onGroup: () => undefined,
      onEndpoint: ({ group, endpoint, mergedAnnotations }) => {
        const endpointMinimum = Context.get(
          mergedAnnotations,
          MinimumDhwVersion
        );
        const reference = `${group.identifier}.${endpoint.identifier}`;
        const expectedMinimum =
          endpointMinimums[reference] ?? groupMinimums[group.identifier];
        if (expectedMinimum !== undefined) {
          expect(endpointMinimum).toEqual(Option.some(expectedMinimum));
          expectedMinimums[reference] = expectedMinimum;
        } else {
          expect(endpointMinimum).toEqual(Option.none());
        }
      },
    });

    const response = await handleWorkspaceAdminApiRequest(
      new Request("https://workspace.deskohub.test/api/v1/cli/info", {
        headers: { [dhwVersionHeader]: "not-a-version" },
      })
    );

    expect(minimumDhwVersions).toEqual(expectedMinimums);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      apiVersion: "v1",
      service: "deskohub-workspace",
      minimumDhwVersions: expectedMinimums,
    });
  });
});
