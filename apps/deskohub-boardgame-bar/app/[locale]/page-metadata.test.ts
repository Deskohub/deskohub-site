import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createPathnameHeaders } from "@deskohub/i18n/next";
import type { Metadata, ResolvingMetadata } from "next";
import type { RouteProps_locale } from "@/app/[locale]/route";
import { getLocale, type Locale, locales, m, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { PATHNAME_HEADER, siteConstants } from "@/shared/utils/constants";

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
  checkNoTrainingRoom: boolean;
  titleFor: (locale: Locale) => string;
  descriptionFor: (locale: Locale) => string;
  load: () => Promise<{ generateMetadata: GenerateMetadataFn }>;
};

const readTitle = (value: Metadata["title"]) =>
  value && typeof value === "object" && "default" in value
    ? value.default
    : value;

const localizedPath = (locale: Locale, route: string) =>
  route === "/" ? `/${locale}` : `/${locale}${route}`;

const routes: RouteMetadataCase[] = [
  {
    route: "/",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m.pageTitle({}, { locale }),
    descriptionFor: (locale) => m.pageDescription({}, { locale }),
    load: () => import("./page"),
  },
  {
    route: "/board-games",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["boardGames.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["boardGames.pageDescription"]({}, { locale }),
    load: () => import("./board-games/page"),
  },
  {
    route: "/menu",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["menu.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["menu.pageDescription"]({}, { locale }),
    load: () => import("./menu/page"),
  },
  {
    route: "/gallery",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["gallery.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["gallery.pageDescription"]({}, { locale }),
    load: () => import("./gallery/page"),
  },
  {
    route: "/entrance-fees",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["entranceFees.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["entranceFees.pageDescription"]({}, { locale }),
    load: () => import("./entrance-fees/page"),
  },
  {
    route: "/contact",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["contact.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["contact.pageDescription"]({}, { locale }),
    load: () => import("./contact/page"),
  },
  {
    route: "/gdpr",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["gdpr.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["gdpr.pageDescription"]({}, { locale }),
    load: () => import("./gdpr/page"),
  },
  {
    route: "/cookie-settings",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["cookieSettings.title"]({}, { locale }),
    descriptionFor: (locale) => m["cookieSettings.description"]({}, { locale }),
    load: () => import("./cookie-settings/layout"),
  },
  {
    route: "/reservation",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["reservation.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["reservation.pageDescription"]({}, { locale }),
    load: () => import("./reservation/page"),
  },
  {
    route: "/event/palmovcon/2026",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["palmovcon2026.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["palmovcon2026.pageDescription"]({}, { locale }),
    load: () => import("./event/palmovcon/2026/page"),
  },
  {
    route: "/training-room",
    checkNoTrainingRoom: true,
    titleFor: (locale) => m["training.pageTitle"]({}, { locale }),
    descriptionFor: (locale) => m["training.pageDescription"]({}, { locale }),
    load: () => import("./training-room/page"),
  },
  {
    route: "/training-room/gallery",
    checkNoTrainingRoom: false,
    titleFor: (locale) => m["training.gallery.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["training.gallery.pageDescription"]({}, { locale }),
    load: () => import("./training-room/gallery/page"),
  },
  {
    route: "/training-room/reservation",
    checkNoTrainingRoom: false,
    titleFor: (locale) => m["trainingReservation.pageTitle"]({}, { locale }),
    descriptionFor: (locale) =>
      m["trainingReservation.pageDescription"]({}, { locale }),
    load: () => import("./training-room/reservation/page"),
  },
  {
    route: "/training-room/reservation/confirmation",
    checkNoTrainingRoom: false,
    titleFor: (locale) =>
      m["trainingReservation.success.title"]({}, { locale }),
    descriptionFor: (locale) =>
      m["trainingReservation.success.description"]({}, { locale }),
    load: () => import("./training-room/reservation/confirmation/page"),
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
  test("route layout exports metadataBase on the production brand origin", async () => {
    const layout = (await import("./layout")) as { metadata?: Metadata };

    expect(layout.metadata?.metadataBase?.toString()).toBe(
      `https://${siteConstants.brand.publicDomain}/`
    );
  });

  for (const entry of routes) {
    test(`${entry.route} serves localized metadata, canonical, and alternates from real middleware headers`, async () => {
      const mod = await entry.load();
      const layout = (await import("./layout")) as { metadata?: Metadata };
      const metadataBase = layout.metadata?.metadataBase;
      const generate = (locale: Locale) => {
        const headers = createPathnameHeaders(new Headers(), {
          pathname: localizedPath(locale, entry.route),
          locales,
          headerName: PATHNAME_HEADER,
        });
        return requestHeaders.run(headers, () =>
          mod.generateMetadata(
            {
              params: Promise.resolve({ locale }),
            } as unknown as RouteProps_locale,
            {} as ResolvingMetadata
          )
        );
      };

      const en = await generate("en-US");
      const cs = await generate("cs-CZ");

      const enTitle = String(readTitle(en.title) ?? "");
      const csTitle = String(readTitle(cs.title) ?? "");
      const enDescription = String(en.description ?? "");
      const csDescription = String(cs.description ?? "");

      expect(enTitle).toBe(entry.titleFor("en-US"));
      expect(csTitle).toBe(entry.titleFor("cs-CZ"));
      if (entry.route !== "/event/palmovcon/2026") {
        expect(enTitle).not.toBe(csTitle);
      }
      expect(enDescription).toBe(entry.descriptionFor("en-US"));
      expect(csDescription).toBe(entry.descriptionFor("cs-CZ"));
      expect(enDescription).not.toBe(csDescription);

      const expectedLanguages = {
        "cs-CZ": localizedPath("cs-CZ", entry.route),
        "en-US": localizedPath("en-US", entry.route),
      };
      expect(en.alternates).toEqual({
        canonical: localizedPath("en-US", entry.route),
        languages: expectedLanguages,
      });
      expect(cs.alternates).toEqual({
        canonical: localizedPath("cs-CZ", entry.route),
        languages: expectedLanguages,
      });
      expect(en.alternates?.languages).not.toHaveProperty("x-default");
      expect(cs.alternates?.languages).not.toHaveProperty("x-default");

      const expectedOrigin = `https://${siteConstants.brand.publicDomain}`;
      expect(metadataBase).toBeInstanceOf(URL);
      expect(
        new URL(String(en.alternates?.canonical), metadataBase!).href
      ).toBe(`${expectedOrigin}${localizedPath("en-US", entry.route)}`);
      expect(
        new URL(String(cs.alternates?.canonical), metadataBase!).href
      ).toBe(`${expectedOrigin}${localizedPath("cs-CZ", entry.route)}`);

      if (entry.checkNoTrainingRoom) {
        expect(enTitle).not.toMatch(RETIRED_TRAINING_ROOM);
        expect(csTitle).not.toMatch(RETIRED_TRAINING_ROOM);
        expect(enDescription).not.toMatch(RETIRED_TRAINING_ROOM);
        expect(csDescription).not.toMatch(RETIRED_TRAINING_ROOM);
      }
    });
  }
});
