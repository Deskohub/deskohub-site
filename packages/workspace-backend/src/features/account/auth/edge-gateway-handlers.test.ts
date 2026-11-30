import { expect, test } from "bun:test";
import {
  EdgeGatewayRpcs,
  type HttpExchangeRequest,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Cause, Context, Effect, Exit, Layer, Option, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import { ContainerAuthGateway } from "./container-auth";
import { EdgeGatewayRpcHandlers } from "./edge-gateway-handlers";

const surfaces: (typeof HttpExchangeRequest.Type)["surface"][] = [
  "better-auth",
  "customer-api",
  "admin-api",
  "agent-tools",
];

const forwardStream = (exchange: typeof HttpExchangeRequest.Type) =>
  Effect.runPromise(
    RpcTest.makeClient(EdgeGatewayRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        Stream.runCollect(client("EdgeGateway.forwardStream", exchange)).pipe(
          Effect.exit
        )
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          EdgeGatewayRpcHandlers,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.succeedContext(Context.make(ContainerAuthGateway, null))
          )
        )
      )
    )
  );

for (const surface of surfaces) {
  test(`rejects streamed ${surface} exchanges as a typed failure`, async () => {
    const exit = await forwardStream({
      surface,
      method: "POST",
      pathAndQuery: "/api/auth/sign-in/magic-link",
      headers: [],
    });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(false);
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe(
        "GatewaySurfaceRejected"
      );
    }
  });
}
