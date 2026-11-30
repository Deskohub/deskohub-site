import {
  Caller,
  EdgeGatewayRpcs,
  GatewaySurfaceRejected,
} from "@deskohub/workspace-rpc";
import { Effect, Stream } from "effect";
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
      // No surface streams yet; each one opts in as its route moves here.
      "EdgeGateway.forwardStream": () =>
        Stream.fail(new GatewaySurfaceRejected()),
    });
  })
);
