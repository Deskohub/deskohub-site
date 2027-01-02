import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Option } from "effect";
import {
  capturedAuthCallback,
  capturedGoogleSignInReturn,
  capturedNativeSignInStart,
  prepareAuthLocation,
} from "./auth-location.web";
import { saveGoogleSignInAttempt } from "./google/google-sign-in-attempt";
import { nativeSignInUrl } from "./native-handoff-request";
import {
  clearNativeHandoffRequest,
  loadNativeHandoffRequest,
  saveNativeHandoffRequest,
} from "./web-native-request-store";

const origin = "https://workspace.deskohub.cz";
const request = {
  codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  returnUri: "deskohub://auth/callback",
  reauthenticate: false,
};

/** A browser address bar and storage the capture reads and rewrites. */
const openPage = (href: string) => {
  let current = new URL(href);
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    location: {
      get href() {
        return current.href;
      },
      get pathname() {
        return current.pathname;
      },
      get search() {
        return current.search;
      },
      get origin() {
        return current.origin;
      },
    },
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, url: string) => {
        current = new URL(url, current);
      },
    },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  return () => current.href;
};

afterEach(() => {
  clearNativeHandoffRequest();
  for (const name of ["location", "history", "localStorage"]) {
    Reflect.deleteProperty(globalThis, name);
  }
});

describe("app entry", () => {
  test("captures sign-in secrets before Expo Router loads", () => {
    const entry = readFileSync(
      new URL("../../index.ts", import.meta.url),
      "utf8"
    );
    const imports = [...entry.matchAll(/^import\s+"([^"]+)";/gm)].map(
      (match) => match[1]
    );
    expect(imports[0]).toBe("./src/auth/auth-location-entry");
    expect(imports.at(-1)).toBe("expo-router/entry");
    const packageJson = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8")
    ) as { readonly main: string };
    expect(packageJson.main).toBe("./index.ts");
  });
});

describe("prepareAuthLocation", () => {
  test("keeps the callback in memory and strips it from the address bar", () => {
    const address = openPage(
      `${origin}/app/auth/callback?token=secret-token&utm_source=mail`
    );
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/auth/callback?utm_source=mail`);
    expect(capturedAuthCallback()).toEqual({
      kind: "token",
      token: "secret-token",
    });
  });

  test("strips a handoff code and state", () => {
    const address = openPage(
      `${origin}/app/auth/callback?code=secret-code&state=${request.state}`
    );
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/auth/callback`);
    expect(capturedAuthCallback()).toEqual({
      kind: "handoff",
      code: "secret-code",
      state: request.state,
    });
  });

  test("moves a native sign-in request into storage", () => {
    const address = openPage(nativeSignInUrl(origin, request));
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/sign-in`);
    expect(loadNativeHandoffRequest(Date.now())).toEqual(Option.some(request));
  });

  test("leaves other pages alone", () => {
    const address = openPage(`${origin}/app/account?tab=passkeys`);
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/account?tab=passkeys`);
  });

  test("strips the credential of a callback address that was cut off", () => {
    const address = openPage(
      `${origin}/app/auth/call?token=secret-token&utm_source=mail`
    );
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/auth/call?utm_source=mail`);
  });

  test("keeps the app's request to start Google, and strips it", () => {
    const address = openPage(nativeSignInUrl(origin, request, "google"));
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/sign-in`);
    expect(capturedNativeSignInStart()).toEqual(Option.some("google"));
    expect(loadNativeHandoffRequest(Date.now())).toEqual(Option.some(request));
  });

  test("a reauthentication keeps to email whatever it asks to start", () => {
    openPage(
      nativeSignInUrl(origin, { ...request, reauthenticate: true }, "google")
    );
    prepareAuthLocation();
    expect(capturedNativeSignInStart()).toEqual(Option.none());
  });

  test("an invalid native request starts nothing", () => {
    openPage(`${origin}/app/sign-in?native=1&start=google`);
    prepareAuthLocation();
    expect(capturedNativeSignInStart()).toEqual(Option.none());
  });

  test("takes Google's way back from this browser's attempt and strips it", () => {
    const address = openPage(
      `${origin}/app/sign-in?google=return&error=access_denied&error_description=No`
    );
    saveNativeHandoffRequest(request, Date.now());
    saveGoogleSignInAttempt({
      returnPath: "/passes",
      nativeState: request.state,
      startedAt: Date.now(),
    });
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/sign-in`);
    expect(capturedGoogleSignInReturn()).toEqual(
      Option.some({ kind: "cancelled", returnPath: "/passes" })
    );
  });

  test("ignores a Google return this browser didn't start, and strips it", () => {
    const address = openPage(`${origin}/app/sign-in?google=return`);
    prepareAuthLocation();
    expect(address()).toBe(`${origin}/app/sign-in`);
    expect(capturedGoogleSignInReturn()).toEqual(Option.none());
  });
});
