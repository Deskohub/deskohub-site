import type { ReadyUpdate } from "./ota-update";

/** The fetched update a restart would launch, and whether to ask for one. */
export interface PendingUpdate {
  readonly ready: ReadyUpdate;
  readonly restartDue: boolean;
}

/**
 * The one record of a downloaded update or fetched rollback. It stays ready
 * until the app restarts, so an empty or failed check never clears it and a
 * newer download replaces it. Only a check on a return to the app makes the
 * restart due: a download the start-up screen or a required update already
 * handled is kept for recovery and the next start without prompting.
 */
export function createPendingUpdate() {
  let current: PendingUpdate | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: PendingUpdate | undefined) => {
    current = next;
    for (const notify of listeners) notify();
  };
  return {
    get: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Android can mount the app again in the same JS runtime, where a
     * restart found due before must not prompt as the app opens. */
    startLaunch: () => publish(undefined),
    /** Keeps a download that has its own restart. A return to the app that
     * already found one due stays due. */
    keep: (ready: ReadyUpdate) =>
      publish({ ready, restartDue: current?.restartDue ?? false }),
    /** Records a check made on a return to the app, with what it found. */
    checkedOnReturn: (found: ReadyUpdate | undefined) => {
      const ready = found ?? current?.ready;
      if (ready) publish({ ready, restartDue: true });
    },
  };
}
export const pendingUpdate = createPendingUpdate();
