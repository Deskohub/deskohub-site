import {
  type SupportedLocale,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import type { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import type {
  CurrentCustomerSession,
  CustomerSession,
} from "@deskohub/workspace-customer-api";
import { Context, Effect, Option, type Result, Schema } from "effect";
import { Headers } from "effect/http";
import { RpcMiddleware } from "effect/rpc";
import { allowlistCallerCookies } from "./caller-cookies";
import { CorrelationId, correlationIdHeader } from "./correlation";
import { BackendUnavailable } from "./errors";

export interface AnonymousCaller {
  readonly correlationId: string;
  readonly locale: SupportedLocale;
  readonly clientAddress: Option.Option<string>;
  readonly userAgent: Option.Option<string>;
  /** The request's `Signature-Agent`, by which some AI agents name themselves. */
  readonly signatureAgent?: string;
  readonly cookie?: string;
  /**
   * Set only when the visitor's device consented to analytics, with their
   * analytics identifier once one exists. The backend evaluates its release
   * switches for this visitor, or for the account of a consenting device.
   */
  readonly analyticsConsent?: { readonly visitorId?: string };
}

type VerifiedCallerSession = {
  readonly customer: CustomerSession;
  readonly deletionPending: boolean;
  readonly review: boolean;
};

export class Caller extends Context.Service<
  Caller,
  AnonymousCaller & {
    readonly session?: Result.Result<
      Option.Option<VerifiedCallerSession>,
      CallerAuthenticationUnavailable | CallerEmailUnverified
    >;
  }
>()("@deskohub/workspace-rpc/Caller") {}

export class InvalidCallerHeaders extends Schema.TaggedError<InvalidCallerHeaders>()(
  "InvalidCallerHeaders",
  {}
) {}

export class CallerContext extends RpcMiddleware.Service<
  CallerContext,
  { provides: Caller; clientError: BackendUnavailable }
>()("@deskohub/workspace-rpc/CallerContext", {
  error: InvalidCallerHeaders,
  requiredForClient: true,
}) {}

export class CallerUnauthenticated extends Schema.TaggedError<CallerUnauthenticated>()(
  "CallerUnauthenticated",
  {}
) {}

export class CallerForbidden extends Schema.TaggedError<CallerForbidden>()(
  "CallerForbidden",
  {}
) {}

export class CallerAuthenticationUnavailable extends Schema.TaggedError<CallerAuthenticationUnavailable>()(
  "CallerAuthenticationUnavailable",
  {}
) {}

export class CallerDeletionPending extends Schema.TaggedError<CallerDeletionPending>()(
  "CallerDeletionPending",
  {}
) {}

export class CallerEmailUnverified extends Schema.TaggedError<CallerEmailUnverified>()(
  "CallerEmailUnverified",
  {}
) {}

export class RequireCustomer extends RpcMiddleware.Service<
  RequireCustomer,
  { provides: CurrentCustomerSession; requires: Caller }
>()("@deskohub/workspace-rpc/RequireCustomer", {
  error: Schema.Union([
    CallerUnauthenticated,
    CallerForbidden,
    CallerAuthenticationUnavailable,
    CallerDeletionPending,
    CallerEmailUnverified,
  ]),
}) {}

export class RequireAdministrator extends RpcMiddleware.Service<
  RequireAdministrator,
  { provides: CurrentAdministrationCaller; requires: Caller }
>()("@deskohub/workspace-rpc/RequireAdministrator", {
  error: Schema.Union([
    CallerUnauthenticated,
    CallerForbidden,
    CallerAuthenticationUnavailable,
  ]),
}) {}

const localeHeader = "x-deskohub-locale";
const addressHeader = "x-deskohub-client-address";
// Fetch can add its own transport User-Agent. The RPC server joins it with
// the per-RPC headers, so the browser value needs a separate header name.
const userAgentHeader = "x-deskohub-user-agent";
const signatureAgentHeader = "x-deskohub-signature-agent";

const decodeIpAddress = Schema.decodeUnknownOption(Schema.IpAddressFromString);

// A browser user-agent can contain commas. Its wire value cannot, so a
// transport header joined with an RPC header fails before it is decoded.
// Base64url needs up to four characters per UTF-16 code unit of the UA.
const maxUserAgentLength = 2048;
const UserAgent = Schema.String.check(
  Schema.isMaxLength(maxUserAgentLength * 4),
  Schema.isBase64Url()
).pipe(
  Schema.decodeTo(Schema.StringFromBase64Url),
  Schema.check(
    Schema.isMaxLength(maxUserAgentLength),
    Schema.isPattern(/^[^\r\n]+$/),
    Schema.makeFilter((value) => !value.includes("\0"), {
      expected: "no NUL bytes",
    })
  )
);

const analyticsConsentHeader = "x-deskohub-visitor-analytics";
/** The longest analytics identifier a caller may carry. */
export const maxCallerVisitorIdLength = 256;
// `granted`, then the identifier: `granted;<base64url of the identifier>`. An
// identifier can hold commas and characters a header can't.
const analyticsConsentGranted = "granted";
const VisitorId = Schema.String.check(
  Schema.isMaxLength(maxCallerVisitorIdLength * 4),
  Schema.isBase64Url()
).pipe(
  Schema.decodeTo(Schema.StringFromBase64Url),
  Schema.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxCallerVisitorIdLength)
  )
);
const encodeVisitorId = Schema.encodeEffect(VisitorId);
const decodeVisitorId = Schema.decodeUnknownEffect(VisitorId);

const encodeAnalyticsConsent = ({
  visitorId,
}: NonNullable<AnonymousCaller["analyticsConsent"]>) =>
  visitorId === undefined
    ? Effect.succeed(analyticsConsentGranted)
    : Effect.map(
        encodeVisitorId(visitorId),
        (encoded) => `${analyticsConsentGranted};${encoded}`
      );

const decodeAnalyticsConsent = (value: string) =>
  value === analyticsConsentGranted
    ? Effect.succeed({})
    : Effect.map(
        decodeVisitorId(value.slice(analyticsConsentGranted.length + 1)),
        (visitorId) => ({ visitorId })
      );

export const CallerHeaders = Schema.Struct({
  [correlationIdHeader]: CorrelationId,
  [localeHeader]: Schema.Literals(supportedLocales),
  [addressHeader]: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((value) => Option.isSome(decodeIpAddress(value)), {
        expected: "a single IP address",
      })
    )
  ),
  [userAgentHeader]: Schema.optionalKey(UserAgent),
  [analyticsConsentHeader]: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^granted(?:;[A-Za-z0-9_-]+)?$/))
  ),
  // It can contain commas too, so it takes the user agent's wire form.
  [signatureAgentHeader]: Schema.optionalKey(UserAgent),
  cookie: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((value) => allowlistCallerCookies(value) === value, {
        expected: "allowlisted workspace cookies",
      })
    )
  ),
});

const decodeHeaders = Schema.decodeUnknownEffect(CallerHeaders);

export const decodeCallerHeaders = (
  headers: Headers.Headers
): Effect.Effect<AnonymousCaller, InvalidCallerHeaders> =>
  Effect.gen(function* () {
    const caller = yield* decodeHeaders(headers);
    const consent = caller[analyticsConsentHeader];
    const decoded: AnonymousCaller = {
      correlationId: caller[correlationIdHeader],
      locale: caller[localeHeader],
      clientAddress: Option.fromNullishOr(caller[addressHeader]),
      userAgent: Option.fromNullishOr(caller[userAgentHeader]),
      ...(caller[signatureAgentHeader] !== undefined && {
        signatureAgent: caller[signatureAgentHeader],
      }),
      ...(caller.cookie !== undefined && { cookie: caller.cookie }),
      ...(consent !== undefined && {
        analyticsConsent: yield* decodeAnalyticsConsent(consent),
      }),
    };
    return decoded;
  }).pipe(Effect.mapError(() => new InvalidCallerHeaders()));

const encodeHeaders = Schema.encodeEffect(CallerHeaders);

export const encodeCallerHeaders = Effect.fnUntraced(
  function* (caller: AnonymousCaller) {
    const cookie = allowlistCallerCookies(caller.cookie);
    return yield* encodeHeaders({
      [correlationIdHeader]: caller.correlationId,
      [localeHeader]: caller.locale,
      ...Option.match(caller.clientAddress, {
        onNone: () => ({}),
        onSome: (address) => ({ [addressHeader]: address }),
      }),
      ...Option.match(caller.userAgent, {
        onNone: () => ({}),
        onSome: (userAgent) => ({ [userAgentHeader]: userAgent }),
      }),
      ...(caller.signatureAgent !== undefined && {
        [signatureAgentHeader]: caller.signatureAgent,
      }),
      ...(cookie !== undefined && { cookie }),
      ...(caller.analyticsConsent && {
        [analyticsConsentHeader]: yield* encodeAnalyticsConsent(
          caller.analyticsConsent
        ),
      }),
    });
  },
  Effect.map(Headers.fromInput),
  Effect.mapError(() => new BackendUnavailable({ reason: "caller" }))
);

export const layerCallerContextClient = (caller: AnonymousCaller) =>
  RpcMiddleware.layerClient(CallerContext, ({ next, request }) =>
    encodeCallerHeaders(caller).pipe(
      Effect.flatMap((headers) =>
        next({ ...request, headers: Headers.merge(request.headers, headers) })
      )
    )
  );
