import {
  customerApiPathPrefix,
  WorkspaceCustomerApiWithTeamTable,
} from "@deskohub/workspace-customer-api";
import { OpenApi } from "effect/http-api";
import { customerMcpServerPath } from "@/features/account/customer-agent-routes";
import {
  getWorkspaceCanonicalUrl,
  workspaceSiteOrigin,
} from "@/shared/utils/site-constants";
import { markUnindexedResponse } from "@/shared/utils/unindexed-response";

export const openApiDocumentPath = "/openapi.json";
export const apiCatalogPath = "/.well-known/api-catalog";

/** The RFC 9727 profile the catalog declares in its media type. */
const apiCatalogProfile = "https://www.rfc-editor.org/info/rfc9727";

/**
 * The customer API's OpenAPI document, the contract the recorded golden
 * pins, with the site's origin as its server.
 */
export const customerApiOpenApiDocument = () => ({
  ...OpenApi.fromApi(WorkspaceCustomerApiWithTeamTable),
  servers: [{ url: workspaceSiteOrigin }],
});

/**
 * The RFC 9727 API catalog: the customer HTTP API with its OpenAPI
 * description, and the MCP server.
 */
export const apiCatalog = () => {
  const openApiUrl = getWorkspaceCanonicalUrl(openApiDocumentPath);
  const customerApiUrl = getWorkspaceCanonicalUrl(customerApiPathPrefix);
  const mcpServerUrl = getWorkspaceCanonicalUrl(customerMcpServerPath);

  return {
    linkset: [
      {
        anchor: getWorkspaceCanonicalUrl(apiCatalogPath),
        item: [{ href: customerApiUrl }, { href: mcpServerUrl }],
      },
      {
        anchor: customerApiUrl,
        "service-desc": [
          { href: openApiUrl, type: "application/vnd.oai.openapi+json" },
        ],
      },
    ],
  };
};

export const serveOpenApiDocument = () =>
  markUnindexedResponse(Response.json(customerApiOpenApiDocument()));

const apiCatalogHeaders = () => ({
  "Content-Type": `application/linkset+json; profile="${apiCatalogProfile}"`,
  Link: `<${getWorkspaceCanonicalUrl(apiCatalogPath)}>; rel="api-catalog"`,
});

export const serveApiCatalog = () =>
  markUnindexedResponse(
    new Response(JSON.stringify(apiCatalog()), {
      headers: apiCatalogHeaders(),
    })
  );

/** RFC 9727 §2: a HEAD request finds the catalog through its Link header. */
export const serveApiCatalogHead = () =>
  markUnindexedResponse(
    new Response(null, {
      headers: apiCatalogHeaders(),
    })
  );
