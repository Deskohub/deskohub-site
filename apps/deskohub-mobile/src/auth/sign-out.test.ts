import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import * as SecureStore from "expo-secure-store";
import { pendingSignInKey } from "./pending-sign-in.service";
import { signOut } from "./sign-out";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The guard would otherwise use up and refuse another account's link that
// the customer signed out to open.
test.each([
  ["answers", async () => Response.json({ success: true })],
  ["fails", async () => Response.json({}, { status: 503 })],
] as const)(
  "signing out ends an unfinished reauthentication when the server %s",
  async (_case, answer) => {
    globalThis.fetch = answer as unknown as typeof fetch;
    await SecureStore.setItemAsync(pendingSignInKey, "{}");

    await Effect.runPromiseExit(signOut);

    expect(await SecureStore.getItemAsync(pendingSignInKey)).toBeNull();
  }
);
