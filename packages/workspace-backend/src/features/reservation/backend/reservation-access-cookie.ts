import { createHash } from "node:crypto";
import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Effect, Schema } from "effect";
import { makeSignedClaims } from "../../../shared/backend/signed-claims";
import { isWithinHeldLinkLifetime } from "./held-reservation-link";
import {
  getReservationAccessTokenSecret,
  type ReservationAccessTokenError,
  type ReservationAccessTokenOptions,
} from "./reservation-access-token";

export const reservationAccessCookieMaxAgeSeconds = 60 * 60 * 24;
export const reservationAccessCookieMaxAgeMilliseconds =
  reservationAccessCookieMaxAgeSeconds * 1000;

const reservationAccessCookiePurpose = "reservation-access-cookie";
export const reservationAccessCookieNamePrefix =
  "__Host-deskohub-reservation-access-";
const reservationAccessCookieClaimsSchema = Schema.Struct({
  purpose: Schema.Literal(reservationAccessCookiePurpose),
  orderId: workspaceReservationIdSchema,
  locale: Schema.Literals(locales),
  issuedAtEpochMilliseconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expiresAtEpochMilliseconds: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0)
  ),
});

type ReservationAccessCookieClaims =
  typeof reservationAccessCookieClaimsSchema.Type;

const reservationAccessCookieClaims = makeSignedClaims({
  purpose: reservationAccessCookiePurpose,
  schema: reservationAccessCookieClaimsSchema,
});

export type ReservationAccessCookieOptions = Pick<
  ReservationAccessTokenOptions,
  "now" | "secret"
> & {
  /** Opens a cookie for as long as the browser keeps it, not one day. */
  readonly held?: boolean;
};

export type ReservationAccessCookieCapability = Pick<
  ReservationAccessCookieClaims,
  | "orderId"
  | "locale"
  | "issuedAtEpochMilliseconds"
  | "expiresAtEpochMilliseconds"
>;

export type ReservationAccessCookieStore = {
  readonly get: (name: string) => { readonly value: string } | undefined;
  readonly set: (
    name: string,
    value: string,
    options: ReservationAccessCookieSetOptions
  ) => void;
};

type ReservationAccessCookieSetOptions = {
  readonly expires: Date;
  readonly httpOnly: true;
  readonly maxAge: number;
  readonly path: "/";
  readonly sameSite: "lax";
  readonly secure: true;
};

class ReservationAccessCookieError extends Data.TaggedError(
  "ReservationAccessCookieError"
)<{
  readonly code:
    | "expired-cookie"
    | "invalid-cookie"
    | "invalid-secret"
    | "missing-secret"
    | "store-unavailable";
  readonly message: string;
}> {}

const invalidCookie = (message = "Reservation access cookie is invalid.") =>
  new ReservationAccessCookieError({ code: "invalid-cookie", message });

const getCookieLifetimeError = (
  claims: Pick<
    ReservationAccessCookieClaims,
    "issuedAtEpochMilliseconds" | "expiresAtEpochMilliseconds"
  >,
  now: number,
  held = false
) => {
  const isOver = held
    ? !isWithinHeldLinkLifetime(claims.issuedAtEpochMilliseconds, now)
    : claims.expiresAtEpochMilliseconds <= now;
  if (
    claims.issuedAtEpochMilliseconds > now ||
    isOver ||
    claims.expiresAtEpochMilliseconds <= claims.issuedAtEpochMilliseconds ||
    claims.expiresAtEpochMilliseconds - claims.issuedAtEpochMilliseconds >
      reservationAccessCookieMaxAgeMilliseconds
  ) {
    return new ReservationAccessCookieError({
      code: "expired-cookie",
      message: "Reservation access cookie has expired.",
    });
  }
};

const mapSecretError = (error: ReservationAccessTokenError) =>
  new ReservationAccessCookieError({
    code:
      error.code === "missing-secret" || error.code === "invalid-secret"
        ? error.code
        : "invalid-cookie",
    message: "Reservation access cookie signing is unavailable.",
  });

export const getReservationAccessCookieName = (
  orderId: WorkspaceReservationId | string
) =>
  `${reservationAccessCookieNamePrefix}${createHash("sha256")
    .update(orderId)
    .digest("base64url")}`;

export const sealReservationAccessCookie = Effect.fn(
  "reservationAccessCookie.seal"
)(function* (
  input: {
    readonly orderId: WorkspaceReservationId;
    readonly capability: ReservationAccessCookieCapability;
  },
  options: ReservationAccessCookieOptions = {}
) {
  if (input.capability.orderId !== input.orderId) {
    return yield* invalidCookie();
  }

  const secret = yield* getReservationAccessTokenSecret(options).pipe(
    Effect.mapError(mapSecretError)
  );
  const claims = yield* Schema.decodeUnknownEffect(
    reservationAccessCookieClaimsSchema
  )({
    purpose: reservationAccessCookiePurpose,
    orderId: input.orderId,
    locale: input.capability.locale,
    issuedAtEpochMilliseconds: input.capability.issuedAtEpochMilliseconds,
    expiresAtEpochMilliseconds: input.capability.expiresAtEpochMilliseconds,
  }).pipe(Effect.mapError(() => invalidCookie()));
  const lifetimeError = getCookieLifetimeError(
    claims,
    options.now?.() ?? Date.now()
  );
  if (lifetimeError) return yield* lifetimeError;

  return yield* reservationAccessCookieClaims
    .sign(claims, [secret])
    .pipe(Effect.mapError(() => invalidCookie()));
});

export const createReservationAccessCookieCapability = Effect.fn(
  "reservationAccessCookie.createCapability"
)(
  (
    input: {
      readonly orderId: WorkspaceReservationId;
      readonly locale: Locale;
    },
    options: ReservationAccessCookieOptions = {}
  ) => {
    const issuedAtEpochMilliseconds = options.now?.() ?? Date.now();

    return Effect.succeed({
      orderId: input.orderId,
      locale: input.locale,
      issuedAtEpochMilliseconds,
      expiresAtEpochMilliseconds:
        issuedAtEpochMilliseconds + reservationAccessCookieMaxAgeMilliseconds,
    } satisfies ReservationAccessCookieCapability);
  }
);

export const openReservationAccessCookie = Effect.fn(
  "reservationAccessCookie.open"
)(function* (
  input: {
    readonly value: string;
    readonly orderId: WorkspaceReservationId;
  },
  options: ReservationAccessCookieOptions = {}
) {
  const claims = yield* reservationAccessCookieClaims
    .open(
      input.value,
      getReservationAccessTokenSecret(options).pipe(
        Effect.mapError(mapSecretError),
        Effect.map((secret) => [secret] as const)
      )
    )
    .pipe(
      Effect.catchTag("SignedClaimsError", () => Effect.fail(invalidCookie()))
    );

  if (claims.orderId !== input.orderId) {
    return yield* invalidCookie();
  }

  const lifetimeError = getCookieLifetimeError(
    claims,
    options.now?.() ?? Date.now(),
    options.held
  );
  if (lifetimeError) return yield* lifetimeError;

  return {
    orderId: claims.orderId,
    locale: claims.locale,
    issuedAtEpochMilliseconds: claims.issuedAtEpochMilliseconds,
    expiresAtEpochMilliseconds: claims.expiresAtEpochMilliseconds,
  } satisfies ReservationAccessCookieCapability;
});

export const readReservationAccessCookie = (
  store: Pick<ReservationAccessCookieStore, "get">,
  orderId: WorkspaceReservationId
) => store.get(getReservationAccessCookieName(orderId))?.value;

export const issueReservationAccessCookie = Effect.fn(
  "reservationAccessCookie.issue"
)(function* (
  input: {
    readonly orderId: WorkspaceReservationId;
    readonly capability: ReservationAccessCookieCapability;
  },
  options: ReservationAccessCookieOptions = {}
) {
  const now = options.now?.() ?? Date.now();
  const value = yield* sealReservationAccessCookie(input, {
    ...options,
    now: () => now,
  });
  const maxAge = Math.max(
    0,
    Math.floor((input.capability.expiresAtEpochMilliseconds - now) / 1_000)
  );
  return {
    name: getReservationAccessCookieName(input.orderId),
    value,
    expires: new Date(input.capability.expiresAtEpochMilliseconds),
    httpOnly: true,
    maxAge,
    path: "/",
    sameSite: "lax",
    secure: true,
  } as const;
});

export const writeReservationAccessCookie = Effect.fn(
  "reservationAccessCookie.write"
)(function* (
  store: Pick<ReservationAccessCookieStore, "set">,
  input: Parameters<typeof issueReservationAccessCookie>[0],
  options: ReservationAccessCookieOptions = {}
) {
  const { name, value, ...attributes } = yield* issueReservationAccessCookie(
    input,
    options
  );
  store.set(name, value, attributes);
});

export type { ReservationAccessCookieClaims };
