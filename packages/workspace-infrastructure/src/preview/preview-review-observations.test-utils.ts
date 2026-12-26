import { expect } from "bun:test";

export type TransportCall = {
  method: string;
  host: string;
  path: string;
  prefix: string | null;
  versions: boolean;
  media: boolean;
};

export const versionsOf = (name: string) => (call: TransportCall) =>
  call.host === "storage.googleapis.com" &&
  call.prefix === name &&
  call.versions;

// Pin each change to the final read of this resource in a successful plan.
// Further unrelated checks or retries can change the total number of reads.
export const onLastRead = (
  baseline: TransportCall[],
  matches: (call: TransportCall) => boolean,
  change: () => void
) => {
  let remaining = baseline.filter(matches).length;
  expect(remaining).toBeGreaterThan(0);
  return (call: TransportCall) => {
    if (matches(call) && --remaining === 0) change();
    return undefined;
  };
};
