import { Effect, Schema } from "effect";
import { uuidSchema } from "./identifiers";

export const base64UrlSecretSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)
);

export const CliAuthenticationCode = base64UrlSecretSchema
  .pipe(Schema.brand("CliAuthenticationCode"))
  .annotate({ identifier: "CliAuthenticationCode", credential: true });
export type CliAuthenticationCode = typeof CliAuthenticationCode.Type;

export const CliSessionId = uuidSchema
  .pipe(Schema.brand("CliSessionId"))
  .annotate({ identifier: "CliSessionId" });
export type CliSessionId = typeof CliSessionId.Type;

export const AdministrationActorEmail = Schema.Trim.check(Schema.isNonEmpty())
  .pipe(Schema.brand("AdministrationActorEmail"))
  .annotate({
    identifier: "AdministrationActorEmail",
    description:
      "Login email of the administrator account that approved or performed an action, as it was at that time.",
  });
export type AdministrationActorEmail = typeof AdministrationActorEmail.Type;

const maxActorNameLength = 80;

export const AdministrationActorName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(maxActorNameLength)
)
  .pipe(Schema.brand("AdministrationActorName"))
  .annotate({
    identifier: "AdministrationActorName",
    description:
      "Short name of the administrator that approved an action: the account email, shortened to 80 characters, or the Basic-auth username from servers that predate administrator accounts.",
  });
export type AdministrationActorName = typeof AdministrationActorName.Type;

/** The account email as an actor name, ending in an ellipsis when too long. */
export const toAdministrationActorName = (email: AdministrationActorEmail) =>
  AdministrationActorName.make(
    email.length <= maxActorNameLength
      ? email
      : `${email.slice(0, maxActorNameLength - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
  );

export const CLI_BUILD_TARGETS = [
  "development",
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64-baseline",
] as const;

export const CliBuildTarget = Schema.Literals(CLI_BUILD_TARGETS);
export type CliBuildTarget = typeof CliBuildTarget.Type;

export const CliClientName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(80)
);
export type CliClientName = typeof CliClientName.Type;

export const CliSession = Schema.Struct({
  id: CliSessionId,
  /**
   * Released dhw versions cap the approver at 80 characters and read null as a
   * legacy session, so this stays a short name.
   */
  approvedBy: Schema.NullOr(AdministrationActorName).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  /** Null only from servers that predate administrator accounts. */
  approvedByEmail: Schema.NullOr(AdministrationActorEmail).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  clientName: CliClientName,
  cliVersion: Schema.String,
  buildTarget: CliBuildTarget,
  createdAt: Schema.String,
  lastUsedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});
export type CliSession = typeof CliSession.Type;
