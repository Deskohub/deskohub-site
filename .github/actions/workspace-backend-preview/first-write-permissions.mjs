import { setImmediate } from "node:timers/promises";

// One permission per declared mutation. Concurrent provider calls may be
// authorized together, but a denied, repeated or late call closes the phase.
export function firstWritePermissions(logicalIds, current, last) {
  const remaining = new Set(logicalIds);
  let inFlight = 0;
  let closed = false;
  // Alchemy schedules independent creates concurrently. Only callers
  // already waiting before the first read can use the same observation.
  // Never reuse a started check or cache a successful authorization.
  let waiting;
  const beforeMutation = () => {
    waiting ??= setImmediate().then(() => {
      waiting = undefined;
      return !closed && current();
    });
    return waiting;
  };
  return {
    finish() {
      if (closed) return false;
      closed = true;
      return remaining.size === 0 && inFlight === 0;
    },
    async beforeWrite(logicalId, evidence) {
      // Consume each permission before any await. A failed or duplicate
      // request invalidates concurrent authorizations as well.
      if (closed || !remaining.delete(logicalId)) {
        closed = true;
        return false;
      }
      inFlight++;
      try {
        if (last && logicalId === last.logicalId) {
          if (remaining.size !== 0 || inFlight !== 1 || (await last.check(evidence)) !== true) closed = true;
        } else if (evidence !== undefined) closed = true;
        if (closed || (await beforeMutation()) !== true) closed = true;
      } catch {
        closed = true;
      } finally {
        inFlight--;
      }
      return !closed;
    },
  };
}
