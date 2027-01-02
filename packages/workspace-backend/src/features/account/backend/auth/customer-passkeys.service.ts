import { getAuthenticatorName } from "@better-auth/passkey";
import {
  type CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { AccountPasskey } from "@deskohub/workspace-domain/features/account/passkeys";
import { Context, Effect, Layer, Schema } from "effect";

const passkeyRowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  aaguid: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.Union([Schema.Date, Schema.String]),
});
const decodePasskeyRows = Schema.decodeUnknownEffect(
  Schema.Array(passkeyRowSchema)
);

/**
 * The account-page view of a passkey row: its provider comes from the
 * authenticator AAGUID, and no credential material leaves the server.
 */
const toAccountPasskey = (
  row: typeof passkeyRowSchema.Type
): AccountPasskey => ({
  id: row.id,
  name: row.name ?? undefined,
  provider: getAuthenticatorName(row.aaguid),
  createdAt: new Date(row.createdAt).toISOString(),
});

const passkeysUnavailable = (cause: unknown) =>
  customerAccountUnavailable("authentication.passkeys", cause);

interface ICustomerPasskeys {
  /** The current session account's passkeys, oldest first. */
  readonly list: Effect.Effect<
    readonly AccountPasskey[],
    CustomerAccountAccessError
  >;
}

export class CustomerPasskeys extends Context.Service<
  CustomerPasskeys,
  ICustomerPasskeys
>()("@deskohub-workspace/account/CustomerPasskeys") {
  /**
   * The capability over the host's passkey listing: Better Auth's
   * `listPasskeys` with the current request's headers. Missing headers, a
   * failed listing, or an undecodable row read as the passkey section being
   * unavailable.
   */
  static fromRequestHeaders = <E>(
    requestHeaders: Effect.Effect<Headers, E>,
    listPasskeys: (requestHeaders: Headers) => Promise<unknown>
  ) =>
    Layer.succeed(this, {
      list: requestHeaders.pipe(
        Effect.mapError(passkeysUnavailable),
        Effect.flatMap((headers) =>
          Effect.tryPromise({
            try: () => listPasskeys(headers),
            catch: passkeysUnavailable,
          })
        ),
        Effect.flatMap((rows) =>
          decodePasskeyRows(rows).pipe(Effect.mapError(passkeysUnavailable))
        ),
        Effect.map((rows) =>
          rows
            .map(toAccountPasskey)
            .toSorted((left, right) =>
              left.createdAt.localeCompare(right.createdAt)
            )
        ),
        Effect.withSpan("CustomerPasskeys.list")
      ),
    });
}
