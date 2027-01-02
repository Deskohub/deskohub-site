import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Metadata, ResolvingMetadata } from "next";
import type { RouteProps_locale } from "@/app/[locale]/route";
import { getLocale, type Locale, m, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { PATHNAME_HEADER } from "@/shared/utils/constants";

setBoardgameTestEnv();
mock.module("server-only", () => ({}));
mock.module("next/font/google", () => ({
  Montserrat: () => ({
    className: "font-montserrat",
    variable: "--font-montserrat",
  }),
  Oswald: () => ({ className: "font-oswald", variable: "--font-oswald" }),
  Inter: () => ({ className: "font-inter", variable: "--font-inter" }),
}));

const requestHeaders = new AsyncLocalStorage<Headers>();
const initialLocale = getLocale();

type GenerateMetadataFn = (
  props: RouteProps_locale,
  parent: ResolvingMetadata
) => Promise<Metadata>;

type RouteMetadataCase = {
  route: string;
  titleFor: (locale: Locale) => string;
  descriptionFor: (locale: Locale) => string;
  load: () => Promise<{ generateMetadata: GenerateMetadataFn }>;
};

const readTitle = (value: Metadata["title"]) =>
  value && typeof value === "object" && "default" in value
    ? value.default
    : value;

const routes: RouteMetadataCase[] = [
  {
    route: "/",
    titleFor: (locale) => m.pageTitle({}, { locale }),
    descriptionFor: (locale) => m.pageDescription({}, { locale }),
    load: () => import("./page"),
  },
  {
    route: "/board-games",
    titleFor: (locale) => m["boardGames.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["boardGames.pageDescription"]({}, { locale }),
    load: () => import("./board-games/page"),
  },
  {
    route: "/menu",
    titleFor: (locale) => m["menu.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["menu.pageDescription"]({}, { locale }),
    load: () => import("./menu/page"),
  },
  {
    route: "/gallery",
    titleFor: (locale) => m["gallery.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["gallery.pageDescription"]({}, { locale }),
    load: () => import("./gallery/page"),
  },
  {
    route: "/entrance-fees",
    titleFor: (locale) => m["entranceFees.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["entranceFees.pageDescription"]({}, { locale }),
    load: () => import("./entrance-fees/page"),
  },
  {
    route: "/contact",
    titleFor: (locale) => m["contact.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["contact.pageDescription"]({}, { locale }),
    load: () => import("./contact/page"),
  },
  {
    route: "/gdpr",
    titleFor: (locale) => m["gdpr.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["gdpr.pageDescription"]({}, { locale }),
    load: () => import("./gdpr/page"),
  },
  {
    route: "/cookie-settings",
    titleFor: (locale) => m["cookieSettings.title"]({}, { locale }),
    descriptionFor: (locale) => m["cookieSettings.description"]({}, { locale }),
    load: () => import("./cookie-settings/layout"),
  },
];

const RETIRED_TRAINING_ROOM = /training\s*room|škol[ií]c[ií]\s*m[ií]stnost/i;

beforeAll(async () => {
  const nextHeaders = await import("next/headers");
  mock.module("next/headers", () => ({
    ...nextHeaders,
    headers: async () => requestHeaders.getStore() ?? new Headers(),
  }));
});

afterEach(() => {
  setLocale(initialLocale, { reload: false });
});

describe("Bar route metadata", () => {
  for (const entry of routes) {
    test(`${entry.route} serves localized titles and descriptions without retired training-room copy`, async () => {
      const mod = await entry.load();
      const generate = (locale: Locale) =>
        requestHeaders.run(
          new Headers([[PATHNAME_HEADER, `/${locale}${entry.route}`]]),
          () =>
            mod.generateMetadata(
              {
                params: Promise.resolve({ locale }),
              } as unknown as RouteProps_locale,
              {} as ResolvingMetadata
            )
        );

      const en = await generate("en-US");
      const cs = await generate("cs-CZ");

      const enTitle = String(readTitle(en.title) ?? "");
      const csTitle = String(readTitle(cs.title) ?? "");
      const enDescription = String(en.description ?? "");
      const csDescription = String(cs.description ?? "");

      expect(enTitle).toBe(entry.titleFor("en-US"));
      expect(csTitle).toBe(entry.titleFor("cs-CZ"));
      expect(enTitle).not.toBe(csTitle);

      expect(enDescription).toBe(entry.descriptionFor("en-US"));
      expect(csDescription).toBe(entry.descriptionFor("cs-CZ"));
      expect(enDescription).not.toBe(csDescription);

      expect(enTitle).not.toMatch(RETIRED_TRAINING_ROOM);
      expect(csTitle).not.toMatch(RETIRED_TRAINING_ROOM);
      expect(enDescription).not.toMatch(RETIRED_TRAINING_ROOM);
      expect(csDescription).not.toMatch(RETIRED_TRAINING_ROOM);
    });
  }
});
