import "server-only";

import { EmailDraft, EmailId } from "@deskohub/workspace-admin-api";
import { Effect, Layer, Option, Schema } from "effect";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import {
  listReusableEmails,
  readReusableEmail,
} from "@/features/emails/admin/email-administration-transport.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";

export const loadEmailLibrary = async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "emails.admin.list",
    listReusableEmails(locale),
    Layer.empty
  );
};

export const loadReusableEmail = async (rawId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "emails.admin.get",
    Effect.gen(function* () {
      const emailId = Option.getOrUndefined(
        Schema.decodeUnknownOption(EmailId)(rawId)
      );
      if (!emailId) return yield* new AdministrationRecordNotFound();
      const found = yield* readReusableEmail(locale, emailId);
      if (Option.isNone(found))
        return yield* new AdministrationRecordNotFound();
      return {
        ...found.value,
        draft: yield* Schema.encodeEffect(EmailDraft)(found.value.draft),
      };
    }),
    Layer.empty
  );
};
