import { describe, expect, test } from "bun:test";
import {
  type CapturedMagicLink,
  getSessionCookie,
  makeMemoryTestAuth,
  sentMagicLink,
  signInForMagicLink,
  uniqueEmail,
  uniqueIp,
  verifyMagicLink,
} from "@/features/account/backend/auth/auth-handler.test-utils";
import { openSignInLinkAsPage } from "./sign-in-link-page";

const sendLink = async (callbackURL?: string) => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });
  await signInForMagicLink(auth, uniqueEmail("sign-in-link"), callbackURL);
  const link = sentMagicLink(sentLinks);
  const request = (url: string, method = "GET") =>
    new Request(url, {
      method,
      headers: { accept: "text/html", "x-vercel-forwarded-for": uniqueIp() },
    });
  return {
    auth,
    link,
    open: (url = link.url) =>
      openSignInLinkAsPage(request(url), (opened) => auth.handler(opened)),
    head: () => auth.handler(request(link.url, "HEAD")),
  };
};

const signsIn = (response: Response) =>
  getSessionCookie(response) !== undefined;

const callbacks = [
  undefined,
  "/de-DE/auth/callback",
  "/de-DE/auth/callback?attempt=synthetic&return=synthetic",
  "/app/auth/callback?next=1",
];

describe.each(callbacks)("a sign-in email for the callback %p", (callback) => {
  test("signs in with its whole link", async () => {
    const { open } = await sendLink(callback);
    expect(signsIn(await open())).toBe(true);
  });

  test("signs in with a link sent with its token first", async () => {
    const { link, open } = await sendLink(callback);
    const url = new URL(link.url);
    const callbackURL = url.searchParams.get("callbackURL") ?? "";
    url.search = new URLSearchParams({
      token: link.token,
      callbackURL,
    }).toString();
    expect(signsIn(await open(url.toString()))).toBe(true);
  });

  test("still signs in after a cut-off copy of it was opened", async () => {
    const { auth, link, open } = await sendLink(callback);
    const verifyEnd = link.url.indexOf("/verify") + "/verify".length;
    for (let end = verifyEnd; end < link.url.length; end += 1) {
      expect(signsIn(await open(link.url.slice(0, end)))).toBe(false);
    }
    expect(signsIn(await verifyMagicLink(auth, link))).toBe(true);
  });

  test("still signs in after its headers were read", async () => {
    const { auth, head, link } = await sendLink(callback);
    expect(signsIn(await head())).toBe(false);
    expect(signsIn(await verifyMagicLink(auth, link))).toBe(true);
  });
});
