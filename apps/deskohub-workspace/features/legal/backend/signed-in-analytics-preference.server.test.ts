import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { Effect, Layer, Option } from "effect";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";

let session: CustomerAccountSession | null;
let preference: Effect.Effect<
  | { readonly status: "signed-out" }
  | { readonly status: "available"; readonly granted: boolean },
  Error
>;

mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({
    CustomerAuthentication: class extends CustomerAuthentication {
      static Default = Layer.succeed(CustomerAuthentication, {
        currentUser: Effect.sync(() => session),
      });
    },
  })
);
mock.module("./legal-transport.server", () => ({
  readAccountAnalyticsPreference: () => Effect.suspend(() => preference),
}));

const { readSignedInAnalyticsPreference } = await import(
  "./signed-in-analytics-preference.server"
);
const read = () => Effect.runPromise(readSignedInAnalyticsPreference("en-US"));

beforeEach(() => {
  session = testCustomerSession;
  preference = Effect.succeed({ status: "available", granted: false });
});

test.each([true, false])(
  "names the account that holds the preference (granted %p)",
  async (granted) => {
    preference = Effect.succeed({ status: "available", granted });

    expect(await read()).toEqual(
      Option.some({ accountId: testCustomerSession.accountId, granted })
    );
  }
);

test("confirms nothing without a usable account", async () => {
  session = null;
  expect(await read()).toEqual(Option.none());

  session = { ...testCustomerSession, deletionRequested: true };
  expect(await read()).toEqual(Option.none());

  // The session ended between the two reads.
  session = testCustomerSession;
  preference = Effect.succeed({ status: "signed-out" });
  expect(await read()).toEqual(Option.none());
});

test("fails rather than reads as withdrawn while the account can't be read", async () => {
  preference = Effect.fail(new Error("Synthetic ledger failure"));

  await expect(read()).rejects.toThrow();
});
