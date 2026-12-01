import { Context } from "effect";

/**
 * A Vercel class for a backend service: it shares the backend service's key
 * and identifier type, so its statics can add Vercel's live wiring while
 * layers built from either class provide the same service.
 */
export const BackendService =
  <Self, Shape>() =>
  <const Key extends string>(key: Key) =>
    Context.Service<Self, Shape>()(key);
