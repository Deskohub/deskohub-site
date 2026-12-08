import { isMatchingSecret } from "@deskohub/secret-comparison";
import { decodeReservationWebhookIds } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-webhook-payload";
import type { DotyposReservationId } from "@deskohub/workspace-domain/features/reservation/dotypos-reservation-id";
import { Result } from "effect";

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

    const ids = decodeReservationWebhookIds(await request.text());
    if (Result.isFailure(ids)) return new Response(null, { status: 400 });

    schedule(ids.success);
    return new Response(null, { status: 202 });
  };
