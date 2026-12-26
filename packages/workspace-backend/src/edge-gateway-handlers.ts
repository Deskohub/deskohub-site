import {
  Caller,
  EdgeGatewayRpcs,
  GatewaySurfaceRejected,
  type HttpExchangeMethod,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { Effect, Stream } from "effect";
import { authReleaseHeaders } from "./features/account/auth/auth-release-headers";
import { ContainerAuthGateway } from "./features/account/auth/container-auth";
import { forwardBetterAuth } from "./features/account/auth/forward-better-auth";
import { forwardAnonymisingExchange } from "./features/account/backend/forward-anonymising-exchange";
import { AdminApiGateway } from "./features/admin-cli/admin-api-gateway";
import { AgentToolsGateway } from "./features/agent-tools/agent-tools-gateway";
import { WebMcpGateway } from "./features/agent-tools/web-mcp-gateway";
import { CustomerApiGateway } from "./features/customer-api/customer-api-gateway";
import { forwardExchange } from "./shared/edge-gateway/forward-exchange";

const unconfiguredOrigin = "https://unconfigured.invalid";

const unavailable = async () => new Response(null, { status: 503 });

const customerApiRoutes = [
  {
    pathPrefix: "/api/customer/",
    methods: new Set<HttpExchangeMethod>(
      httpExchangePolicies["customer-api"].methods
    ),
  },
];

const agentToolsRoutes = [
  {
    pathname: "/api/mcp",
    methods: new Set<HttpExchangeMethod>(
      httpExchangePolicies["agent-tools"].methods
    ),
  },
];

const adminApiRoutes = [
  {
    pathPrefix: "/api/v1/cli/",
    methods: new Set<HttpExchangeMethod>(
      httpExchangePolicies["admin-api"].methods
    ),
  },
];

const webMcpRoutes = [
  {
    pathname: "/api/mcp/web",
    methods: new Set<HttpExchangeMethod>(
      httpExchangePolicies["web-mcp"].methods
    ),
  },
];

/** Forwards each edge exchange to the handler of the surface it names. */
export const EdgeGatewayRpcHandlers = EdgeGatewayRpcs.toLayer(
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    const customerApi = yield* CustomerApiGateway;
    const agentTools = yield* AgentToolsGateway;
    const adminApi = yield* AdminApiGateway;
    const webMcp = yield* WebMcpGateway;
    const publicOrigin = auth?.publicOrigin ?? unconfiguredOrigin;
    return EdgeGatewayRpcs.of({
      "EdgeGateway.forward": (exchange) =>
        Effect.flatMap(Caller, ({ clientAddress, userAgent }) => {
          switch (exchange.surface) {
            case "better-auth":
              return forwardBetterAuth(exchange, {
                publicOrigin,
                handler: auth?.handler ?? unavailable,
                releaseHeaders: authReleaseHeaders,
                clientAddress,
                userAgent,
              });
            case "customer-api":
              return forwardAnonymisingExchange(exchange, {
                surface: "customer-api",
                routes: customerApiRoutes,
                publicOrigin,
                handler:
                  auth === null || customerApi === null
                    ? unavailable
                    : customerApi,
                clientAddress,
                userAgent,
              });
            case "agent-tools":
              return forwardExchange(exchange, {
                surface: "agent-tools",
                routes: agentToolsRoutes,
                publicOrigin,
                handler: agentTools ?? unavailable,
                clientAddress,
                userAgent,
              });
            case "admin-api":
              return forwardExchange(exchange, {
                surface: "admin-api",
                routes: adminApiRoutes,
                publicOrigin,
                handler:
                  auth === null || adminApi === null ? unavailable : adminApi,
                clientAddress,
                userAgent,
              });
            case "web-mcp":
              return forwardExchange(exchange, {
                surface: "web-mcp",
                routes: webMcpRoutes,
                publicOrigin,
                handler: webMcp ?? unavailable,
                clientAddress,
                userAgent,
              });
            default:
              return Effect.fail(new GatewaySurfaceRejected());
          }
        }),
      // No surface streams yet; each one opts in as its route moves here.
      "EdgeGateway.forwardStream": () =>
        Stream.fail(new GatewaySurfaceRejected()),
    });
  })
);
