import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { parseReferralCode } from "./client";
import {
  browserCookieJar,
  forgetSettledReferralCode,
  referralCodeCookieName,
} from "./referral-code-cookie";
import { RememberSharedReferralCode } from "./remember-shared-referral-code";

const rememberedCode = () =>
  document.cookie
    .split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${referralCodeCookieName}=`))
    ?.slice(referralCodeCookieName.length + 1);

const rememberCode = (code: string) =>
  browserCookieJar.set(referralCodeCookieName, code, {
    path: "/",
    sameSite: "lax",
    secure: false,
    maxAge: 3600,
    httpOnly: false,
  });

const openPage = (url: string, prerendering = false) => {
  window.happyDOM.setURL(url);
  Object.defineProperty(document, "prerendering", {
    configurable: true,
    get: () => prerendering,
  });
};

describe("RememberSharedReferralCode", () => {
  let originalUrl: string;
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
    originalUrl = window.location.href;
  });
  afterEach(() => {
    cleanup();
    // biome-ignore lint/suspicious/noDocumentCookie: happy-dom ignores Max-Age=0, so only an expired date clears the cookie between tests.
    document.cookie = `${referralCodeCookieName}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
    Reflect.deleteProperty(document, "prerendering");
    window.happyDOM.setURL(originalUrl);
  });
  afterAll(unregisterWorkspaceComponentTestEnv);

  test("a late checkout settlement only clears the matching browser cookie", () => {
    const settled = parseReferralCode("RFL12345");
    if (settled === undefined) throw new Error("Expected a fixture referral");
    openPage("https://deskohub.test/en-US/reservation/cowork");

    rememberCode("RFL12345");
    rememberCode("RFL67890");
    forgetSettledReferralCode(settled);
    expect(rememberedCode()).toBe("RFL67890");

    rememberCode("rfl12345");
    forgetSettledReferralCode(settled);
    expect(parseReferralCode(rememberedCode())).toBeUndefined();
  });

  test("remembers the shared code of a page that is already shown", () => {
    openPage("https://deskohub.test/en-US/reservation/cowork?ref=rfl12345");

    render(<RememberSharedReferralCode />);

    expect(rememberedCode()).toBe("RFL12345");
  });

  test("keeps a code the browser already remembers", () => {
    rememberCode("RFLFIRST1");
    openPage("https://deskohub.test/en-US/account?ref=RFLSECOND");

    render(<RememberSharedReferralCode />);

    expect(rememberedCode()).toBe("RFLFIRST1");
  });

  test.each(["", "a", "bad code!"])(
    "ignores an address value that cannot be a referral code: %p",
    (value) => {
      openPage(
        `https://deskohub.test/en-US/account?ref=${encodeURIComponent(value)}`
      );

      render(<RememberSharedReferralCode />);

      expect(rememberedCode()).toBeUndefined();
    }
  );
});
