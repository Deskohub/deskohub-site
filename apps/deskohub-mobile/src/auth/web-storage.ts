import { Option } from "effect";

/**
 * The browser's `localStorage`, which can refuse access (blocked site data)
 * or be full. A refusal is `None`, so each caller decides what it means.
 */
export const readWebStorage = (key: string): Option.Option<string> =>
  Option.flatMap(
    Option.liftThrowable(() => globalThis.localStorage.getItem(key))(),
    Option.fromNullishOr
  );

export const writeWebStorage = Option.liftThrowable(
  (key: string, value: string) => globalThis.localStorage.setItem(key, value)
);

export const removeWebStorage = Option.liftThrowable((key: string) =>
  globalThis.localStorage.removeItem(key)
);
