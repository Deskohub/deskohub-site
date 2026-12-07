import { isMatchingSecret } from "@deskohub/secret-comparison";
import {
  type DotyposReservationId,
  DotyposReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/dotypos-reservation-id";
import { Result, Schema } from "effect";

const reservationIdPattern = /^-?\d{1,19}$/;
const decodePayload = Schema.decodeUnknownResult(
  Schema.NonEmptyArray(
    Schema.Struct({
      reservationid: DotyposReservationIdSchema.check(
        Schema.isPattern(reservationIdPattern)
      ),
    })
  )
);

const jsonNumberPattern = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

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

export const createReservationWebhook =
  (
    secret: string | undefined,
    schedule: (ids: ReadonlySet<DotyposReservationId>) => void
  ) =>
  async (request: Request): Promise<Response> => {
    const provided = new URL(request.url).searchParams.get("secret");
    if (!secret || !provided || !isMatchingSecret(provided, secret)) {
      return new Response(null, { status: 401 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(
        await request.text(),
        (key, value, context?: { source: string }) =>
          // Dotypos V1 sends a JSON long. Preserve its digits before rounding.
          key === "reservationid"
            ? (normalizeReservationId(context?.source ?? "") ?? value)
            : value
      );
    } catch {
      return new Response(null, { status: 400 });
    }
    const decoded = decodePayload(payload);
    if (Result.isFailure(decoded)) return new Response(null, { status: 400 });

    schedule(new Set(decoded.success.map((item) => item.reservationid)));
    return new Response(null, { status: 202 });
  };
