import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type EmailDraft,
  EmailId,
  type EmailValueSnapshot,
} from "@deskohub/workspace-admin-api";
import {
  EmailLibrary,
  emailDraftFromJson,
  emailDraftToJson,
} from "@deskohub/workspace-backend/features/emails/backend/email-library";
import {
  EmailNotFound,
  EmailPublicationInvalid,
} from "@deskohub/workspace-backend/features/emails/backend/email-persistence.service";
import { Effect, Layer, Match, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AdministratorUnauthorizedError } from "@/features/administrators/server/administrator-authorization.server";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";

const local = <A, E>(
  use: (library: EmailLibrary["Service"]) => Effect.Effect<A, E>
) =>
  Effect.suspend(() =>
    Effect.flatMap(EmailLibrary, use).pipe(
      Effect.provide(
        EmailLibrary.Default.pipe(Layer.provide(WorkspaceDatabase.Default))
      )
    )
  );

const refusedAdministrator = () =>
  Effect.fail(
    new AdministratorUnauthorizedError({
      message: "The Workspace backend refused the administrator.",
    })
  );

const refusals = {
  CallerUnauthenticated: refusedAdministrator,
  CallerForbidden: refusedAdministrator,
};

/** The reusable emails that aren't archived, read from a connected backend client. */
export const listReusableEmailsFromBackend = (
  client: Pick<WorkspaceRpcClient, "listReusableEmails">
) =>
  client.listReusableEmails().pipe(
    Effect.map((entries) =>
      entries.map(({ emailId, title, publishedVersion }) => ({
        emailId: EmailId.make(emailId),
        title,
        publishedVersion,
      }))
    )
  );

/** The reusable emails that aren't archived, by title. */
export const listReusableEmails = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.list()),
    (client) =>
      listReusableEmailsFromBackend(client).pipe(Effect.catchTags(refusals))
  );

/** One reusable email as its editor opens it, read from a connected backend client. */
export const readReusableEmailFromBackend = (
  client: Pick<WorkspaceRpcClient, "getReusableEmail">,
  locale: SupportedLocale,
  emailId: EmailId
) =>
  client.getReusableEmail({ emailId, locale }).pipe(
    Effect.flatMap((answer) =>
      Match.value(answer).pipe(
        Match.discriminatorsExhaustive("kind")({
          missing: () => Effect.succeedNone,
          found: (lookup) =>
            Effect.map(emailDraftFromJson(lookup.email.draft), (draft) =>
              Option.some({
                emailId: EmailId.make(lookup.email.emailId),
                title: lookup.email.title,
                draft,
                publishedVersion: lookup.email.publishedVersion,
                publishedImageSources: [...lookup.email.publishedImageSources],
                discounts: lookup.email.discounts.map(({ id, label }) => ({
                  id,
                  label,
                })),
                imageCloudName: lookup.email.imageCloudName,
              })
            ),
        })
      )
    )
  );

/** One reusable email as its editor opens it; none when missing or archived. */
export const readReusableEmail = (locale: SupportedLocale, emailId: EmailId) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.read(emailId, locale)),
    (client) =>
      readReusableEmailFromBackend(client, locale, emailId).pipe(
        Effect.catchTags(refusals)
      )
  );

/** Starts a reusable marketing email through a connected backend client. */
export const createReusableEmailFromBackend = (
  client: Pick<WorkspaceRpcClient, "createReusableEmail">,
  title: string
) =>
  client.createReusableEmail({ title }).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map(({ emailId }) => ({ emailId: EmailId.make(emailId) }))
  );

/** Starts a reusable marketing email with an empty draft. */
export const createReusableEmail = (locale: SupportedLocale, title: string) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.create(title)),
    (client) =>
      createReusableEmailFromBackend(client, title).pipe(
        Effect.catchTags(refusals)
      )
  );

/**
 * Saves a reusable email's draft through a connected backend client,
 * publishing it when asked. Remote refusals come back as the local failures,
 * so the action's copy reads both alike.
 */
export const writeReusableEmailFromBackend = (
  client: Pick<WorkspaceRpcClient, "writeReusableEmail">,
  input: {
    readonly emailId: EmailId;
    readonly draft: EmailDraft;
    readonly publish: boolean;
  }
) =>
  emailDraftToJson(input.draft).pipe(
    Effect.flatMap((draft) => client.writeReusableEmail({ ...input, draft })),
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminEmailNotFound: () =>
        Effect.fail(new EmailNotFound({ emailId: input.emailId })),
      AdminEmailPublicationInvalid: () =>
        Effect.fail(new EmailPublicationInvalid({ emailId: input.emailId })),
    })
  );

/**
 * Saves a reusable email's draft, publishing it when asked. A remote refusal
 * comes back as the local failure, so the action's copy reads both alike.
 */
export const writeReusableEmail = (
  locale: SupportedLocale,
  input: {
    readonly emailId: EmailId;
    readonly draft: EmailDraft;
    readonly publish: boolean;
  }
) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.write(input)),
    (client) =>
      writeReusableEmailFromBackend(client, input).pipe(
        Effect.catchTags(refusals)
      )
  );

/** Renders one language of a draft through a connected backend client. */
export const previewEmailDraftFromBackend = (
  client: Pick<WorkspaceRpcClient, "previewEmailDraft">,
  input: {
    readonly draft: EmailDraft;
    readonly locale: SupportedLocale;
    readonly values?: Readonly<Record<string, EmailValueSnapshot>>;
    readonly omittedFields?: ReadonlyArray<string>;
  }
) =>
  emailDraftToJson(input.draft).pipe(
    Effect.flatMap((draft) =>
      client.previewEmailDraft({
        draft,
        locale: input.locale,
        ...(input.values !== undefined && { values: input.values }),
        ...(input.omittedFields !== undefined && {
          omittedFields: input.omittedFields,
        }),
      })
    )
  );

/** Renders one language of a draft as its recipients would see it. */
export const previewEmailDraft = (
  locale: SupportedLocale,
  input: {
    readonly draft: EmailDraft;
    readonly locale: SupportedLocale;
    readonly values?: Readonly<Record<string, EmailValueSnapshot>>;
    readonly omittedFields?: ReadonlyArray<string>;
  }
) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.preview(input)),
    (client) =>
      previewEmailDraftFromBackend(client, input).pipe(
        Effect.catchTags(refusals)
      )
  );
