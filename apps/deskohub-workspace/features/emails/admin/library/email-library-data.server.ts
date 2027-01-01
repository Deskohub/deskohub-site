import "server-only";

import { EmailDraft, EmailId } from "@deskohub/workspace-admin-api";
import { Effect, Layer, Option, Schema } from "effect";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import {
  listReusableEmails,
  listReusableEmailsFromBackend,
  readReusableEmail,
  readReusableEmailFromBackend,
} from "@/features/emails/admin/email-administration-transport.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";

const decodeReusableEmailId = (rawId: string) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(EmailId)(rawId));

const encodeReusableEmail = <T extends { readonly draft: EmailDraft }>(
  found: Option.Option<T>
) =>
  Effect.gen(function* () {
    if (Option.isNone(found)) return yield* new AdministrationRecordNotFound();
    return {
      ...found.value,
      draft: yield* Schema.encodeEffect(EmailDraft)(found.value.draft),
    };
  });

export const loadEmailLibrary = async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "emails.admin.list",
    listReusableEmails(locale),
    Layer.empty,
    {
      locale,
      query: listReusableEmailsFromBackend,
    }
  );
};

export const loadReusableEmail = async (rawId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "emails.admin.get",
    Effect.gen(function* () {
      const emailId = decodeReusableEmailId(rawId);
      if (!emailId) return yield* new AdministrationRecordNotFound();
      return yield* encodeReusableEmail(
        yield* readReusableEmail(locale, emailId)
      );
    }),
    Layer.empty,
    {
      locale,
      query: Effect.fnUntraced(function* (client) {
        const emailId = decodeReusableEmailId(rawId);
        if (!emailId) {
          // An empty identifier never reaches getReusableEmail, yet the paired
          // API still checks the current session and administrator grant.
          return yield* listReusableEmailsFromBackend(client).pipe(
            Effect.andThen(Effect.fail(new AdministrationRecordNotFound()))
          );
        }
        return yield* encodeReusableEmail(
          yield* readReusableEmailFromBackend(client, locale, emailId)
        );
      }),
    }
  );
};
