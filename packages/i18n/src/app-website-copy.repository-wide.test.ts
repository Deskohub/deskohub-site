import { expect, test } from "bun:test";
import { join } from "node:path";
import { baseLocale, supportedLocales } from "./locale-registry";

const repository = join(import.meta.dir, "../../..");
const websiteCatalogs = [
  "workspace",
  "workspace-auth",
  "passes",
  "reservations",
];

/**
 * App messages that only look like a website message: the English is the same,
 * but it means something else, so other languages need other words.
 */
const differentMeaning: Readonly<Record<string, string>> = {
  billing_company_section:
    "the customer's company; the website's names Deskohub's own",
  booking_checkout_line_office_people:
    "the price line for the seats; the website's lists who is coming",
  booking_details_company_heading:
    "the customer's company; the website's names Deskohub's own",
  passes_active: "one pass's status; the website's heads a list of passes",
  referrals_how_it_works:
    "how referrals work; the website's introduces the steps of a visit",
  reservations_access_for: "the booked date; the website's names a person",
  reservations_access_from: "a start time; the website's names a gift's sender",
  reservations_section_past: "past bookings; the website's heads past passes",
  staff_workflow_reservations:
    "the administration's reservations; the website's are the customer's own",
};

/** Messages that still differ, each until the change named here is made. */
const pending: Readonly<Record<string, string>> = {
  booking_office_person_add_yourself:
    "sits beside the door PIN text below, so its Vietnamese follows with it",
  booking_review_people_pin_note:
    "reworded on both sides when door PINs are held back until the booking day",
};

/** Each message's text by key, as JSON, so plural messages compare too. */
type Catalog = ReadonlyMap<string, string>;

const readCatalog = async (path: string): Promise<Catalog> =>
  new Map(
    Object.entries(await Bun.file(join(repository, path)).json())
      .filter(([key]) => key !== "$schema")
      .map(([key, message]) => [key, JSON.stringify(message)])
  );

const readCatalogs = async (directory: string) =>
  new Map(
    await Promise.all(
      supportedLocales.map(
        async (locale) =>
          [locale, await readCatalog(`${directory}/${locale}.json`)] as const
      )
    )
  );

type Catalogs = Awaited<ReturnType<typeof readCatalogs>>;

/** The languages of `supportedLocales` in which two translations differ. */
const differingLocales = (
  own: ReturnType<typeof translations>,
  twin: ReturnType<typeof translations>
) => supportedLocales.filter((_, index) => own[index] !== twin[index]);

const translations = (catalogs: Catalogs, key: string) =>
  supportedLocales.map((locale) => catalogs.get(locale)?.get(key));

const english = (catalogs: Catalogs) =>
  catalogs.get(baseLocale) ?? new Map<string, string>();

const app = await readCatalogs("apps/deskohub-mobile/messages");
const website = await Promise.all(
  websiteCatalogs.map((name) => readCatalogs(`packages/i18n/messages/${name}`))
);

/** The website's messages by English text; one text can have several uses. */
const websiteByEnglish = Map.groupBy(
  website.flatMap((catalogs) =>
    Array.from(english(catalogs), ([key, text]) => ({
      key,
      english: text,
      translations: translations(catalogs, key),
    }))
  ),
  (message) => message.english
);

// A customer meets the same sentence in the app and on the website. The app
// follows the website: a message with a website message's English takes that
// message's translations, all from the same one.
test("app messages with the website's English use the website's translations", () => {
  const differing = Array.from(english(app)).flatMap(([key, text]) => {
    if (key in differentMeaning || key in pending) return [];
    const twins = websiteByEnglish.get(text) ?? [];
    const own = translations(app, key);
    const differences = twins.map((twin) => ({
      website: twin.key,
      languages: differingLocales(own, twin.translations),
    }));
    return differences.every(({ languages }) => languages.length > 0)
      ? differences.map(
          ({ website, languages }) =>
            `- ${key} differs from the website's ${website} in ${languages.join(", ")}`
        )
      : [];
  });
  expect(
    differing,
    `These app messages have a website message's English but other translations:
${differing.join("\n")}

For each app message, do one of these:
- Same meaning: copy all translations of one website message listed for it into apps/deskohub-mobile/messages.
- Different meaning: add the app message's key to differentMeaning in packages/i18n/src/app-website-copy.repository-wide.test.ts, with the reason.`
  ).toEqual([]);
});

test("every exception names an app message", () => {
  expect(
    Object.keys({ ...differentMeaning, ...pending }).filter(
      (key) => !english(app).has(key)
    )
  ).toEqual([]);
});
