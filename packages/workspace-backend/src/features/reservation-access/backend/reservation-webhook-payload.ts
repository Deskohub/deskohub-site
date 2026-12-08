import {
  type DotyposReservationId,
  DotyposReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/dotypos-reservation-id";
import { Data, Result, Schema } from "effect";

/** The Dotypos reservation webhook body was not a list of reservation ids. */
export class ReservationWebhookPayloadInvalid extends Data.TaggedError(
  "ReservationWebhookPayloadInvalid"
) {}

const jsonNumberPattern = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

/** The exact signed 64-bit digits of a JSON number token, if it is one. */
const normalizeReservationId = (token: string) => {
  const match = jsonNumberPattern.exec(token);
  if (!match) return;
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (!digits) return "0";

  const significantDigits = digits.replace(/0+$/, "");
  const trailingZeros = digits.length - significantDigits.length;
  const scale = Number(exponent) - fraction.length + trailingZeros;
  if (
    scale < 0 ||
    !Number.isSafeInteger(scale) ||
    significantDigits.length + scale > 19
  ) {
    return;
  }

  const magnitude = significantDigits + "0".repeat(scale);
  const maxMagnitude =
    sign === "-" ? "9223372036854775808" : "9223372036854775807";
  if (magnitude.length === 19 && magnitude > maxMagnitude) return;
  return sign + magnitude;
};

const reservationIdPattern = /^-?\d{1,19}$/;
const decodePayload = Schema.decodeUnknownResult(
  Schema.NonEmptyArray(
    Schema.Struct({
      reservationid: DotyposReservationIdSchema.check(
        Schema.isPattern(reservationIdPattern),
        // A quoted id gets the same signed 64-bit bound as a numeric one.
        Schema.makeFilter((id) => normalizeReservationId(id) !== undefined)
      ),
    })
  )
);

/**
 * The distinct reservation ids a Dotypos reservation webhook body names.
 * Dotypos V1 sends each `reservationid` as a JSON long, so the ids keep the
 * source digits instead of the rounded JavaScript number.
 */
export const decodeReservationWebhookIds = (
  body: string
): Result.Result<
  ReadonlySet<DotyposReservationId>,
  ReservationWebhookPayloadInvalid
> =>
  Result.try({
    try: (): unknown =>
      JSON.parse(body, (key, value, context?: { source: string }) =>
        key === "reservationid"
          ? (normalizeReservationId(context?.source ?? "") ?? value)
          : value
      ),
    catch: () => new ReservationWebhookPayloadInvalid(),
  }).pipe(
    Result.flatMap((payload) =>
      Result.mapError(
        decodePayload(payload),
        () => new ReservationWebhookPayloadInvalid()
      )
    ),
    Result.map(
      (items): ReadonlySet<DotyposReservationId> =>
        new Set(items.map((item) => item.reservationid))
    )
  );
