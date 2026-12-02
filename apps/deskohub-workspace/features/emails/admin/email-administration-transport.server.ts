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
import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc";
import { Effect, Layer, Match, Option } from "effect";
import { updateTag } from "next/cache";
import { WorkspaceDatabase } from "@/db/database.service";
import { AdministratorUnauthorizedError } from "@/features/administrators/server/administrator-authorization.server";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";

const library = EmailLibrary.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

const local = <A, E>(
  use: (library: EmailLibrary["Service"]) => Effect.Effect<A, E>
) => Effect.flatMap(EmailLibrary, use).pipe(Effect.provide(library));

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

/** The backend's mutation answer, with the cache tags it invalidated expired here. */
const expiring = <A>(answer: {
  readonly result: A;
  readonly invalidated: ReadonlyArray<WorkspaceCacheTag>;
}) =>
  Effect.sync(() => {
    for (const tag of answer.invalidated) updateTag(tag);
    return answer.result;
  });

/** The reusable emails that aren't archived, by title. */
export const listReusableEmails = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.list()),
    (client) =>
      client.listReusableEmails().pipe(
        Effect.map((entries) =>
          entries.map((entry) => ({
            ...entry,
            emailId: EmailId.make(entry.emailId),
          }))
        ),
        Effect.catchTags(refusals)
      )
  );

/** One reusable email as its editor opens it; none when missing or archived. */
export const readReusableEmail = (locale: SupportedLocale, emailId: EmailId) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.read(emailId, locale)),
    (client) =>
      client.getReusableEmail({ emailId, locale }).pipe(
        Effect.flatMap((answer) =>
          Match.value(answer).pipe(
            Match.discriminatorsExhaustive("kind")({
              missing: () => Effect.succeedNone,
              found: (lookup) =>
                Effect.map(emailDraftFromJson(lookup.email.draft), (draft) =>
                  Option.some({
                    ...lookup.email,
                    emailId: EmailId.make(lookup.email.emailId),
                    draft,
                    publishedImageSources: [
                      ...lookup.email.publishedImageSources,
                    ],
                    discounts: [...lookup.email.discounts],
                    imageCloudName: lookup.email.imageCloudName,
                  })
                ),
            })
          )
        ),
        Effect.catchTags(refusals)
      )
  );

/** Starts a reusable marketing email with an empty draft. */
export const createReusableEmail = (locale: SupportedLocale, title: string) =>
  withAdministrationTransport(
    locale,
    local((emails) => emails.create(title)),
    (client) =>
      client.createReusableEmail({ title }).pipe(
        Effect.flatMap(expiring),
        Effect.map(({ emailId }) => ({ emailId: EmailId.make(emailId) })),
        Effect.catchTags(refusals)
      )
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
      emailDraftToJson(input.draft).pipe(
        Effect.flatMap((draft) =>
          client.writeReusableEmail({ ...input, draft })
        ),
        Effect.flatMap(expiring),
        Effect.catchTags({
          ...refusals,
          AdminEmailNotFound: () =>
            Effect.fail(new EmailNotFound({ emailId: input.emailId })),
          AdminEmailPublicationInvalid: () =>
            Effect.fail(
              new EmailPublicationInvalid({ emailId: input.emailId })
            ),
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
      emailDraftToJson(input.draft).pipe(
        Effect.flatMap((draft) =>
          client.previewEmailDraft({ ...input, draft })
        ),
        Effect.catchTags(refusals)
      )
  );
