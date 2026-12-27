import { describe, expect, mock, test } from "bun:test";
import type { ReactElement } from "react";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import type { AuthSessionState } from "./auth-session-state";
import { SessionUnconfirmedScreen } from "./session-unconfirmed-screen";

let session: AuthSessionState = { status: "unconfirmed" };
mock.module("./use-auth-session", () => ({ useAuthSession: () => session }));
mock.module("expo-router", () => expoRouterStandIn());
// What a confirmed session mounts; none of it belongs in these states, and
// Bun can't load its native modules.
const signedInOnly = () => {
  throw new Error("Only a confirmed session mounts this.");
};
mock.module("../account/reservations/reservations-refresh-root", () => ({
  ReservationsRefreshRoot: signedInOnly,
}));
mock.module("../consent/account-consent-sync-root", () => ({
  AccountConsentSyncRoot: signedInOnly,
}));
mock.module("../customer-api/customer-data-provider", () => ({
  CustomerDataProvider: signedInOnly,
}));
mock.module("../navigation/navigation-rail", () => ({
  NavigationRail: signedInOnly,
  navigationRailWidth: 0,
}));
const { default: AccountLayout } = await import("../../app/(account)/_layout");

describe("the signed-in screens' layout", () => {
  const shownFor = (state: AuthSessionState) => {
    session = state;
    return AccountLayout() as ReactElement | null;
  };

  test("offers the session read again until it is confirmed", () => {
    expect(shownFor({ status: "unconfirmed" })?.type).toBe(
      SessionUnconfirmedScreen
    );
    expect(shownFor({ status: "restoring" })?.type).toBe(
      SessionUnconfirmedScreen
    );
  });

  test("shows nothing of a refused or ended session", () => {
    expect(shownFor({ status: "refused" })).toBeNull();
    expect(shownFor({ status: "signed-out" })).toBeNull();
  });
});
