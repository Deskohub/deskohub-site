import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { m } from "@/features/i18n";

mock.module("server-only", () => ({}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
/** What the page's `redirect` throws, carrying where it sends the visitor. */
class RedirectSignal extends Error {
  constructor(readonly location: string) {
    super(`Redirected to ${location}`);
  }
}
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  redirect: (location: string) => {
    throw new RedirectSignal(location);
  },
}));

const isCustomerSignedIn = mock(() => Promise.resolve(false));
mock.module("@/features/account/server/customer-session.server", () => ({
  isCustomerSignedIn,
}));

async function renderDeletedPage() {
  const { default: CustomerAccountDeletedPage } = await import("./page");
  const page: ReactNode = await CustomerAccountDeletedPage();
  return renderToStaticMarkup(page);
}

const signInHrefOf = (markup: string) =>
  /<a[^>]*href="([^"]*)"/.exec(markup)?.[1];

test("keeps the deleted-account page out of search results", async () => {
  const { generateMetadata } = await import("./page");

  expect(await generateMetadata()).toEqual({
    title: m.accountDeletedMetadataTitle({}, { locale: "en-US" }),
    description: m.accountDeletedMetadataDescription({}, { locale: "en-US" }),
    robots: { index: false, follow: false },
  });
});

describe("CustomerAccountDeletedPage", () => {
  test("offers a signed-out visitor to sign in again", async () => {
    const markup = await renderDeletedPage();

    expect(markup).toContain(m.accountDeletedTitle({}, { locale: "en-US" }));
    expect(signInHrefOf(markup)).toBe("/en-US/auth/sign-in");
  });

  test("sends a visitor with a live session to the account", async () => {
    isCustomerSignedIn.mockResolvedValueOnce(true);

    const rendered = renderDeletedPage();

    await expect(rendered).rejects.toBeInstanceOf(RedirectSignal);
    const location = await rendered.catch(
      (signal: RedirectSignal) => signal.location
    );
    expect(location).toBe("/en-US/account");
  });
});
