import {
  type DotyposReservationId,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { isMatchingSecret } from "@deskohub/secret-comparison";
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
          key === "reservationid" &&
          reservationIdPattern.test(context?.source ?? "")
            ? context?.source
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
