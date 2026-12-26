import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Caller } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { Cookies } from "effect/http";
import { getReservationAccessCookieName } from "./reservation-access-cookie";

/**
 * The access cookie the caller sent for `orderId`, unopened: whoever decides
 * the caller's access checks its signature, order and lifetime.
 */
export const callerAccessCookie = (
  orderId: WorkspaceReservationId
): Effect.Effect<string | undefined, never, Caller> =>
  Effect.map(
    Caller,
    ({ cookie }) =>
      Cookies.parseHeader(cookie ?? "")[getReservationAccessCookieName(orderId)]
  );
