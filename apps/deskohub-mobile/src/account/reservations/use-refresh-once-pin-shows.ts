import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { AppState } from "react-native";

// How long to wait before asking again without an answer: offline, or when
// the server's clock is behind.
const upcomingRetryDelay = 30_000;
// The longest delay a timer takes.
const maximumTimerDelay = 2_147_483_647;

/**
 * Calls `refresh` once the PIN should show, and when the screen or app returns
 * after that. By the device's clock, so `refresh` decides whether to read.
 */
export const useRefreshOncePinShows = (shownAt: number, refresh: () => void) =>
  useFocusEffect(
    useCallback(() => {
      let timer: ReturnType<typeof setTimeout>;
      const refreshIfShown = () => {
        if (Date.now() >= shownAt) refresh();
      };
      const schedule = () => {
        const remaining = shownAt - Date.now();
        timer = setTimeout(
          () => {
            refreshIfShown();
            schedule();
          },
          remaining > 0
            ? Math.min(remaining, maximumTimerDelay)
            : upcomingRetryDelay
        );
      };
      refreshIfShown();
      schedule();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") refreshIfShown();
      });
      return () => {
        clearTimeout(timer);
        subscription.remove();
      };
    }, [shownAt, refresh])
  );
