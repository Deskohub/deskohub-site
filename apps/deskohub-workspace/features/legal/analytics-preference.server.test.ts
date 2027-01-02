import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { Effect } from "effect";

const actualWorkspaceEffect = await import("@/shared/backend/workspace-effect");
mock.module("@/shared/backend/workspace-effect", () => ({
  ...actualWorkspaceEffect,
  runWorkspaceEffect: () => (effect: Effect.Effect<unknown>) =>
    Effect.runPromise(effect),
}));
let answer: Effect.Effect<unknown, { readonly _tag: string }>;
mock.module("./backend/legal-transport.server", () => ({
  readAccountAnalyticsPreference: () => Effect.suspend(() => answer),
}));
const { getAnalyticsPreference } = await import(
  "./analytics-preference.server"
);

test.each([true, false])(
  "gives the page the choice without the account that made it (granted %p)",
  async (granted) => {
    answer = Effect.succeed({
      status: "available",
      granted,
      accountId: "synthetic-account",
    });
    expect(await getAnalyticsPreference("en-US")).toStrictEqual({
      status: "available",
      granted,
    });
  }
);

test("keeps a signed-out visitor apart from an unreadable preference", async () => {
  answer = Effect.succeed({ status: "signed-out" });
  expect(await getAnalyticsPreference("en-US")).toStrictEqual({
    status: "signed-out",
  });
  answer = Effect.fail({ _tag: "SyntheticFailure" });
  expect(await getAnalyticsPreference("en-US")).toStrictEqual({
    status: "unavailable",
  });
});
