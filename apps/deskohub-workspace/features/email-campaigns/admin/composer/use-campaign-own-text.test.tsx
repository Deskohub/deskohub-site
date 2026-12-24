import { afterAll, expect, test } from "bun:test";
import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { EmailId } from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import type { Locale } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { CampaignPurpose } from "../../body/campaign-content";
import {
  type CampaignComposerFields,
  composerLocales,
  createCampaignComposerFields,
  newCampaignComposerFields,
  toAdministrationCampaignContent,
} from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";
import { useCampaignOwnText } from "./use-campaign-own-text";

registerWorkspaceComponentTestEnv();
// React DOM detects the DOM when it loads, so load it after registration.
const { act, renderHook } = await import("@testing-library/react");
const { useForm } = await import("react-hook-form");
afterAll(unregisterWorkspaceComponentTestEnv);

const written = ["cs-CZ", "en-US"] as const;
const emailNames = ["offer", "news", "notice"] as const;
type EmailName = (typeof emailNames)[number];

const clicks = [
  ...emailNames,
  "own text",
  "service",
  "marketing",
  "write Czech",
  "write English",
  "clear English",
  "undo writing",
  "add a reason",
  "switch audience",
  "republish offer",
  "republish offer as service",
  "save",
  "save",
  "save",
] as const;
type Click = (typeof clicks)[number];

const composerFields = createCampaignComposerFields("en-US");
const decodeFields = Schema.decodeUnknownSync(composerFields);

const fieldsOf = (
  text: string,
  purpose: CampaignPurpose,
  emailId?: EmailId
): CampaignComposerFields => ({
  ...newCampaignComposerFields,
  title: "Synthetic campaign",
  purpose,
  ...(emailId && { emailId }),
  locales: {
    ...newCampaignComposerFields.locales,
    "cs-CZ": {
      ...newCampaignComposerFields.locales["cs-CZ"],
      subject: `${text} cs`,
    },
    "en-US": {
      ...newCampaignComposerFields.locales["en-US"],
      subject: `${text} en`,
    },
  },
});

const ownStart = fieldsOf("Own", "marketing");

interface LibraryEmail {
  readonly emailId: EmailId;
  readonly purpose: CampaignPurpose;
  readonly text: string;
}

const libraryEmail = (
  text: EmailName,
  purpose: CampaignPurpose,
  idEnd: string
): LibraryEmail => ({
  emailId: EmailId.make(`01900000-0000-7000-8000-0000000000${idEnd}`),
  purpose,
  text,
});

/** The library, whose emails can be republished. */
const createLibrary = () => ({
  offer: libraryEmail("offer", "marketing", "21"),
  news: libraryEmail("news", "marketing", "22"),
  notice: libraryEmail("notice", "operational", "23"),
});

/**
 * Clicks through the composer's form with `path` against a server that stores
 * what it's sent, and checks each save by what it sends alone.
 */
const clickThrough = (start: "own" | EmailName, path: readonly Click[]) => {
  const library = createLibrary();
  const linkedTo = (name: EmailName) =>
    fieldsOf(library[name].text, library[name].purpose, library[name].emailId);
  let saved = start === "own" ? ownStart : linkedTo(start);
  let czechOnly = false;
  let count = 0;
  /** Every marketing text an email the campaign had or picked ever read. */
  const marketingTexts = new Set<string>();
  const seeEmail = ({ purpose, text }: LibraryEmail) => {
    if (purpose === "marketing")
      for (const language of ["cs", "en"])
        marketingTexts.add(`${text} ${language}`);
  };
  if (start !== "own") seeEmail(library[start]);

  const editable = () =>
    composerLocales(czechOnly ? "cs-CZ" : undefined).editable;
  const props = () => ({
    editable: editable(),
    publishedEmails: emailNames.map((name) => ({
      emailId: library[name].emailId,
      locales: written,
      purpose: library[name].purpose,
      title: name,
    })),
    saved,
  });
  const hook = renderHook(
    (input: ReturnType<typeof props>) => {
      const form: CampaignComposerForm = useForm({
        resolver: effectSchemaResolver(composerFields),
        defaultValues: input.saved,
      });
      return { form, ownText: useCampaignOwnText({ ...input, form }) };
    },
    { initialProps: props() }
  );
  /** The fields as a submit reads them. */
  const values = () => decodeFields(hook.result.current.form.getValues());
  const subjects = () => written.map((l) => values().locales[l].subject);
  /** The subjects before the person wrote over them. */
  let unwritten: readonly string[] | undefined;
  const setSubject = (locale: Locale, subject: string) =>
    hook.result.current.form.setValue(`locales.${locale}.subject`, subject);
  const write = (locale: Locale, subject: string) => {
    unwritten ??= subjects();
    setSubject(locale, subject);
  };

  const save = () => {
    const { ownText } = hook.result.current;
    const fields = values();
    const purpose = ownText.purposeOf(fields);
    const name = emailNames.find((n) => library[n].emailId === fields.emailId);
    if (name) {
      // The server refuses an email whose purpose isn't the campaign's.
      if (library[name].purpose !== purpose) return;
      saved = linkedTo(name);
    } else {
      const content = toAdministrationCampaignContent(
        { ...fields, purpose },
        editable()
      );
      for (const text of Object.values(content))
        if (purpose === "operational")
          expect(marketingTexts, path.join(", ")).not.toContain(text?.subject);
      saved = {
        ...ownStart,
        purpose,
        locales: {
          ...newCampaignComposerFields.locales,
          ...Object.fromEntries(
            written
              .filter((locale) => content[locale])
              .map((locale) => [locale, fields.locales[locale]])
          ),
        },
      };
    }
    act(() => ownText.onSaved(fields));
    hook.rerender(props());
  };

  const pick = (name: EmailName) => {
    seeEmail(library[name]);
    hook.result.current.form.setValue("emailId", library[name].emailId);
  };
  const goBack = () => {
    const before = subjects();
    act(() => {
      hook.result.current.form.setValue("emailId", "");
      hook.result.current.ownText.restore();
    });
    if (subjects().join() !== before.join()) unwritten = undefined;
    // Nothing a person wrote is lost while the page stays open.
    for (const text of before)
      if (text.startsWith("Written"))
        expect(subjects(), path.join(", ")).toContain(text);
  };
  const choose = (purpose: CampaignPurpose) => {
    const { form, ownText } = hook.result.current;
    form.setValue("purpose", purpose);
    // A text no email wrote has the purpose chosen for it.
    const isOwn = written
      .filter((locale) => editable().includes(locale))
      .map((locale) => values().locales[locale].subject)
      .every((text) => text === "" || /^(Own|Written)/.test(text));
    if (isOwn)
      expect(ownText.purposeOf(values()), path.join(", ")).toBe(purpose);
  };
  const republish = (purpose: CampaignPurpose) => {
    library.offer = {
      ...library.offer,
      purpose,
      text: `offer ${++count}`,
    };
    // A campaign linked to an email of its own purpose follows it.
    if (saved.emailId === library.offer.emailId && saved.purpose === purpose) {
      seeEmail(library.offer);
      saved = linkedTo("offer");
    }
    hook.rerender(props());
  };

  const click = (step: Click) => {
    const linked = Boolean(values().emailId);
    switch (step) {
      case "offer":
      case "news":
      case "notice":
        return act(() => pick(step));
      case "own text":
        return linked ? goBack() : undefined;
      case "save":
        return save();
      case "switch audience":
        czechOnly = !czechOnly;
        return hook.rerender(props());
      case "republish offer":
        return republish("marketing");
      case "republish offer as service":
        return republish("operational");
      default:
    }
    // The rest edits the campaign's own text, which an email hides.
    if (linked) return;
    act(() => {
      if (step === "service") choose("operational");
      if (step === "marketing") choose("marketing");
      if (step === "write Czech") write("cs-CZ", `Written ${++count}`);
      if (step === "add a reason")
        hook.result.current.form.setValue(
          "locales.cs-CZ.operationalReason",
          "A reason"
        );
      if (step === "undo writing" && unwritten)
        setSubject("cs-CZ", unwritten[0] ?? "");
      if (czechOnly) return;
      if (step === "write English") write("en-US", `Written ${++count}`);
      if (step === "clear English") write("en-US", "");
      if (step === "undo writing" && unwritten)
        setSubject("en-US", unwritten[1] ?? "");
    });
  };
  for (const step of [...path, "own text", "save"] as const) click(step);
  hook.unmount();
};

/** A repeatable random number below `limit` (mulberry32). */
const createRandom = (seed: number) => {
  let state = seed;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
};

test("no order of clicks sends a marketing email's text as a service message", () => {
  const random = createRandom(Number(process.env.OWN_TEXT_SEED ?? 1));
  const starts = ["own", "offer", "notice"] as const;
  for (let run = 0; run < Number(process.env.OWN_TEXT_RUNS ?? 3000); run++) {
    const path = Array.from(
      { length: 4 + random(12) },
      () => clicks[random(clicks.length)] ?? "save"
    );
    clickThrough(starts[run % starts.length] ?? "own", path);
  }
});
