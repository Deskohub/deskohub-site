import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { DialogClose } from "@ui-sdk/react/dialog";
import { renderToStaticMarkup } from "react-dom/server";
import { renderOnLocaleRoute } from "@/features/gallery/components/gallery-render.test-utils";
import { getLocale, type Locale, m, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { findElementsOfType } from "@/shared/testing/react-element-tree";

setBoardgameTestEnv();

let MobileMenu: typeof import("./mobile-menu").MobileMenu;

beforeAll(async () => {
  mock.module("@/assets/images/logo/for-dark-bg.png", () => ({
    default: {
      src: "/_next/static/media/for-dark-bg.png",
      width: 200,
      height: 200,
    },
  }));
  ({ MobileMenu } = await import("./mobile-menu"));
});

const initialLocale = getLocale();

afterEach(() => {
  setLocale(initialLocale, { reload: false });
});

const closeButtonFor = (locale: Locale) => {
  let closeElement:
    | ReturnType<typeof findElementsOfType<typeof DialogClose>>[number]
    | undefined;
  const Inspect = () => {
    const tree = MobileMenu();
    closeElement = findElementsOfType(tree, DialogClose)[0];
    return null;
  };
  renderOnLocaleRoute(<Inspect />, locale);
  return closeElement;
};

describe("MobileMenu", () => {
  test("renders a visible 44x44 close button with a localized accessible name", () => {
    const enClose = closeButtonFor("en-US");
    const csClose = closeButtonFor("cs-CZ");

    expect(enClose).toBeDefined();
    expect(csClose).toBeDefined();

    const className = enClose!.props.className ?? "";
    expect(className).toContain("h-11");
    expect(className).toContain("w-11");
    expect(className).not.toContain("bg-secondary");
    expect(className).not.toContain("opacity-70");

    const enChildren = enClose!.props.children;
    const csChildren = csClose!.props.children;
    expect(typeof enChildren).not.toBe("function");
    expect(typeof csChildren).not.toBe("function");

    const enLabel = renderToStaticMarkup(
      typeof enChildren === "function" ? null : enChildren
    )
      .replaceAll(/<[^>]+>/g, "")
      .trim();
    const csLabel = renderToStaticMarkup(
      typeof csChildren === "function" ? null : csChildren
    )
      .replaceAll(/<[^>]+>/g, "")
      .trim();

    expect(enLabel).toBe(m["nav.closeMenu"]({}, { locale: "en-US" }));
    expect(csLabel).toBe(m["nav.closeMenu"]({}, { locale: "cs-CZ" }));
    expect(enLabel).not.toBe(csLabel);
  });
});
