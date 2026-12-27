import { expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  CapabilityExchange,
  CapabilityExchangeRejected,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import {
  capturedCloudLog,
  expectNothingPersonal,
} from "../../../shared/testing/cloud-log-fixtures";
import { exchangeCapability } from "./exchange-capability";
import { createReservationAccessToken } from "./reservation-access-token";

const secret = "synthetic reservation capability test key";
const orderId = workspaceReservationIdSchema.make("synthetic-order");
const token = await Effect.runPromise(
  createReservationAccessToken({ orderId, locale: "cs-CZ" }, { secret })
);

const refuse = async (
  input: Partial<Record<"kind" | "orderId" | "token", string>>,
  settings: Record<string, string> = { RESERVATION_ACCESS_TOKEN_SECRET: secret }
) => {
  const { lines, layer } = capturedCloudLog();
  const error = await Schema.decodeUnknownEffect(CapabilityExchange)({
    kind: "reservation-access",
    locale: "cs-CZ",
    orderId,
    token,
    ...input,
  }).pipe(
    Effect.flatMap(exchangeCapability),
    Effect.flip,
    Effect.provide(
      Layer.merge(
        layer,
        ConfigProvider.layer(ConfigProvider.fromUnknown(settings))
      )
    ),
    Effect.runPromise
  );
  expect(error).toBeInstanceOf(CapabilityExchangeRejected);
  return lines;
};

for (const [name, input] of [
  ["for another booking", { orderId: "different-order" }],
  ["posing as an invitation", { kind: "invitation" }],
  ["that was changed", { token: `${token.slice(0, -4)}AAAA` }],
] as const) {
  test(`refuses a link ${name} without logging it`, async () => {
    expect(await refuse(input)).toEqual([]);
  });
}

test("logs signing keys that are missing", async () => {
  const lines = await refuse({}, {});
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "").severity).toBe("ERROR");
  expect(lines[0]).toContain('"missing-secret"');
  expect(lines[0]).not.toContain(token);
  expectNothingPersonal(lines);
});
