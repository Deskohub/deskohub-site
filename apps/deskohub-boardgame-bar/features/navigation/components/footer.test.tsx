import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getLocale, m, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";

setBoardgameTestEnv();

let Footer: typeof import("./footer").Footer;

beforeAll(async () => {
  mock.module("@/assets/images/logo/for-light-bg.png", () => ({
    default: {
      src: "/_next/static/media/for-light-bg.png",
      width: 4096,
      height: 4096,
    },
  }));
  ({ Footer } = await import("./footer"));
});

const initialLocale = getLocale();

afterEach(() => {
  setLocale(initialLocale, { reload: false });
});

describe("Footer", () => {
  test("renders links and copy in the explicit locale even when ambient locale differs", () => {
    setLocale("cs-CZ", { reload: false });
    const html = renderToStaticMarkup(<Footer locale="en-US" />);

    expect(html).toContain('href="/en-US/cookie-settings"');
    expect(html).toContain('href="/en-US/gdpr"');
    expect(html).toContain(
      Bun.escapeHTML(m["footer.gdprLink"]({}, { locale: "en-US" }))
    );
  });
});
