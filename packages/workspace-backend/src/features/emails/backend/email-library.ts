import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  EmailDraft,
  type EmailId,
  type EmailValueSnapshot,
  SavedEmailDraft,
} from "@deskohub/workspace-admin-api";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { discounts } from "@deskohub/workspace-backend/db/schema";
import {
  emails,
  emailVersions,
} from "@deskohub/workspace-backend/db/schema/emails";
import { renderEmailPreview } from "@deskohub/workspace-backend/features/emails/body/email-preview";
import { nameChangedRecord } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { previewEmailDocument } from "@deskohub/workspace-domain/features/emails/body/email-preview-document";
import { sampleEmailValues } from "@deskohub/workspace-domain/features/emails/body/email-sample-values";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { isCampaignImageSource } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-body-rules";
import { campaignImageCloudName } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-image-account";
import { emailImages } from "@deskohub/workspace-email-body/features/emails/body/email-image-policy";
import { asc, eq, isNull, sql } from "drizzle-orm";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { EmailPersistence } from "./email-persistence.service";
import { writeEmailDraft } from "./write-email-draft";

/** A draft in its encoded form, checked as the JSON Workspace RPC carries. */
export const emailDraftToJson = (draft: EmailDraft) =>
  Schema.encodeEffect(EmailDraft)(draft).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
  );

/** A draft Workspace RPC carried as JSON. */
export const emailDraftFromJson = Schema.decodeUnknownEffect(SavedEmailDraft);

/** The reusable emails that aren't archived, by title, with their latest published version. */
export const listReusableEmails = Effect.flatMap(WorkspaceDatabase, ({ db }) =>
  db
    .select({
      emailId: emails.id,
      title: emails.title,
      publishedVersion: sql<number | null>`max(${emailVersions.versionNumber})`,
    })
    .from(emails)
    .leftJoin(emailVersions, eq(emailVersions.emailId, emails.id))
    .where(isNull(emails.archivedAt))
    .groupBy(emails.id)
    .orderBy(asc(emails.title), asc(emails.id))
);

/**
 * One reusable email as its editor opens it: the draft, what its latest
 * published version shows, and the discounts it may offer, labelled in the
 * administrator's language. None when it is missing or archived.
 */
export const readReusableEmail = Effect.fn("readReusableEmail")(function* (
  emailId: EmailId,
  locale: Locale
) {
  const { db } = yield* WorkspaceDatabase;
  const persistence = yield* EmailPersistence;
  const [email] = yield* db.select().from(emails).where(eq(emails.id, emailId));
  if (!email || email.archivedAt) return Option.none();
  const [published, imageCloudName, availableDiscounts] = yield* Effect.all(
    [
      persistence.latestVersion(emailId),
      campaignImageCloudName,
      db.select({ id: discounts.id, labels: discounts.labels }).from(discounts),
    ],
    { concurrency: "unbounded" }
  );
  const labelsLocale = locale === "cs-CZ" ? "cs-CZ" : "en-US";
  return Option.some({
    emailId,
    title: email.title,
    draft: yield* emailDraftFromJson(email.draft),
    publishedVersion: published?.versionNumber ?? null,
    publishedImageSources: published
      ? emailImages(published.document).map(({ source }) => source)
      : [],
    discounts: availableDiscounts
      .map(({ id, labels }) => ({ id, label: labels[labelsLocale] }))
      .sort((first, second) => first.label.localeCompare(second.label, locale)),
    imageCloudName: Option.getOrUndefined(imageCloudName),
  });
});

/** Starts a reusable marketing email with an empty draft. */
export const createReusableEmail = Effect.fn("createReusableEmail")(function* (
  title: string
) {
  const persistence = yield* EmailPersistence;
  const { id } = yield* persistence.create({
    title,
    draft: { purpose: "marketing", templateKey: "workspace" },
  });
  yield* nameChangedRecord(id);
  return { emailId: id };
});

/**
 * Renders one language of an email draft as its recipients would see it,
 * with the host's prepared values or synthetic samples. An unfinished draft
 * renders what is finished, and only images from the Deskohub Cloudinary
 * account load.
 */
export const previewEmailDraft = Effect.fn("previewEmailDraft")(
  function* (input: {
    readonly draft: EmailDraft;
    readonly locale: Locale;
    readonly values?: Readonly<Record<string, EmailValueSnapshot>>;
    readonly omittedFields?: ReadonlyArray<string>;
  }) {
    const imageCloudName = yield* campaignImageCloudName;
    const draft = previewEmailDocument(input.draft, input.locale);
    const document = {
      ...draft,
      structure: draft.structure.filter((component) =>
        emailImages({ structure: [component] }).every(({ source }) =>
          isCampaignImageSource(source, imageCloudName)
        )
      ),
    };
    const now = yield* currentInstant;
    const { subject, html } = yield* renderEmailPreview({
      document,
      locale: input.locale,
      values: {
        ...sampleEmailValues(document, input.locale, now, {
          omittedFields: input.omittedFields
            ? new Set(input.omittedFields)
            : undefined,
        }),
        ...input.values,
      },
    });
    return { subject, html };
  }
);

type Dependencies = WorkspaceDatabase | EmailPersistence;
type Operation<F> = F extends (
  ...args: infer Args
) => Effect.Effect<infer A, infer E, Dependencies>
  ? (...args: Args) => Effect.Effect<A, E>
  : never;

/**
 * The reusable email library over one database: what the administration
 * reads, writes, and previews, whether here or on the Workspace backend.
 */
export class EmailLibrary extends Context.Service<
  EmailLibrary,
  {
    readonly list: () => Effect.Effect<
      Effect.Success<typeof listReusableEmails>,
      Effect.Error<typeof listReusableEmails>
    >;
    readonly read: Operation<typeof readReusableEmail>;
    readonly create: Operation<typeof createReusableEmail>;
    readonly write: Operation<typeof writeEmailDraft>;
    readonly preview: typeof previewEmailDraft;
  }
>()("@deskohub-workspace/emails/EmailLibrary") {
  static Default = Layer.effect(
    this,
    Effect.map(Effect.context<Dependencies>(), (context) => ({
      list: () => Effect.provideContext(listReusableEmails, context),
      read: (emailId: EmailId, locale: Locale) =>
        Effect.provideContext(readReusableEmail(emailId, locale), context),
      create: (title: string) =>
        Effect.provideContext(createReusableEmail(title), context),
      write: (input: Parameters<typeof writeEmailDraft>[0]) =>
        Effect.provideContext(writeEmailDraft(input), context),
      preview: previewEmailDraft,
    }))
  ).pipe(Layer.provide(EmailPersistence.Default));
}
