import { expect, test } from "bun:test";
import {
  CheckoutRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Schema } from "effect";
import { Rpc, RpcMessage, RpcSerialization } from "effect/rpc";
import baseline from "../../workspace-rpc/fixtures/checkout-baseline.json" with {
  type: "json",
};
import expected from "../../workspace-rpc/fixtures/open-pay-state-sample.json" with {
  type: "json",
};
import {
  decodeSignedPayState,
  signedPayStateSchema,
} from "./features/checkout/backend/checkout/pay-state";

test("recorded open PayState replies decode with the checkout consumer schema", async () => {
  const decoded = await Effect.runPromise(
    Effect.gen(function* () {
      const rpc = CheckoutRpcs.requests.get("Checkout.openPayState");
      if (!rpc) return yield* Effect.die("Open PayState RPC is unavailable");

      const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
      const payload = yield* Schema.decodeUnknownEffect(
        codecFor(rpc.successSchema)
      )(Buffer.from(baseline["Checkout.openPayState/success/0"], "hex"));
      const [message] = makeUnsafe().decode(
        Buffer.from(baseline["Checkout.openPayState/exit/success/0"], "hex")
      );
      const frame = yield* Schema.decodeUnknownEffect(RpcMessage.EncodedSchema)(
        message
      );
      if (frame._tag !== "Exit")
        return yield* Effect.die("Expected Exit frame");

      const exit = yield* Schema.decodeUnknownEffect(
        codecFor(Rpc.exitSchema(rpc))
      )(frame.exit);
      if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);

      return yield* Effect.forEach([payload, exit.value], (value) =>
        decodeSignedPayState(value).pipe(
          Effect.flatMap(Schema.encodeEffect(signedPayStateSchema))
        )
      );
    }).pipe(Effect.provide(WorkspaceRpcSerialization))
  );
  expect<unknown>(decoded).toEqual([expected, expected]);
});
