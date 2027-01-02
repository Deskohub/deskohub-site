import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Clock, Duration, Effect, Option, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useIsFocused } from "expo-router";
import { useEffect, useEffectEvent, useState } from "react";
import { allowsAutomaticRefresh } from "../../customer-api/account-read-budget";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import { WorkspaceClock } from "../../customer-api/workspace-clock";
import { remainingReadBudget } from "./order-status-state";
import type { ReservationOrder } from "./status-refresh";

/**
 * How the countdown of an order held unpaid stands. At zero it says nothing
 * of the order, which may even be paying: only the server ends a hold.
 * - `Running`: held until `until`, by the device's own clock.
 * - `Asking`: at zero; the order is being read.
 * - `Unanswered`: the reads didn't settle it; the customer may ask again.
 */
export type HoldCount =
  | { readonly _tag: "Running"; readonly until: string }
  | { readonly _tag: "Asking" }
  | { readonly _tag: "Unanswered" };

/**
 * When the order is read after its count reached zero. The server releases
 * the hold a moment later, so one read is rarely enough.
 */
export const holdReadsAfterZero: ReadonlyArray<Duration.Duration> = [
  Duration.zero,
  Duration.seconds(10),
  Duration.seconds(30),
  Duration.seconds(70),
];

/** How long the last of those reads gets before the customer is asked to. */
const lastReadWait = Duration.seconds(10);

const clocksAtom = customerDataRuntime.atom(
  Stream.tick("1 second").pipe(
    Stream.mapEffect(() =>
      Effect.all({
        workspace: Effect.flatMap(
          Effect.service(WorkspaceClock),
          (clock) => clock.now
        ),
        device: Clock.currentTimeMillis,
      })
    )
  )
);

const minuteMillis = 60_000;

/**
 * The end of the hold as the device's clock will show it, to the minute the
 * two clocks differ by; "over" once the count reached zero.
 */
const holdEndAtom = Atom.family((expiresAt: string) =>
  Atom.map(clocksAtom, (clocks) =>
    Option.match(AsyncResult.value(clocks), {
      onNone: () => expiresAt,
      onSome: ({ workspace, device }) => {
        const endsAt = Date.parse(expiresAt);
        if (Number.isNaN(endsAt)) return expiresAt;
        if (workspace >= endsAt) return "over";
        const ahead =
          Math.round((device - workspace) / minuteMillis) * minuteMillis;
        return new Date(endsAt + ahead).toISOString();
      },
    })
  )
);

const notHeldAtom = Atom.make("");

/**
 * Runs the read the count asks for on the app's own account, unless only the
 * reads kept for the customer are left.
 */
export const readHoldAtom = customerDataRuntime.fn((read: () => void) =>
  Effect.flatMap(remainingReadBudget, (remaining) =>
    Effect.sync(() => {
      if (allowsAutomaticRefresh(remaining)) read();
    })
  )
);

/**
 * Counts the order's hold down and, at zero, has the order read until its
 * status moves on, while the screen is in view.
 */
export const useHoldCount = (
  order: ReservationOrder,
  onRead: () => void
): HoldCount | undefined => {
  const { holdExpiresAt } = order;
  const end = useAtomValue(
    holdExpiresAt === undefined ? notHeldAtom : holdEndAtom(holdExpiresAt)
  );
  const focused = useIsFocused();
  const over = end === "over";
  const [unanswered, setUnanswered] = useState(false);
  const readHold = useAtomSet(readHoldAtom);
  const read = useEffectEvent((delay: Duration.Duration) => {
    // The server just said itself that the time is up.
    const justRead =
      Duration.isZero(delay) && (order.holdRemainingSeconds ?? 1) <= 0;
    if (!justRead) readHold(onRead);
  });
  useEffect(() => {
    if (!over || !focused) return;
    setUnanswered(false);
    const timers = holdReadsAfterZero.map((delay) =>
      setTimeout(() => read(delay), Duration.toMillis(delay))
    );
    const last = holdReadsAfterZero.at(-1) ?? Duration.zero;
    timers.push(
      setTimeout(
        () => setUnanswered(true),
        Duration.toMillis(Duration.sum(last, lastReadWait))
      )
    );
    return () => timers.forEach(clearTimeout);
  }, [over, focused]);
  if (holdExpiresAt === undefined) return undefined;
  if (!over) return { _tag: "Running", until: end };
  return { _tag: unanswered ? "Unanswered" : "Asking" };
};
