"use server";

import {
  CliAuthenticationCode,
  CliSessionId,
} from "@deskohub/workspace-admin-api";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Layer, Predicate, Schema, SchemaGetter } from "effect";
import { redirect } from "next/navigation";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import {
  administrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { resolveActionLocale } from "@/features/i18n/server/action-locale";
import type { WorkspaceActionFailureCopy } from "@/shared/backend/workspace-action";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import { CliAuthentication } from "./cli-authentication.service";
import {
  cliSessionDurationFieldsSchema,
  cliSessionLifetimeSchema,
  renameCliSessionStandardSchema,
} from "./contracts";

const strict = { errors: "all", onExcessProperty: "error" } as const;

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.adminCliActionTimedOut,
  unexpected: m.adminCliActionFailedUnexpectedly,
};

const sessionsPath = () => [administrationHref("/[locale]/admin/cli/sessions")];

const finishRenameCliSession = (renamed: boolean, locale: Locale) =>
  renamed
    ? Effect.succeed({ notice: m.adminCliRenameSaved({}, { locale }) })
    : Effect.fail(
        new PublicSafeActionError({
          message: m.adminCliRenameSessionMissing({}, { locale }),
        })
      );

const { Duration, Never } = cliSessionLifetimeSchema.cases;

const approvalFieldsSchema = Schema.Struct({
  code: CliAuthenticationCode,
  sessionLifetime: Schema.Union([
    Never,
    cliSessionDurationFieldsSchema.pipe(
      Schema.decodeTo(Duration, {
        decode: SchemaGetter.transform((fields) => Duration.make(fields)),
        encode: SchemaGetter.transform(({ amount, unit }) => ({
          amount,
          unit,
        })),
      })
    ),
  ]),
});

// The form actions pass submitted values, which the schemas validate.
const approvalSchema: StandardSchemaV1<
  unknown,
  typeof approvalFieldsSchema.Type
> = Schema.toStandardSchemaV1(approvalFieldsSchema, { parseOptions: strict });

const revocationFieldsSchema = Schema.Struct({ sessionId: CliSessionId });

const revocationSchema: StandardSchemaV1<
  unknown,
  typeof revocationFieldsSchema.Type
> = Schema.toStandardSchemaV1(revocationFieldsSchema, {
  parseOptions: strict,
});

const approveCliAuthenticationAction = defineAdministrationAction(
  {
    operation: "cli-authentication.approve",
    change: (input) =>
      administrationRpcChange("AdminCli.approveAuthentication", input),
    failureCopy,
    schema: approvalSchema,
    // The code authenticates the waiting CLI.
    logInput: false,
    capabilities: Layer.empty,
    // The code travels to the backend only in the request body.
    installed: (input, _context, client) =>
      client
        .approveCliAuthentication(input)
        .pipe(Effect.map(({ result }) => result)),
  },
  // The code travels to the backend only in the request body.
  Effect.fn(function* (input, { locale }) {
    return yield* withAdministrationTransport(
      locale,
      Effect.gen(function* () {
        const approvedBy = yield* CurrentAdministrator;
        const authentication = yield* CliAuthentication;
        return yield* authentication.approve({ ...input, approvedBy });
      }).pipe(Effect.provide(CliAuthentication.Live)),
      (client) =>
        client
          .approveCliAuthentication(input)
          .pipe(Effect.map(({ result }) => result))
    );
  })
);

/** Approves the CLI request the form names, then shows the outcome. */
export async function approveCliAuthentication(formData: FormData) {
  const code = formData.get("code");
  const approval = await approveCliAuthenticationAction({
    code,
    sessionLifetime:
      formData.get("neverExpire") === "on"
        ? Never.make({})
        : {
            amount: formData.get("lifetimeAmount"),
            unit: formData.get("lifetimeUnit"),
          },
  });

  const search = new URLSearchParams({
    code: Predicate.isString(code) ? code : "",
    result: approval.data === undefined ? "error" : "approved",
  });
  redirect(
    localizeAdministrationHref(
      `${administrationHref("/[locale]/admin/cli/authenticate")}?${search}`,
      await resolveActionLocale()
    )
  );
}

const revokeCliSessionAction = defineAdministrationAction(
  {
    operation: "cli-authentication.revoke",
    change: (input) => administrationRpcChange("AdminCli.revokeSession", input),
    failureCopy,
    schema: revocationSchema,
    capabilities: Layer.empty,
    installed: (input, _context, client) =>
      client.revokeCliSession(input).pipe(Effect.map(({ result }) => result)),
    revalidates: sessionsPath,
  },
  Effect.fn(function* (input, { locale }) {
    return yield* withAdministrationTransport(
      locale,
      Effect.gen(function* () {
        const administrator = yield* CurrentAdministrator;
        const authentication = yield* CliAuthentication;
        return {
          revoked: yield* authentication.revoke({
            owner: administrator.accountId,
            sessionId: input.sessionId,
          }),
        };
      }).pipe(Effect.provide(CliAuthentication.Live)),
      (client) =>
        client.revokeCliSession(input).pipe(Effect.map(({ result }) => result))
    );
  })
);

/** Revokes one of the administrator's own CLI sessions, then shows the outcome. */
export async function revokeCliSession(formData: FormData) {
  const revocation = await revokeCliSessionAction({
    sessionId: formData.get("sessionId"),
  });

  const search = new URLSearchParams({
    result: revocation.data?.revoked === true ? "revoked" : "unchanged",
  });
  redirect(
    localizeAdministrationHref(
      `${administrationHref("/[locale]/admin/cli/sessions")}?${search}`,
      await resolveActionLocale()
    )
  );
}

const renameCliSessionAction = defineAdministrationAction(
  {
    operation: "cli-authentication.rename-session",
    change: (input) => administrationRpcChange("AdminCli.renameSession", input),
    schema: renameCliSessionStandardSchema,
    failureCopy,
    fallback: m.adminCliRenameFailed,
    capabilities: Layer.empty,
    installed: (input, { locale }, client) =>
      client
        .renameCliSession(input)
        .pipe(
          Effect.flatMap(({ result }) =>
            finishRenameCliSession(result.renamed, locale)
          )
        ),
    revalidates: sessionsPath,
  },
  Effect.fn(function* (input, { locale }) {
    const renamed = yield* withAdministrationTransport(
      locale,
      Effect.gen(function* () {
        const administrator = yield* CurrentAdministrator;
        const authentication = yield* CliAuthentication;
        return yield* authentication.renameSession({
          owner: administrator.accountId,
          sessionId: input.sessionId,
          clientName: input.clientName,
        });
      }).pipe(Effect.provide(CliAuthentication.Live)),
      (client) =>
        client
          .renameCliSession(input)
          .pipe(Effect.map(({ result }) => result.renamed))
    );
    return yield* finishRenameCliSession(renamed, locale);
  })
);

export const renameCliSession: typeof renameCliSessionAction = async (
  ...args: Parameters<typeof renameCliSessionAction>
) => {
  "use server";
  return await renameCliSessionAction(...args);
};
