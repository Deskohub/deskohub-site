import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Suspense } from "react";
import { getLocalizedPagePath, locales } from "@/features/i18n/routing";

const isCustomerSignedIn = mock(() => Promise.resolve(false));
mock.module("@/features/account/server/customer-session.server", () => ({
  isCustomerSignedIn,
}));
mock.module("@/features/account/components/auth-callback-loading", () => ({
  AuthCallbackLoading: () => null,
}));
mock.module("@/features/account/components/auth-callback-redirect", () => ({
  AuthCallbackRedirect: () => null,
}));
mock.module("@/features/i18n", () => ({
  getLocalizedPagePath,
  isLocale: (value: string) => value === "en-US",
  locales,
  m: {},
}));
mock.module("@/features/i18n/server/request-locale", () => ({
  runWithRequestLocale: (callback: (locale: "en-US") => unknown) =>
    callback("en-US"),
}));
mock.module("@/shared/components/ui/button", () => ({
  Button: () => null,
}));
mock.module("@/shared/components/ui/card", () => ({
  Card: () => null,
  CardContent: () => null,
}));

describe("customer auth callback route boundary", () => {
  beforeEach(() => {
    isCustomerSignedIn.mockClear();
  });

  test("keeps request reads inside the callback suspense boundary", async () => {
    const { default: CustomerAuthCallbackPage } = await import("./page");

    const output = await CustomerAuthCallbackPage({
      searchParams: Promise.resolve({}),
    });

    expect(output.type).toBe(Suspense);
    expect(isCustomerSignedIn).not.toHaveBeenCalled();
  });
});
