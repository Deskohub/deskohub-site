import { afterEach, describe, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { act } from "react";
import type { AuthSessionState } from "../auth/auth-session-state";
import { clientRoot } from "../testing/client-root";
import { eventually, quietly } from "../testing/eventually";
import {
  fakeDeviceCapabilities,
  makeFakeDevice,
} from "./testing/fake-customer-data";

let session: AuthSessionState = { status: "restoring" };
mock.module("../auth/use-auth-session", () => ({
  useAuthSession: () => session,
}));
const device = makeFakeDevice();
mock.module("./device-capabilities-layer", () => ({
  deviceCapabilitiesLayer: fakeDeviceCapabilities(device),
}));
const { CustomerDataExitCleanup } = await import("./customer-data-exit");
const { accountStorageKey } = await import("./account-scoped-storage");

describe("CustomerDataExitCleanup", () => {
  const { render } = clientRoot();
  afterEach(() => render(null));
  const stored = accountStorageKey("deskohub.booking.test", {
    apiOrigin: "https://app.invalid",
    accountId: "ada",
  });
  const show = async (state: AuthSessionState) => {
    session = state;
    await render(<CustomerDataExitCleanup>{null}</CustomerDataExitCleanup>);
  };

  test("a failed read keeps the account's data until an answer ends the session", async () => {
    device.storage.set(stored, "kept");
    await show({ status: "restoring" });
    await show({ status: "unconfirmed" });
    await act(() => Effect.runPromise(quietly));
    expect(device.storage.has(stored)).toBe(true);

    await show({ status: "signed-out" });
    await act(() =>
      Effect.runPromise(eventually(() => !device.storage.has(stored)))
    );
  });
});
