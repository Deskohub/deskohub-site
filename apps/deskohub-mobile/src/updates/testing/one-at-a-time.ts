/**
 * Queues the wrapped calls behind each other, as `expo-updates` runs its
 * checks and downloads on both platforms: a check started during a download
 * answers only after that download ends.
 */
export const oneAtATime = () => {
  let last: Promise<unknown> = Promise.resolve();
  return <Result>(work: () => Promise<Result>) =>
    (): Promise<Result> => {
      const next = last.then(work);
      last = next.catch(() => undefined);
      return next;
    };
};
