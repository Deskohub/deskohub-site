// A missing history cannot stand in for proof that a review made no calls.
/**
 * @template T
 * @param {T[] | undefined} calls
 * @returns {T[]}
 */
export function recordedRequests(calls) {
  if (calls === undefined) throw new Error("Request history was not recorded");
  return calls;
}

// The getter can throw when a test reads the log. Extending a fixture
// must preserve that check without running it during ordinary setup.
export function extendFixture(...parts) {
  const fields = parts.map((part) => Object.getOwnPropertyDescriptors(part));
  return Object.defineProperties({}, Object.assign({}, ...fields));
}
