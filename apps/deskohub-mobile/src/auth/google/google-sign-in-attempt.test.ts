import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  googleSignInAttemptTtlMs,
  saveGoogleSignInAttempt,
  takeGoogleReturn,
} from "./google-sign-in-attempt";

const startedAt = 1_800_000_000_000;
const nativeState = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

const signedIn = { kind: "signed-in" } as const;

describe("Google sign-in attempt", () => {
  test("a return from this browser's attempt is taken once", () => {
    expect(saveGoogleSignInAttempt({ returnPath: "/passes", startedAt })).toBe(
      true
    );

    expect(takeGoogleReturn(signedIn, undefined, startedAt + 1000)).toEqual(
      Option.some({ kind: "signed-in", returnPath: "/passes" })
    );
    expect(takeGoogleReturn(signedIn, undefined, startedAt + 2000)).toEqual(
      Option.none()
    );
  });

  test("a return without an attempt in this browser is ignored", () => {
    expect(takeGoogleReturn(signedIn, undefined, startedAt)).toEqual(
      Option.none()
    );
  });

  test("an expired attempt is ignored and forgotten", () => {
    saveGoogleSignInAttempt({ returnPath: "/", startedAt });

    expect(
      takeGoogleReturn(
        signedIn,
        undefined,
        startedAt + googleSignInAttemptTtlMs
      )
    ).toEqual(Option.none());
    expect(stored.size).toBe(0);
  });

  test("hands off only to the app request the attempt started for", () => {
    saveGoogleSignInAttempt({ returnPath: "/", nativeState, startedAt });
    expect(takeGoogleReturn(signedIn, undefined, startedAt)).toEqual(
      Option.none()
    );

    saveGoogleSignInAttempt({ returnPath: "/", startedAt });
    expect(takeGoogleReturn(signedIn, nativeState, startedAt)).toEqual(
      Option.none()
    );

    saveGoogleSignInAttempt({ returnPath: "/", nativeState, startedAt });
    expect(takeGoogleReturn(signedIn, nativeState, startedAt)).toEqual(
      Option.some({ kind: "signed-in", returnPath: "/" })
    );
  });

  test("a failed return is taken with its attempt too", () => {
    saveGoogleSignInAttempt({ returnPath: "/", startedAt });

    expect(
      takeGoogleReturn({ kind: "cancelled" }, undefined, startedAt)
    ).toEqual(Option.some({ kind: "cancelled", returnPath: "/" }));
  });

  test("storage that refuses access starts no attempt and reads as none", () => {
    Object.assign(globalThis, {
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      },
    });

    expect(saveGoogleSignInAttempt({ returnPath: "/", startedAt })).toBe(false);
    expect(takeGoogleReturn(signedIn, undefined, startedAt)).toEqual(
      Option.none()
    );
  });
});
