import { Context, Effect } from "effect";
import type { reservationReadsBackend } from "./workspace-backend-preview.server";

type ReservationReadsSelection = typeof reservationReadsBackend;

/**
 * Selects where public reservation reads run: in this process, or through
 * the RPC client against a preview backend. The Workspace runtime edge binds
 * it from the deployment's transport settings, so services that read
 * reservations stay free of the deployment configuration.
 */
export class ReservationReadsBackend extends Context.Service<
  ReservationReadsBackend,
  { readonly select: ReservationReadsSelection }
>()("@deskohub-workspace/rpc/ReservationReadsBackend") {}

/** The selected reservation reads backend, resolved on every read. */
export const selectReservationReadsBackend = Effect.flatMap(
  ReservationReadsBackend,
  ({ select }) => select
);
