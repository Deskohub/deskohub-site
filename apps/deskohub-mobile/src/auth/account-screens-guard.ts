import { useState } from "react";
import { Platform } from "react-native";
import type { AuthSessionState } from "./auth-session-state";

/**
 * Whether the signed-in screens' routes are open. They are while signed in,
 * and in a browser also until a session read has first said whether anyone
 * is signed in: a failed first read then keeps the route, which shows
 * `SessionUnconfirmedScreen` instead of redirecting a signed-in customer to
 * sign-in. The native app restores its stored session without the server, so
 * a failed read without one means signed out there.
 */
export const useAccountScreensOpen = (session: AuthSessionState): boolean => {
  const [answered, setAnswered] = useState(false);
  if (
    !answered &&
    session.status !== "restoring" &&
    session.status !== "unconfirmed"
  ) {
    setAnswered(true);
  }
  if (session.status === "signed-in") return true;
  return (
    Platform.OS === "web" &&
    !answered &&
    (session.status === "restoring" || session.status === "unconfirmed")
  );
};
