"use server";

import { EmailDraft, EmailId } from "@deskohub/workspace-admin-api";
import { Effect, Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import {
  createReusableEmail as createLibraryEmail,
  createReusableEmailFromBackend,
  writeReusableEmail as writeLibraryEmail,
  writeReusableEmailFromBackend,
} from "@/features/emails/admin/email-administration-transport.server";
import type { Locale } from "@/features/i18n";
import { emailsEditorActionFailureCopy } from "../editor/editor-action-failure-copy";

const capabilities = Layer.empty;
const libraryHref = administrationHref(
  "/[locale]/admin/email-campaigns/library"
);

const createReusableEmailAction = defineAdministrationAction(
  {
    operation: "emails.admin.create",
    change: (input) =>
      administrationRpcChange("AdminEmails.createReusableEmail", input),
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({ title: Schema.Trim.check(Schema.isNonEmpty()) })
    ),
    capabilities,
    failureCopy: emailsEditorActionFailureCopy,
    installed: ({ title }, _context, client) =>
      createReusableEmailFromBackend(client, title),
    revalidates: () => [libraryHref],
  },
  Effect.fn("createReusableEmail")(function* (
    { title },
    { locale }: { readonly locale: Locale }
  ) {
    return yield* createLibraryEmail(locale, title);
  })
);

/** Saves the draft here or on the Workspace backend, publishing it when asked. */
const writeReusableEmailWorkflow = (
  input: {
    readonly emailId: EmailId;
    readonly draft: EmailDraft;
    readonly publish: boolean;
  },
  { locale }: { readonly locale: Locale }
) => writeLibraryEmail(locale, input);

const writeReusableEmailAction = defineAdministrationAction(
  {
    operation: "emails.admin.write-draft",
    change: (input) =>
      administrationRpcChange("AdminEmails.writeReusableEmail", input),
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        emailId: EmailId,
        draft: EmailDraft,
        publish: Schema.Boolean,
      })
    ),
    capabilities,
    failureCopy: emailsEditorActionFailureCopy,
    installed: (input, _context, client) =>
      writeReusableEmailFromBackend(client, input),
    publicFailure: (failure, locale) => {
      if (
        failure._tag === "EmailPublicationInvalid" ||
        failure._tag === "EmailImageNotAllowed"
      )
        return m.emailsLibraryPublicationInvalid({}, { locale });
      if (failure._tag === "EmailNotFound")
        return m.emailsLibraryNotFound({}, { locale });
      return undefined;
    },
    revalidates: ({ emailId, publish }) => [
      libraryHref,
      administrationHref("/[locale]/admin/email-campaigns/library/[emailId]", {
        emailId,
      }),
      ...(publish
        ? [
            administrationHref("/[locale]/admin/email-campaigns/new"),
            administrationHref("/[locale]/admin/email-campaigns"),
          ]
        : []),
    ],
  },
  writeReusableEmailWorkflow
);

export const createReusableEmail: typeof createReusableEmailAction = async (
  ...args
) => {
  "use server";
  return await createReusableEmailAction(...args);
};

export const writeReusableEmail: typeof writeReusableEmailAction = async (
  ...args
) => {
  "use server";
  return await writeReusableEmailAction(...args);
};
