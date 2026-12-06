// Bun skips dot directories when it collects tests, so the `.well-known`
// route is covered here, next to its handler.

import { describe, expect, test } from "bun:test";
import { WorkspaceCustomerApiWithTeamTable } from "@deskohub/workspace-customer-api";
import { OpenApi } from "effect/http-api";
import { GET, HEAD } from "@/app/.well-known/api-catalog/route";
import { GET as getOpenApi } from "@/app/openapi.json/route";

describe("API catalog", () => {
  test("links the customer API to its OpenAPI document and lists the MCP server", async () => {
    const response = GET();
    expect(response.headers.get("Content-Type")).toStartWith(
      "application/linkset+json"
    );
    expect(await response.json()).toEqual({
      linkset: [
        {
          anchor: "https://workspace.deskohub.cz/.well-known/api-catalog",
          item: [
            { href: "https://workspace.deskohub.cz/api/customer" },
            { href: "https://workspace.deskohub.cz/api/mcp" },
          ],
        },
        {
          anchor: "https://workspace.deskohub.cz/api/customer",
          "service-desc": [
            {
              href: "https://workspace.deskohub.cz/openapi.json",
              type: "application/vnd.oai.openapi+json",
            },
          ],
        },
      ],
    });
  });

  test("names itself in the Link header on HEAD", () => {
    expect(HEAD().headers.get("Link")).toContain('rel="api-catalog"');
  });
});

describe("openapi.json", () => {
  test("serves the customer API contract with the site as its server", async () => {
    const document = await getOpenApi().json();
    const { servers, ...contract } = document;
    expect(servers).toEqual([{ url: "https://workspace.deskohub.cz" }]);
    expect(contract).toEqual(
      JSON.parse(
        JSON.stringify(OpenApi.fromApi(WorkspaceCustomerApiWithTeamTable))
      )
    );
  });
});
