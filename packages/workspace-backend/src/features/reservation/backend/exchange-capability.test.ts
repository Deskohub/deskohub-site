import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  CapabilityExchange,
  CapabilityExchangeRejected,
} from "@deskohub/workspace-rpc";
import { Cause, ConfigProvider, Effect, Exit, Layer, Schema } from "effect";
import { capturedCloudLog } from "../../../shared/testing/cloud-log-fixtures";
import { exchangeCapability } from "./exchange-capability";
import { createReservationAccessToken } from "./reservation-access-token";

const secret = "synthetic reservation capability test key";
const orderId = workspaceReservationIdSchema.make("synthetic-order");
const token = await Effect.runPromise(
  createReservationAccessToken({ orderId, locale: "cs-CZ" }, { secret })
);

const exchange = async (
  input: Partial<Record<"kind" | "orderId" | "token", string>>,
  settings: Record<string, string> = { RESERVATION_ACCESS_TOKEN_SECRET: secret }
) => {
  const { lines, layer } = capturedCloudLog();
  const exit = await Schema.decodeUnknownEffect(CapabilityExchange)({
    kind: "reservation-access",
    locale: "cs-CZ",
    orderId,
    token,
    ...input,
  }).pipe(
    Effect.flatMap(exchangeCapability),
    Effect.exit,
    Effect.provide(
      Layer.merge(
        layer,
        ConfigProvider.layer(ConfigProvider.fromUnknown(settings))
      )
    ),
    Effect.runPromise
  );
  return { exit, lines };
};

for (const [name, input] of [
  ["for another booking", { orderId: "different-order" }],
  ["posing as an invitation", { kind: "invitation" }],
  ["that was changed", { token: `${token.slice(0, -4)}AAAA` }],
] as const) {
  test(`refuses a link ${name} without logging it`, async () => {
    const { exit, lines } = await exchange(input);
    expect(exit).toEqual(Exit.fail(new CapabilityExchangeRejected()));
    expect(lines).toEqual([]);
  });
}

test("crashes instead of refusing the link when signing keys are missing", async () => {
  const { exit } = await exchange({}, {});
  assert(Exit.isFailure(exit));
  expect(Cause.hasFails(exit.cause)).toBe(false);
  expect(Cause.hasDies(exit.cause)).toBe(true);
  expect(Cause.pretty(exit.cause)).not.toContain(token);
});
