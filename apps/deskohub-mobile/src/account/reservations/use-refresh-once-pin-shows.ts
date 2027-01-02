import { useFocusEffect } from "expo-router";
import { useCallback, useRef } from "react";
import { AppState } from "react-native";

const minute = 60_000;
// The longest delay a timer takes.
const maximumTimerDelay = 2_147_483_647;

/** The answers that came too early though the device's clock said it was time. */
interface EarlyAnswers {
  readonly shownAt: number;
  readonly count: number;
  readonly lastAt: number;
}

/**
 * When to ask again. The server tells the time the PIN shows, not how long
 * that is, so an early answer means that the device's clock is ahead: each one
 * doubles the wait, up to a quarter of an hour.
 */
const dueAt = ({ shownAt, count, lastAt }: EarlyAnswers, now: number) =>
  // The device's clock went back, so what came early says nothing.
  count === 0 || now < lastAt
    ? shownAt
    : Math.max(shownAt, lastAt + Math.min(2 ** (count - 1), 15) * minute);

/**
 * Calls `refresh` once the PIN should show, and when the screen or app returns
 * after that. Mounted while the server's last answer is that it doesn't yet.
 */
export const useRefreshOncePinShows = (
  shownAt: number,
  refresh: () => void
) => {
  const early = useRef<EarlyAnswers>(undefined);
  useFocusEffect(
    useCallback(() => {
      let timer: ReturnType<typeof setTimeout>;
      const now = Date.now();
      if (early.current?.shownAt !== shownAt) {
        const count = now < shownAt ? 0 : 1;
        early.current = { shownAt, count, lastAt: now };
      }
      let answers = early.current;
      const askWhenDue = () => {
        clearTimeout(timer);
        const now = Date.now();
        if (now >= dueAt(answers, now)) {
          answers = { shownAt, count: answers.count + 1, lastAt: now };
          early.current = answers;
          refresh();
        }
        timer = setTimeout(
          askWhenDue,
          Math.min(dueAt(answers, now) - now, maximumTimerDelay)
        );
      };
      askWhenDue();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askWhenDue();
      });
      return () => {
        clearTimeout(timer);
        subscription.remove();
      };
    }, [shownAt, refresh])
  );
};
