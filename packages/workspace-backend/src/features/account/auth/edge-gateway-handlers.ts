import { Caller, EdgeGatewayRpcs } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { ContainerAuthGateway } from "./container-auth";
import { forwardBetterAuth } from "./forward-better-auth";

export const EdgeGatewayRpcHandlers = EdgeGatewayRpcs.toLayer(
  Effect.gen(function* () {
    const gateway = yield* ContainerAuthGateway;
    return EdgeGatewayRpcs.of({
      "EdgeGateway.forward": (exchange) =>
        Effect.flatMap(Caller, ({ clientAddress, userAgent }) =>
          forwardBetterAuth(exchange, {
            publicOrigin:
              gateway?.publicOrigin ?? "https://unconfigured.invalid",
            handler:
              gateway?.handler ??
              (async () => new Response(null, { status: 503 })),
            clientAddress,
            userAgent,
          })
        ),
    });
  })
);
