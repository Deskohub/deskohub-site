import { expect, test } from "bun:test";
import { Layer } from "effect";
import type { ContainerAuthGateway } from "../account/auth/container-auth";
import type { CustomerContainerServices } from "../customer-api/customer-container-services";
import type { AgentToolViewDocuments } from "./agent-tool-view";
import { WebMcpGatewayContainer } from "./web-mcp-container";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGateway
  | CustomerContainerServices
  | AgentToolViewDocuments;

const onlyAllowed: [Layer.Services<typeof WebMcpGatewayContainer>] extends [
  Allowed,
]
  ? true
  : false = true;

test("importing the WebMCP gateway builds nothing", () => {
  expect(onlyAllowed).toBe(true);
  expect(Layer.isLayer(WebMcpGatewayContainer)).toBe(true);
});
