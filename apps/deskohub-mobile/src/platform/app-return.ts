import { AppState, Platform } from "react-native";

/**
 * Calls `onReturn` when the customer comes back to the app: it enters the
 * foreground, or, in a browser, its tab shows again or its window gains
 * focus (a window beside another one never stops showing). One return can
 * call more than once. Returns the cleanup.
 */
export const onAppReturn = (onReturn: () => void): (() => void) => {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") onReturn();
  });
  if (Platform.OS !== "web") return () => subscription.remove();
  window.addEventListener("focus", onReturn);
  return () => {
    subscription.remove();
    window.removeEventListener("focus", onReturn);
  };
};
