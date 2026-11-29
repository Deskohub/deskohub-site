import { Option } from "effect";
import { useEffect, useState } from "react";

/**
 * Handles Continue on a booking family screen: opens checkout immediately when
 * `checkout` is ready, or marks the button busy and opens checkout as soon as
 * the background availability check settles. Editing the selection, a failure,
 * or a real blocker cancels the wait.
 */
export const useContinueWhenAvailable = <Request>({
  awaitingEligible,
  checkout,
  onContinue,
  selectionKey,
}: {
  readonly awaitingEligible: boolean;
  readonly checkout: Option.Option<Request>;
  readonly onContinue: (request: Request) => void;
  readonly selectionKey: string | undefined;
}) => {
  const [waitingForKey, setWaitingForKey] = useState<string>();
  const waiting = waitingForKey !== undefined && waitingForKey === selectionKey;

  useEffect(() => {
    if (!waiting) return;
    if (Option.isSome(checkout)) {
      setWaitingForKey(undefined);
      onContinue(checkout.value);
      return;
    }
    if (!awaitingEligible) {
      setWaitingForKey(undefined);
    }
  }, [awaitingEligible, checkout, onContinue, waiting]);

  return {
    busy: waiting,
    canContinue: Option.isSome(checkout) || awaitingEligible,
    onPress: () => {
      if (Option.isSome(checkout)) {
        setWaitingForKey(undefined);
        onContinue(checkout.value);
        return;
      }
      if (awaitingEligible && selectionKey !== undefined) {
        setWaitingForKey(selectionKey);
      }
    },
  };
};
