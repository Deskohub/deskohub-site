import { describe, expect, mock, test } from "bun:test";
import { getPublicCatalogOfferings } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Schema } from "effect";
import { createElement, type ReactNode } from "react";
import { classifiedConstancy } from "@/features/feature-flags/backend/feature-flag-constancy.test-utils";
import { publicSiteShareImage } from "@/features/public-pages/page-metadata";
import { nextFontLocal } from "@/shared/testing/next-font-local.test-utils";
import { requireElement } from "@/shared/testing/route-element.test-utils";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

mock.module("next/font/local", () => nextFontLocal);

/** An icon link the metadata declares, with the file it points at. */
const LinkedIcon = Schema.Struct({ url: Schema.String, type: Schema.String });
/** The favicons and the Apple touch icon the layout links. */
const decodeLinkedIcons = Schema.decodeUnknownSync(
  Schema.Struct({ icon: Schema.Array(LinkedIcon), apple: LinkedIcon })
);

// Outside a Next.js render there is no cache to configure.
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, cacheLife: () => {} }));

// The flags that are the same for every visitor; any other is decided per
// visitor.
let constantFlags: Partial<Record<PostHogFeatureFlagKey, boolean>> = {};
mock.module(
  "@/features/feature-flags/backend/feature-flag-evaluation-mode.server",
  () => ({
    getGlobalWorkspaceFeatureFlagValues: () => Promise.resolve(undefined),
    getGlobalWorkspaceFeatureFlagValue: (key: PostHogFeatureFlagKey) =>
      Promise.resolve(constantFlags[key]),
    getWorkspaceFeatureFlagConstancy: (key: PostHogFeatureFlagKey) =>
      Promise.resolve(classifiedConstancy(constantFlags[key])),
  })
);

const page = createElement("page");

describe("localized route layout", () => {
  test("describes the coworking space in each locale against the site origin", async () => {
    const { generateMetadata } = await import("./layout");
    const english = await generateMetadata({
      params: Promise.resolve({ locale: "en-US" }),
    });
    const czech = await generateMetadata({
      params: Promise.resolve({ locale: "cs-CZ" }),
    });

    for (const metadata of [english, czech]) {
      expect(metadata.metadataBase?.href).toBe(
        "https://workspace.deskohub.cz/"
      );
      expect(metadata.description).toContain(
        workspaceSiteConstants.location.address.street
      );
      expect(metadata.description).not.toContain("shell application");
    }
    for (const [locale, metadata] of [
      ["en-US", english],
      ["cs-CZ", czech],
    ] as const) {
      // No flag is the same for every visitor here, so the office stays out.
      for (const { kind, name } of getPublicCatalogOfferings({
        locale,
        office: {},
      })) {
        if (kind === "office") {
          expect(metadata.description).not.toContain(name);
        } else {
          expect(metadata.description).toContain(name);
        }
      }
    }
    expect(czech.description).not.toEqual(english.description);
    expect(czech.title).not.toEqual(english.title);
  });

  test("names the office only while it is open for every visitor", async () => {
    const { generateMetadata } = await import("./layout");

    for (const officePage of [true, false, undefined]) {
      constantFlags =
        officePage === undefined ? {} : { office_page: officePage };

      for (const locale of ["en-US", "cs-CZ"] as const) {
        const { description } = await generateMetadata({
          params: Promise.resolve({ locale }),
        });
        const office = getPublicCatalogOfferings({ locale, office: {} }).find(
          ({ kind }) => kind === "office"
        );
        if (!office) throw new Error("The catalog has no office offering.");

        if (officePage === true) {
          expect(description).toContain(office.name);
        } else {
          expect(description).not.toContain(office.name);
        }
      }
    }
    constantFlags = {};
  });

  test("links icons that the app serves, a share image and a theme colour", async () => {
    const { generateMetadata, viewport } = await import("./layout");
    const { icons, openGraph } = await generateMetadata({
      params: Promise.resolve({ locale: "en-US" }),
    });
    const { icon, apple } = decodeLinkedIcons(icons);
    const linked = [...icon, apple];

    expect(linked.map(({ type }) => type)).toEqual([
      "image/x-icon",
      "image/svg+xml",
      "image/png",
      "image/png",
    ]);
    for (const { url } of linked) {
      // `/favicon.png` is rendered from `/favicon.svg` by its route.
      const file =
        url === "/favicon.png"
          ? new URL("../favicon.png/route.ts", import.meta.url)
          : new URL(`../../public${url}`, import.meta.url);
      expect(await Bun.file(file).exists()).toBe(true);
    }
    expect(openGraph?.images).toEqual([publicSiteShareImage]);
    expect(viewport.themeColor).toBeDefined();
  });

  test("links the manifest of the app installed under /app/", async () => {
    const { generateMetadata } = await import("./layout");
    const { manifest } = await generateMetadata({
      params: Promise.resolve({ locale: "cs-CZ" }),
    });

    expect(manifest).toBe("/app/manifest.webmanifest");
  });

  test("starts the document head with the Temporal loader", async () => {
    const { default: LocaleLayout } = await import("./layout");
    const { TemporalLoader } = await import(
      "@/shared/polyfills/temporal-loader"
    );
    type Props = { children?: ReactNode };
    const html = requireElement<Props>(
      await LocaleLayout({
        children: page,
        params: Promise.resolve({ locale: "en-US" }),
      })
    );
    const head = requireElement<Props>([html.props.children].flat()[0]);
    const first = requireElement([head.props.children].flat()[0]);

    expect(head.type).toBe("head");
    expect(first.type).toBe(TemporalLoader);
  });

  test("links llms.txt, the agent and developer documentation, from every page", async () => {
    const { default: LocaleLayout } = await import("./layout");
    type Props = { children?: ReactNode };
    const html = requireElement<Props>(
      await LocaleLayout({
        children: page,
        params: Promise.resolve({ locale: "cs-CZ" }),
      })
    );
    const head = requireElement<Props>([html.props.children].flat()[0]);
    const links = [head.props.children]
      .flat()
      .map((child) => requireElement<{ rel?: string; href?: string }>(child))
      .filter((child) => child.type === "link")
      .map((child) => child.props);

    expect(links).toContainEqual(
      expect.objectContaining({ rel: "service-doc", href: "/llms.txt" })
    );
  });

  test("sets a text font stack only where the script needs one, and the language name faces everywhere", async () => {
    const { default: LocaleLayout } = await import("./layout");
    const render = async (locale: string) =>
      requireElement<{ style?: Record<string, string> }>(
        await LocaleLayout({
          children: page,
          params: Promise.resolve({ locale }),
        })
      );
    const languageNameFaces = {
      "--font-language-name-uk-UA":
        "'../../assets/fonts/Montserrat/language-name-cyrillic.woff2'",
      "--font-language-name-vi-VN":
        "'../../assets/fonts/Montserrat/language-name-vietnamese.woff2'",
      "--font-language-name-hi-IN":
        "'../../assets/fonts/Poppins/language-name-devanagari-400.woff2'",
    };

    expect((await render("cs-CZ")).props.style).toEqual(languageNameFaces);
    expect((await render("uk-UA")).props.style).toEqual({
      ...languageNameFaces,
      "--font-text":
        "'../../assets/fonts/Sculpin/regular.woff2', '../../assets/fonts/Montserrat/cyrillic.woff2'",
    });
    expect((await render("vi-VN")).props.style).toEqual({
      ...languageNameFaces,
      "--font-text":
        "'../../assets/fonts/Montserrat/vietnamese.woff2', '../../assets/fonts/Montserrat/latin-ext.woff2', '../../assets/fonts/Sculpin/regular.woff2'",
    });
  });

  test("rejects an unknown locale", async () => {
    const { default: LocaleLayout } = await import("./layout");
    await expect(
      LocaleLayout({
        children: page,
        params: Promise.resolve({ locale: "xx-XX" }),
      })
    ).rejects.toThrow();
  });
});
