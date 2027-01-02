import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  type AutomationTriggerType as AutomationTrigger,
  EmailDocument,
  type EmailId,
  type EmailInlinePart,
  type EmailValueSnapshot,
  type EmailVersionId,
  emailDocumentRequiredTriggers,
  emailDocumentUsesDiscounts,
  referencedEmailValueNames,
  requiredEmailValueNames,
} from "@deskohub/workspace-admin-api";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "@deskohub/workspace-backend/db/database.service";
import {
  type CampaignRow,
  emailCampaignAutomations,
  emailCampaignSends,
  emailCampaigns,
} from "@deskohub/workspace-backend/db/schema";
import {
  emails,
  emailVersions,
} from "@deskohub/workspace-backend/db/schema/emails";
import {
  type RenderedEmailContent,
  renderEmailContent,
} from "@deskohub/workspace-backend/features/emails/body/email-content";
import {
  automationTriggerKind,
  isPassReminderTrigger,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import { AutomationFlowInvalid } from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type { CampaignDelivery } from "@deskohub/workspace-domain/features/email-campaigns/campaign-states";
import { CampaignPublishedEmailInvalid } from "@deskohub/workspace-domain/features/email-campaigns/errors";
import { sampleEmailValues } from "@deskohub/workspace-domain/features/emails/body/email-sample-values";
import {
  type PassReminderTriggerPayload,
  passReminderTriggerSnapshot,
} from "@deskohub/workspace-domain/features/emails/body/pass-reminder-trigger-values";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type {
  CampaignContent,
  CampaignLocalizedContent,
} from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import {
  campaignContentLocaleOrder,
  campaignLocaleEntries,
} from "@deskohub/workspace-email-body/features/email-campaigns/recipient-locale";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Option, Result, Schema } from "effect";
import {
  onceEmailContentLocale,
  resolveEmailDocumentLocale,
} from "../../emails/email-content-locale";
import {
  hashCampaignContent,
  hashCampaignEmailVersion,
} from "../body/campaign-content-hash";

/** A stored version's document, as delivery reads it. */
export const decodePublishedDocument =
  Schema.decodeUnknownOption(EmailDocument);

export type CampaignEmailPublication = {
  readonly emailId: EmailId;
  readonly title: string;
  readonly versionId: EmailVersionId;
  readonly document: EmailDocument;
};

/** Whether the document's referenced values read customer data. */
const emailDocumentUsesCustomerValues = (document: EmailDocument): boolean => {
  const referenced = referencedEmailValueNames(document);
  return document.values.some(
    (definition) =>
      referenced.has(definition.name) && definition.source.kind === "customer"
  );
};

/**
 * Why automated delivery can't send the document's values. Customer values
 * stay one-off only; discount values issue per-recipient codes, but not in
 * an email that also reads trigger values.
 */
export type AutomatedEmailValuesIssue =
  | "customer-values"
  | "trigger-with-discounts";

export const automatedEmailValuesIssue = (
  document: EmailDocument
): AutomatedEmailValuesIssue | undefined => {
  if (emailDocumentUsesCustomerValues(document)) return "customer-values";
  if (
    emailDocumentUsesDiscounts(document) &&
    emailDocumentRequiredTriggers(document).length > 0
  )
    return "trigger-with-discounts";
  return undefined;
};

/** Whether a published email can be attached to a campaign of `delivery`. */
export const isPublishedEmailCompatibleWithDelivery = (
  document: EmailDocument,
  delivery: CampaignDelivery
): boolean => {
  if (delivery === "once")
    return emailDocumentRequiredTriggers(document).length === 0;
  return automatedEmailValuesIssue(document) === undefined;
};

/** Validates that a published email can be linked to a campaign of `delivery`. */
export const validatePublishedEmailForDelivery = (
  document: EmailDocument,
  delivery: CampaignDelivery
): Effect.Effect<void, CampaignPublishedEmailInvalid> => {
  if (delivery === "once") {
    return emailDocumentRequiredTriggers(document).length > 0
      ? Effect.fail(
          new CampaignPublishedEmailInvalid({ reason: "trigger-required" })
        )
      : Effect.void;
  }
  switch (automatedEmailValuesIssue(document)) {
    case "customer-values":
      return Effect.fail(
        new CampaignPublishedEmailInvalid({
          reason: "automated-customer-values",
        })
      );
    case "trigger-with-discounts":
      return Effect.fail(
        new CampaignPublishedEmailInvalid({
          reason: "automated-trigger-with-discounts",
        })
      );
    case undefined:
      return Effect.void;
  }
};

const automatedEmailValuesMessages = {
  "customer-values":
    "Automated campaigns cannot use emails with customer values yet. Choose another published email.",
  "trigger-with-discounts":
    "Automated campaigns cannot use emails that combine trigger values with discount values. Choose another published email.",
} satisfies Record<AutomatedEmailValuesIssue, string>;

/** Validates that a linked published email matches the automation's trigger. */
export const validatePublishedEmailForAutomationTrigger = (
  document: EmailDocument,
  trigger: AutomationTrigger
): Effect.Effect<void, AutomationFlowInvalid> => {
  const valuesIssue = automatedEmailValuesIssue(document);
  if (valuesIssue !== undefined) {
    return Effect.fail(
      new AutomationFlowInvalid({
        message: automatedEmailValuesMessages[valuesIssue],
      })
    );
  }
  // A pass reminder sends per pass, not per customer, so it issues no codes.
  if (isPassReminderTrigger(trigger) && emailDocumentUsesDiscounts(document)) {
    return Effect.fail(
      new AutomationFlowInvalid({
        message:
          "Pass reminder automations cannot use emails with discount values. Choose another published email.",
      })
    );
  }
  const requiredTriggers = emailDocumentRequiredTriggers(document);
  if (requiredTriggers.length === 0) return Effect.void;
  const flowTriggerKind = automationTriggerKind(trigger);
  const incompatible = requiredTriggers.filter(
    (required) => required !== flowTriggerKind
  );
  if (incompatible.length > 0) {
    return Effect.fail(
      new AutomationFlowInvalid({
        message: `The linked email uses trigger values (${incompatible.join(", ")}) that don't match this automation's ${flowTriggerKind} trigger.`,
      })
    );
  }
  return Effect.void;
};

/**
 * The texts of a library email that is one written body per language, in the
 * form a campaign holds its own. Such an email reads the same for every
 * recipient of a language, so it is hashed, tested and sent exactly as a
 * campaign with these texts. None for an email composed of other blocks,
 * or one that reads values.
 */
export const writtenCampaignContent = (
  document: EmailDocument
): Option.Option<CampaignLocalizedContent> => {
  const [body, ...others] = document.structure;
  if (
    body?._tag !== "WrittenBody" ||
    body.when ||
    others.length > 0 ||
    requiredEmailValueNames(document).length > 0
  )
    return Option.none();
  return Option.all(
    campaignContentLocaleOrder
      .filter((locale) => Object.hasOwn(document.translations, locale))
      .map((locale) =>
        Option.all({
          translation: Option.fromUndefinedOr(document.translations[locale]),
          body: Option.fromUndefinedOr(body.bodies[locale]),
        }).pipe(
          Option.map(({ translation, body }) => {
            const operationalReason = writtenText(
              translation.operationalReason
            ).trim();
            return [
              locale,
              {
                subject: writtenText(translation.subject),
                preheader: writtenText(translation.preheader),
                body,
                ...(operationalReason !== "" && { operationalReason }),
              },
            ] as const;
          })
        )
      )
  ).pipe(Option.map((entries) => Object.fromEntries(entries)));
};

/**
 * Whether a one-off campaign can deliver to a recipient of `recipientLocale`.
 * Written campaigns and operational library publications fall back to another
 * published language; personalized marketing publications deliver only in
 * languages they were actually published in.
 */
export const isOnceCampaignLanguageEligible = (
  publication: Pick<CampaignEmailPublication, "document"> | undefined,
  recipientLocale: Locale
): boolean => {
  if (
    publication === undefined ||
    Option.isSome(writtenCampaignContent(publication.document))
  ) {
    return true;
  }
  const contentLocale = onceEmailContentLocale(
    publication.document,
    recipientLocale
  );
  return Object.hasOwn(publication.document.translations, contentLocale);
};

/**
 * The texts a campaign, or a version of one, reads as: those of its linked
 * email when that is written text, otherwise the ones it holds itself.
 */
export const readableCampaignContent = (
  own: CampaignLocalizedContent,
  linked: { readonly document: EmailDocument } | undefined
): CampaignLocalizedContent =>
  Option.fromUndefinedOr(linked).pipe(
    Option.flatMap(({ document }) => writtenCampaignContent(document)),
    Option.getOrElse(() => own)
  );

/**
 * A campaign's own texts as the library document that says the same: what
 * `writtenCampaignContent` reads back.
 */
export const writtenEmailDocument = ({
  locales,
  purpose,
  templateKey,
}: CampaignContent): EmailDocument => {
  const entries = campaignLocaleEntries(locales);
  return {
    purpose,
    templateKey,
    values: [],
    structure: [
      {
        _tag: "WrittenBody",
        id: "body",
        bodies: Object.fromEntries(
          entries.map(([locale, { body }]) => [locale, body])
        ),
      },
    ],
    translations: Object.fromEntries(
      entries.map(([locale, { subject, preheader, operationalReason }]) => [
        locale,
        {
          subject: plainText(subject),
          preheader: plainText(preheader),
          texts: {},
          ...(operationalReason !== undefined && {
            operationalReason: plainText(operationalReason),
          }),
        },
      ])
    ),
  };
};

const plainText = (text: string): readonly EmailInlinePart[] =>
  text === "" ? [] : [{ _tag: "Text", text }];

const writtenText = (parts: readonly EmailInlinePart[] | undefined): string =>
  (parts ?? []).map((part) => (part._tag === "Text" ? part.text : "")).join("");

/** What a campaign linked to this publication is tested, confirmed and dry-run as. */
export const hashPublishedCampaignEmail = ({
  document,
  versionId,
}: Pick<CampaignEmailPublication, "document" | "versionId">) =>
  Option.match(writtenCampaignContent(document), {
    onNone: () => hashCampaignEmailVersion(versionId),
    onSome: (locales) =>
      hashCampaignContent({
        purpose: document.purpose,
        templateKey: document.templateKey,
        locales,
      }),
  });

/** Renders an automated campaign's published email for one recipient. */
export const renderAutomatedPublishedEmail = (input: {
  readonly document: EmailDocument;
  readonly recipientLocale: Locale;
  readonly triggerPayload?: PassReminderTriggerPayload;
}): Result.Result<
  { readonly locale: Locale; readonly content: RenderedEmailContent },
  string
> => {
  const locale = resolveEmailDocumentLocale(
    input.document,
    input.recipientLocale
  );
  const required = new Set<string>(requiredEmailValueNames(input.document));
  const values: Record<string, EmailValueSnapshot> = {};
  for (const definition of input.document.values) {
    if (!required.has(definition.name)) continue;
    if (definition.source.kind !== "trigger") {
      return Result.fail(`unsupported-value-source:${definition.source.kind}`);
    }
    if (
      !input.triggerPayload ||
      input.triggerPayload.trigger !== definition.source.trigger
    ) {
      return Result.fail(`trigger-mismatch:${definition.source.trigger}`);
    }
    values[definition.name] = passReminderTriggerSnapshot(
      input.triggerPayload,
      locale
    );
  }
  return renderEmailContent({
    document: input.document,
    locale,
    values,
  }).pipe(
    Result.map((content) => ({ locale, content })),
    Result.mapError((error) => error._tag)
  );
};

export const sampleCampaignEmailContent = Effect.fn(
  "sampleCampaignEmailContent"
)(function* (
  document: EmailDocument,
  locale: Locale,
  options?: { readonly now?: Temporal.Instant }
) {
  const now = options?.now ?? (yield* currentInstant);
  return yield* Effect.fromResult(
    renderEmailContent({
      document,
      locale,
      values: sampleEmailValues(document, locale, now),
    })
  );
});

/** Lists the current publications without reading customer data. */
export const listCampaignEmailPublications = (db: WorkspaceDatabaseClient) =>
  db
    .selectDistinctOn([emails.id], {
      emailId: emails.id,
      title: emails.title,
      versionId: emailVersions.id,
      document: emailVersions.document,
    })
    .from(emails)
    .innerJoin(emailVersions, eq(emailVersions.emailId, emails.id))
    .where(isNull(emails.archivedAt))
    .orderBy(emails.id, desc(emailVersions.versionNumber))
    .pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          Option.match(decodePublishedDocument(row.document), {
            onNone: () => [],
            onSome: (document) => [{ ...row, document }],
          })
        )
      )
    );

/** The email's latest publication, unless it's archived. */
export const getCampaignEmailPublication = Effect.fn(
  "getCampaignEmailPublication"
)(function* (db: WorkspaceDatabaseClient, emailId: EmailId) {
  const [row] = yield* db
    .select({
      emailId: emails.id,
      title: emails.title,
      archivedAt: emails.archivedAt,
      versionId: emailVersions.id,
      document: emailVersions.document,
    })
    .from(emails)
    .innerJoin(emailVersions, eq(emailVersions.emailId, emails.id))
    .where(eq(emails.id, emailId))
    .orderBy(desc(emailVersions.versionNumber))
    .limit(1);
  if (!row || row.archivedAt !== null) return undefined;
  const document = decodePublishedDocument(row.document);
  if (Option.isNone(document)) return undefined;
  return { ...row, document: document.value };
});

/** Reads one immutable published email version without requiring EmailPersistence. */
export const getCampaignEmailVersion = Effect.fn("getCampaignEmailVersion")(
  function* (db: WorkspaceDatabaseClient, versionId: EmailVersionId) {
    const [row] = yield* db
      .select({
        emailId: emailVersions.emailId,
        versionId: emailVersions.id,
        document: emailVersions.document,
      })
      .from(emailVersions)
      .where(eq(emailVersions.id, versionId))
      .limit(1);
    if (!row) return undefined;
    const document = decodePublishedDocument(row.document);
    if (Option.isNone(document)) return undefined;
    return { ...row, document: document.value };
  }
);

/** Publication takes a write lock on the same logical email before inserting a version. */
export const lockCampaignEmailPublication = Effect.fn(
  "lockCampaignEmailPublication"
)(function* (emailId: EmailId) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .select({ id: emails.id })
    .from(emails)
    .where(eq(emails.id, emailId))
    .for("share");
  return yield* getCampaignEmailPublication(db, emailId);
});

/**
 * Whether the version was published by the time its automation was archived.
 * The text move can create the email after that, so the versions it published
 * with the email, in the same transaction and thus at the same time, count.
 */
const publishedByArchiving = sql`${emailVersions.publishedAt} <= greatest(coalesce(${emailCampaignAutomations.archivedAt}, 'infinity'), ${emails.createdAt})`;

/**
 * The version each linked campaign says it sends. Editable campaigns (one-off
 * drafts and non-archived automations) follow the latest publication, and
 * confirmed one-off sends use their frozen version. An archived automation
 * keeps the latest publication from before it was archived, active or not:
 * nothing its library email publishes later is its text. An editable
 * campaign's email republished with another purpose no longer matches until
 * an administrator unlinks it and links it again, since the purpose decides
 * whether consent is required. `getLinkedCampaignContent` still reads the
 * text such a campaign keeps.
 */
export const getLinkedCampaignEmails = Effect.fn("getLinkedCampaignEmails")(
  function* (db: WorkspaceDatabaseClient, campaigns: readonly CampaignRow[]) {
    const documents = new Map<CampaignId, CampaignEmailPublication>();
    const linked = campaigns.filter(({ emailId }) => emailId !== null);
    if (linked.length === 0) return documents;

    const onceIds = linked
      .filter(({ delivery }) => delivery === "once")
      .map(({ id }) => id);
    const automatedIds = linked
      .filter(({ delivery }) => delivery === "automated")
      .map(({ id }) => id);

    if (onceIds.length > 0) {
      const rows = yield* db
        .selectDistinctOn([emailCampaigns.id], {
          campaignId: emailCampaigns.id,
          status: emailCampaigns.status,
          purpose: emailCampaigns.purpose,
          templateKey: emailCampaigns.templateKey,
          email: {
            emailId: emails.id,
            title: emails.title,
            versionId: emailVersions.id,
            document: emailVersions.document,
          },
        })
        .from(emailCampaigns)
        .innerJoin(emails, eq(emails.id, emailCampaigns.emailId))
        .leftJoin(
          emailCampaignSends,
          and(
            eq(emailCampaignSends.campaignId, emailCampaigns.id),
            isNull(emailCampaignSends.automationVersionId)
          )
        )
        .innerJoin(
          emailVersions,
          and(
            eq(emailVersions.emailId, emails.id),
            or(
              and(
                eq(emailCampaigns.status, "draft"),
                isNull(emails.archivedAt)
              ),
              and(
                ne(emailCampaigns.status, "draft"),
                eq(emailVersions.id, emailCampaignSends.frozenEmailVersionId)
              )
            )
          )
        )
        .where(
          and(
            inArray(emailCampaigns.id, onceIds),
            eq(emailCampaigns.delivery, "once")
          )
        )
        .orderBy(emailCampaigns.id, desc(emailVersions.versionNumber));
      for (const row of rows) {
        const document = Option.getOrUndefined(
          decodePublishedDocument(row.email.document)
        );
        if (
          document?.purpose === row.purpose &&
          (row.status === "draft" || document.templateKey === row.templateKey)
        )
          documents.set(row.campaignId, { ...row.email, document });
      }
    }

    if (automatedIds.length > 0) {
      const rows = yield* db
        .selectDistinctOn([emailCampaigns.id], {
          campaignId: emailCampaigns.id,
          status: emailCampaigns.status,
          purpose: emailCampaigns.purpose,
          templateKey: emailCampaigns.templateKey,
          email: {
            emailId: emails.id,
            title: emails.title,
            versionId: emailVersions.id,
            document: emailVersions.document,
          },
        })
        .from(emailCampaigns)
        .innerJoin(emails, eq(emails.id, emailCampaigns.emailId))
        .leftJoin(
          emailCampaignAutomations,
          eq(emailCampaignAutomations.campaignId, emailCampaigns.id)
        )
        .innerJoin(
          emailVersions,
          and(
            eq(emailVersions.emailId, emails.id),
            or(
              and(
                ne(emailCampaigns.status, "archived"),
                isNull(emails.archivedAt)
              ),
              and(
                eq(emailCampaigns.status, "archived"),
                publishedByArchiving,
                sql`${emailVersions.document}->>'purpose' = ${emailCampaigns.purpose}`
              )
            )
          )
        )
        .where(
          and(
            inArray(emailCampaigns.id, automatedIds),
            eq(emailCampaigns.delivery, "automated")
          )
        )
        .orderBy(emailCampaigns.id, desc(emailVersions.versionNumber));
      for (const row of rows) {
        const document = Option.getOrUndefined(
          decodePublishedDocument(row.email.document)
        );
        if (document?.purpose === row.purpose)
          documents.set(row.campaignId, { ...row.email, document });
      }
    }

    return documents;
  }
);

export const getLinkedCampaignEmail = (
  db: WorkspaceDatabaseClient,
  campaign: CampaignRow
) =>
  getLinkedCampaignEmails(db, [campaign]).pipe(
    Effect.map((publications) => publications.get(campaign.id))
  );

/** One-off campaigns are editable in Draft, automated ones until archived. */
export const isEditableCampaign = ({ delivery, status }: CampaignRow) =>
  delivery === "automated" ? status !== "archived" : status === "draft";

/**
 * The texts of the campaign's library email, which the campaign keeps when
 * it's unlinked or copied. An editable campaign whose email no longer
 * matches, because it was republished with another purpose, keeps the last
 * ones published with the campaign's own. None for a campaign with its own
 * text, or an email that isn't written text.
 */
export const getLinkedCampaignContent = Effect.fn("getLinkedCampaignContent")(
  function* (
    db: WorkspaceDatabaseClient,
    campaign: CampaignRow,
    linked: { readonly document: EmailDocument } | undefined
  ) {
    if (linked) return writtenCampaignContent(linked.document);
    if (campaign.emailId === null || !isEditableCampaign(campaign))
      return Option.none<CampaignLocalizedContent>();
    const [last] = yield* db
      .select({ document: emailVersions.document })
      .from(emailVersions)
      .where(
        and(
          eq(emailVersions.emailId, campaign.emailId),
          sql`${emailVersions.document}->>'purpose' = ${campaign.purpose}`
        )
      )
      .orderBy(desc(emailVersions.versionNumber))
      .limit(1);
    return Option.fromUndefinedOr(last).pipe(
      Option.flatMap(({ document }) => decodePublishedDocument(document)),
      Option.flatMap(writtenCampaignContent)
    );
  }
);
